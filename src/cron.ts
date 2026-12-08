import { invalidateDashboardCaches } from "./api";
import { readCache, syncCfAnalytics, syncHealthchecks } from "./external";
import { syncIncidentStates } from "./incidents";
import { getProbeTargets, runEdgeProbes } from "./probes";
import { type Env, MANUAL_CRON_COOLDOWN_SEC, NODE_STALE_SEC } from "./types";

const STALE_MINUTES = Math.round(NODE_STALE_SEC / 60);
const TOKEN_EXPIRY_WARN_SEC = 14 * 86400;
const TOKEN_EXPIRY_SOURCE_PREFIX = "token-expiry:";

interface ParsedTokenExpiries {
  ok: boolean;
  entries: Array<{ name: string; dateStr: string; expiresAtSec: number }>;
  invalidNames: Set<string>;
}

function parseTokenExpiries(rawJson?: string): ParsedTokenExpiries {
  const trimmed = rawJson?.trim();
  if (!trimmed) {
    return { ok: true, entries: [], invalidNames: new Set() };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(
        JSON.stringify({ event: "config_invalid", source: "SERVICE_TOKEN_EXPIRIES_JSON", status: 0, ms: 0 }),
      );
      return { ok: false, entries: [], invalidNames: new Set() };
    }
    const entries: Array<{ name: string; dateStr: string; expiresAtSec: number }> = [];
    const invalidNames = new Set<string>();
    for (const [rawName, rawDate] of Object.entries(parsed as Record<string, unknown>)) {
      const name = rawName.trim();
      if (!name) continue;
      const dateStr = typeof rawDate === "string" ? rawDate.trim() : "";
      const ms = dateStr ? Date.parse(dateStr) : Number.NaN;
      if (!dateStr || Number.isNaN(ms)) {
        invalidNames.add(name);
        console.warn(
          JSON.stringify({ event: "config_invalid", source: `${TOKEN_EXPIRY_SOURCE_PREFIX}${name}`, status: 0, ms: 0 }),
        );
        continue;
      }
      entries.push({ name, dateStr, expiresAtSec: Math.floor(ms / 1000) });
    }
    return { ok: true, entries, invalidNames };
  } catch {
    console.warn(JSON.stringify({ event: "config_invalid", source: "SERVICE_TOKEN_EXPIRIES_JSON", status: 0, ms: 0 }));
    return { ok: false, entries: [], invalidNames: new Set() };
  }
}

async function syncTokenExpiryWatch(db: D1Database, rawJson: string | undefined, nowSec: number): Promise<void> {
  const parsed = parseTokenExpiries(rawJson);
  if (!parsed.ok) {
    return;
  }

  const activeSources = new Set(parsed.entries.map((e) => `${TOKEN_EXPIRY_SOURCE_PREFIX}${e.name}`));
  const invalidSources = new Set(Array.from(parsed.invalidNames, (name) => `${TOKEN_EXPIRY_SOURCE_PREFIX}${name}`));

  const openRows = await db
    .prepare("SELECT source FROM incidents WHERE source LIKE 'token-expiry:%' AND status = 'open'")
    .all<{ source: string }>();

  const incidentItems: Parameters<typeof syncIncidentStates>[1] = [];

  for (const entry of parsed.entries) {
    const source = `${TOKEN_EXPIRY_SOURCE_PREFIX}${entry.name}`;
    const remainingSec = entry.expiresAtSec - nowSec;
    const expiringSoon = remainingSec <= TOKEN_EXPIRY_WARN_SEC;
    const daysLeft = Math.ceil(remainingSec / 86400);
    const title =
      remainingSec <= 0
        ? `Service token "${entry.name}" expired (${entry.dateStr})`
        : `Service token "${entry.name}" expires in ${daysLeft}d (${entry.dateStr})`;

    incidentItems.push({
      source,
      isHealthy: !expiringSoon,
      severity: "warn",
      title,
      detail: `Expires on ${entry.dateStr}`,
    });
  }

  for (const row of openRows.results ?? []) {
    if (!activeSources.has(row.source) && !invalidSources.has(row.source)) {
      incidentItems.push({
        source: row.source,
        isHealthy: true,
        severity: "warn",
        title: "Service token expiry watch cleared",
        detail: null,
      });
    }
  }

  await syncIncidentStates(db, incidentItems, nowSec);
}

