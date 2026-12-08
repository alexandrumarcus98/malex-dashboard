import { invalidateDashboardCaches } from "./api";
import { syncIncidentStates } from "./incidents";
import type { ContainerState, PortState, VpsIngestPayload } from "./types";

function finiteOrNull(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.min(max, Math.max(min, value));
}

function sanitizeContainers(input: unknown): ContainerState[] {
  if (!Array.isArray(input)) {
    return [];
  }
  return input
    .slice(0, 32)
    .map((item) => {
      const rec = item as Record<string, unknown>;
      return {
        name: String(rec?.name ?? "").slice(0, 64),
        status: String(rec?.status ?? "unknown").slice(0, 64),
        healthy: Boolean(rec?.healthy),
      };
    })
    .filter((c) => c.name.length > 0);
}

function sanitizePorts(input: unknown): PortState[] {
  if (!Array.isArray(input)) {
    return [];
  }
  return input
    .slice(0, 16)
    .map((item) => {
      const rec = item as Record<string, unknown>;
      const port = typeof rec?.port === "number" ? Math.trunc(rec.port) : 0;
      return {
        port,
        label: String(rec?.label ?? "").slice(0, 48),
        open: Boolean(rec?.open),
      };
    })
    .filter((p) => p.port > 0 && p.port <= 65535);
}

/** Parse allowed ingest node IDs from HEARTBEAT_NODES_JSON plus PRIMARY_NODE_ID when configured. */
export function parseAllowedNodeIds(
  heartbeatNodesJson: string | undefined,
  primaryNodeId: string,
): Set<string> | null {
  const raw = heartbeatNodesJson?.trim();
  if (!raw) {
    return null;
  }
  const allowed = new Set<string>([primaryNodeId]);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.nodeId === "string" && rec.nodeId.trim()) {
          allowed.add(rec.nodeId.trim());
        }
      }
    } else if (parsed && typeof parsed === "object") {
      for (const k of Object.keys(parsed as Record<string, unknown>)) {
        if (k.trim()) {
          allowed.add(k.trim());
        }
      }
    }
  } catch {
    console.warn("ingest_config_error code=INVALID_HEARTBEAT_NODES_JSON");
  }
  return allowed;
}

/** Validate and persist a VPS/node watchdog snapshot into D1, returning normalized record info. */
export async function handleIngest(
  db: D1Database,
  rawBody: unknown,
  defaultNodeId: string,
  nowSec: number,
  allowedNodeIds?: Set<string> | null,
): Promise<{ ok: true; nodeId: string; status: string } | { ok: false; status?: number; error: string }> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const body = rawBody as Partial<VpsIngestPayload>;
  let nodeId = defaultNodeId;
  if (body.node_id !== undefined && body.node_id !== null) {
    if (typeof body.node_id !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(body.node_id)) {
      return {
        ok: false,
        error: "Invalid node_id; expected 1-32 alphanumeric, underscore, or hyphen characters",
      };
    }
    nodeId = body.node_id;
  }
  if (allowedNodeIds && !allowedNodeIds.has(nodeId)) {
    console.warn(`ingest_denied code=UNKNOWN_NODE_ID node_id=${nodeId}`);
    return { ok: false, status: 403, error: "Forbidden" };
  }
  const status = body.status === "OK" || body.status === "WARN" || body.status === "FAIL" ? body.status : null;
  if (!status) {
    return { ok: false, error: "Invalid status; expected OK, WARN, or FAIL" };
  }

  const hostname =
    typeof body.hostname === "string" ? body.hostname.trim().slice(0, 64) || null : null;
  const diskPct = finiteOrNull(body.disk_pct, 0, 100);
  const memAvailMb = finiteOrNull(body.mem_avail_mb, 0, 1_048_576);
  const memTotalMb = finiteOrNull(body.mem_total_mb, 0, 1_048_576);
  const swapUsedPct = finiteOrNull(body.swap_used_pct, 0, 100);
  const swapUsedMb = finiteOrNull(body.swap_used_mb, 0, 1_048_576);
  const backupPrimaryAgeH = finiteOrNull(body.backup_primary_age_h ?? body.restic_age_h, 0, 8760);
  const backupAppAgeH = finiteOrNull(body.backup_app_age_h, 0, 8760);
  const backupSyncAgeH = finiteOrNull(body.backup_sync_age_h, 0, 8760);
  const auxRunning = finiteOrNull(body.aux_containers_running, 0, 256);
  const auxTotal = finiteOrNull(body.aux_containers_total, 0, 256);
  const containers = sanitizeContainers(body.containers);
  const ports = sanitizePorts(body.ports);
  const summary = typeof body.summary === "string" ? body.summary.slice(0, 4096) : null;
  // Store "" when summary is omitted/null so NULL strictly means "unchanged from previous non-null summary".
  const summaryOrEmpty = summary ?? "";

  await db
    .prepare(
      `INSERT INTO vps_snapshots (
        node_id, hostname, status, disk_pct, mem_avail_mb, mem_total_mb, swap_used_pct, swap_used_mb,
        backup_primary_age_h, backup_app_age_h, backup_sync_age_h, containers_json, aux_running,
        aux_total, ports_json, summary, created_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        CASE
          WHEN ? IS NOT NULL AND ? = (
            SELECT summary FROM vps_snapshots
            WHERE node_id = ? AND summary IS NOT NULL
            ORDER BY created_at DESC, id DESC
            LIMIT 1
          ) THEN NULL
          ELSE ?
        END,
        ?`,
    )
    .bind(
      nodeId,
      hostname,
      status,
      diskPct,
      memAvailMb !== null ? Math.round(memAvailMb) : null,
      memTotalMb !== null ? Math.round(memTotalMb) : null,
      swapUsedPct,
      swapUsedMb !== null ? Math.round(swapUsedMb) : null,
      backupPrimaryAgeH,
      backupAppAgeH,
      backupSyncAgeH,
      JSON.stringify(containers),
      auxRunning !== null ? Math.round(auxRunning) : null,
      auxTotal !== null ? Math.round(auxTotal) : null,
      JSON.stringify(ports),
      summary,
      summary,
      nodeId,
      summaryOrEmpty,
      nowSec,
    )
    .run();

  await syncIncidentStates(
    db,
    [
      {
        source: `watchdog:${nodeId}`,
        kind: "watchdog" as const,
        isHealthy: status === "OK",
        severity: status === "FAIL" ? "critical" : "warn",
        title: `${nodeId} watchdog reported ${status}`,
        detail: summary ? summary.split("\n").slice(0, 4).join(" | ") : null,
      },
      {
        source: `${nodeId}:heartbeat`,
        kind: "heartbeat" as const,
        isHealthy: true,
        severity: "warn",
        title: `${nodeId} heartbeat restored`,
        detail: null,
      },
    ],
    nowSec,
  );

  await invalidateDashboardCaches(db);
  return { ok: true, nodeId, status };
}