let cachedHeartbeatLabels: { raw: string | undefined; value: Map<string, string> } | null = null;

function parseHeartbeatLabels(rawJson?: string): Map<string, string> {
  if (cachedHeartbeatLabels && cachedHeartbeatLabels.raw === rawJson) {
    return cachedHeartbeatLabels.value;
  }
  const labels = new Map<string, string>();
  if (!rawJson?.trim()) {
    cachedHeartbeatLabels = { raw: rawJson, value: labels };
    return labels;
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.nodeId === "string" && typeof rec.label === "string" && rec.nodeId.trim() && rec.label.trim()) {
          labels.set(rec.nodeId.trim(), rec.label.trim());
        }
      }
    } else if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (k.trim() && typeof v === "string" && v.trim()) {
          labels.set(k.trim(), v.trim());
        }
      }
    }
  } catch {
    // Ignore invalid HEARTBEAT_NODES_JSON override.
  }
  cachedHeartbeatLabels = { raw: rawJson, value: labels };
  return labels;
}

/** Enforce an atomic cooldown window for manual cron triggers using a conditional D1 upsert. */
export async function tryAcquireManualCronCooldown(
  db: D1Database,
  nowSec: number,
  cooldownSec = MANUAL_CRON_COOLDOWN_SEC,
): Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }> {
  const result = await db
    .prepare(
      `INSERT INTO cache_kv (key, value_json, updated_at)
       VALUES ('cron_manual_cooldown', ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at
       WHERE (excluded.updated_at - cache_kv.updated_at) >= ?`,
    )
    .bind(JSON.stringify({ ranAt: nowSec }), nowSec, cooldownSec)
    .run();

  if ((result.meta?.changes ?? 0) > 0) {
    return { allowed: true };
  }

  const existing = await readCache<{ ranAt?: number }>(db, "cron_manual_cooldown");
  const elapsed = existing && nowSec >= existing.updatedAt ? nowSec - existing.updatedAt : 0;
  return {
    allowed: false,
    retryAfterSec: Math.max(1, cooldownSec - elapsed),
  };
}

/** Execute all periodic edge checks, external syncs, stale-heartbeat detection, and retention cleanup. */
export async function runScheduledTasks(env: Env, nowSec: number, forceAnalytics = false): Promise<void> {
  const started = Date.now();
  try {
    const targets = getProbeTargets(env.PROBE_TARGETS_JSON);
    await Promise.all([
      runEdgeProbes(env.DB, nowSec, targets),
      syncHealthchecks(env, nowSec),
      syncCfAnalytics(env, nowSec, forceAnalytics),
    ]);

    const labelMap = parseHeartbeatLabels(env.HEARTBEAT_NODES_JSON);
    const latestNodes = await env.DB.prepare(
      "SELECT node_id, MAX(created_at) AS created_at FROM vps_snapshots GROUP BY node_id",
    ).all<{ node_id: string; created_at: number }>();

    await syncIncidentStates(
      env.DB,
      (latestNodes.results ?? []).map((row) => {
        const stale = nowSec - row.created_at > NODE_STALE_SEC;
        const label = labelMap.get(row.node_id) ?? row.node_id;
        return {
          source: `${row.node_id}:heartbeat`,
          kind: "heartbeat" as const,
          isHealthy: !stale,
          severity: "warn" as const,
          title: `${label} heartbeat delayed (>${STALE_MINUTES}m)`,
          detail: `Last ingest at ${new Date(row.created_at * 1000).toISOString()}`,
        };
      }),
      nowSec,
    );

    await syncTokenExpiryWatch(env.DB, env.SERVICE_TOKEN_EXPIRIES_JSON, nowSec);

    // Prune raw samples older than 30 days and resolved incidents older than 90 days.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM probe_samples WHERE checked_at < ?").bind(nowSec - 30 * 86400),
      env.DB.prepare("DELETE FROM vps_snapshots WHERE created_at < ?").bind(nowSec - 30 * 86400),
      env.DB.prepare("DELETE FROM incidents WHERE status = 'resolved' AND resolved_at < ?").bind(nowSec - 90 * 86400),
    ]);

    await invalidateDashboardCaches(env.DB);
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "cron_failed",
        source: "cron",
        status: 500,
        ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    throw err;
  }
}
