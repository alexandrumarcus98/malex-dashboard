import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearIsolateCaches,
  getDbTables,
  getHistory,
  getIncidentsList,
  getOverview,
  invalidateDashboardCaches,
} from "../src/api";
import { jsonResponse, timingSafeSecretEqual, verifyIngestAuth, verifyUserAccess } from "../src/auth";
import { runScheduledTasks, tryAcquireManualCronCooldown } from "../src/cron";
import { readCache, syncCfAnalytics, writeCache } from "../src/external";
import { getIncidentDebouncePolicy, syncIncidentState, syncIncidentStates } from "../src/incidents";
import worker from "../src/index";
import { handleIngest } from "../src/ingest";
import { runEdgeProbes } from "../src/probes";
import { type Env, NODE_STALE_SEC } from "../src/types";

interface SnapshotRow {
  id: number;
  node_id: string;
  hostname: string | null;
  status: string;
  disk_pct: number | null;
  mem_avail_mb: number | null;
  mem_total_mb: number | null;
  swap_used_pct: number | null;
  swap_used_mb: number | null;
  backup_primary_age_h: number | null;
  backup_app_age_h: number | null;
  backup_sync_age_h: number | null;
  containers_json: string | null;
  aux_running: number | null;
  aux_total: number | null;
  ports_json: string | null;
  summary: string | null;
  created_at: number;
}

interface ProbeSampleRow {
  id: number;
  target: string;
  ok: number;
  status_code: number;
  latency_ms: number;
  detail_json: string | null;
  error: string | null;
  checked_at: number;
}

interface IncidentRowMock {
  id: number;
  source: string;
  severity: string;
  status: string;
  title: string;
  detail: string | null;
  opened_at: number;
  resolved_at: number | null;
}

interface CacheKvRow {
  key: string;
  value_json: string;
  updated_at: number;
}

interface IncidentStateRowMock {
  source: string;
  consecutive_bad: number;
  consecutive_good: number;
  updated_at: number;
}

function createMockDb() {
  const rows = {
    probe_samples: [] as ProbeSampleRow[],
    vps_snapshots: [] as SnapshotRow[],
    incidents: [] as IncidentRowMock[],
    incident_state: [] as IncidentStateRowMock[],
    cache_kv: [] as CacheKvRow[],
  };
  const executedSql: string[] = [];
  const batchSizes: number[] = [];
  let nextSnapshotId = 1;
  let nextProbeId = 1;
  let nextIncidentId = 1;

  function makePrepared(sql: string, bound: unknown[] = []) {
    const stmt = {
      bind(...args: unknown[]) {
        return makePrepared(sql, args);
      },
      async first<T>() {
        executedSql.push(sql);
        if (sql.includes("SELECT summary FROM vps_snapshots WHERE node_id = ? AND summary IS NOT NULL")) {
          const nodeId = bound[0] as string;
          const match = rows.vps_snapshots
            .filter((r) => r.node_id === nodeId && r.summary !== null)
            .sort((a, b) => b.created_at - a.created_at || b.id - a.id)[0];
          return (match ? { summary: match.summary } : null) as T | null;
        }
        if (sql.includes("FROM incidents") && sql.includes("status = 'open'")) {
          const source = bound[0] as string;
          const matches = rows.incidents
            .filter((r) => r.source === source && r.status === "open")
            .sort((a, b) => b.opened_at - a.opened_at || b.id - a.id);
          return (matches[0] as T) ?? null;
        }
        if (sql.includes("FROM cache_kv WHERE key = ?")) {
          const key = bound[0] as string;
          const found = rows.cache_kv.find((r) => r.key === key);
          return (found as T) ?? null;
        }
        if (sql.includes("SELECT created_at FROM vps_snapshots WHERE node_id = ?")) {
          const nodeId = bound[0] as string;
          const matches = rows.vps_snapshots
            .filter((r) => r.node_id === nodeId)
            .sort((a, b) => b.created_at - a.created_at || b.id - a.id);
          return matches[0] ? ({ created_at: matches[0].created_at } as T) : null;
        }
        return null;
      },
      async all<T>() {
        executedSql.push(sql);
        if (sql.includes("SELECT node_id, MAX(created_at) AS created_at FROM vps_snapshots GROUP BY node_id")) {
          const latestByNode = new Map<string, number>();
          for (const r of rows.vps_snapshots) {
            const cur = latestByNode.get(r.node_id);
            if (cur === undefined || r.created_at > cur) {
              latestByNode.set(r.node_id, r.created_at);
            }
          }
          return {
            results: [...latestByNode.entries()].map(([node_id, created_at]) => ({ node_id, created_at })) as T[],
          };
        }
        if (sql.includes("vps_snapshots v") && sql.includes("v.id =")) {
          const primaryNodeId = (bound[0] as string) || "vps";
          const byNode = new Map<string, SnapshotRow>();
          const sorted = [...rows.vps_snapshots].sort((a, b) => b.created_at - a.created_at || b.id - a.id);
          for (const row of sorted) {
            if (!byNode.has(row.node_id)) {
              byNode.set(row.node_id, row);
            }
          }
          const ordered = [...byNode.values()]
            .sort((a, b) => {
              const aRank = a.node_id === primaryNodeId ? 0 : 1;
              const bRank = b.node_id === primaryNodeId ? 0 : 1;
              if (aRank !== bRank) return aRank - bRank;
              return a.node_id.localeCompare(b.node_id);
            })
            .map((row) => {
              if (row.summary !== null) {
                return { ...row, resolved_summary: row.summary };
              }
              const lastNonNull = rows.vps_snapshots
                .filter((s) => s.node_id === row.node_id && s.summary !== null)
                .sort((a, b) => b.created_at - a.created_at || b.id - a.id)[0];
              return { ...row, resolved_summary: lastNonNull?.summary ?? null };
            });
          return { results: ordered as T[] };
        }
        if (sql.includes("GROUP BY target")) {
          const since24h = bound[0] as number;
          const since7d = bound[3] as number;
          const grouped = new Map<
            string,
            { target: string; total_7d: number; ok_7d: number; total_24h: number; ok_24h: number; sum_ms: number }
          >();
          for (const p of rows.probe_samples) {
            if (p.checked_at < since7d) continue;
            const cur = grouped.get(p.target) ?? {
              target: p.target,
              total_7d: 0,
              ok_7d: 0,
              total_24h: 0,
              ok_24h: 0,
              sum_ms: 0,
            };
            cur.total_7d += 1;
            cur.ok_7d += p.ok;
            if (p.checked_at >= since24h) {
              cur.total_24h += 1;
              cur.ok_24h += p.ok;
              cur.sum_ms += p.latency_ms;
            }
            grouped.set(p.target, cur);
          }
          const results = [...grouped.values()].map((g) => ({
            target: g.target,
            total_7d: g.total_7d,
            ok_7d: g.ok_7d,
            total_24h: g.total_24h,
            ok_24h: g.ok_24h,
            avg_ms_24h: g.total_24h > 0 ? Math.round(g.sum_ms / g.total_24h) : null,
          }));
          return { results: results as T[] };
        }
        if (sql.includes("FROM probe_samples") && sql.includes("LIMIT 300")) {
          const since = bound[0] as number;
          const results = rows.probe_samples
            .filter((p) => p.checked_at >= since)
            .sort((a, b) => b.checked_at - a.checked_at || b.id - a.id)
            .slice(0, 300);
          return { results: results as T[] };
        }
        if (sql.includes("FROM probe_samples") && sql.includes("GROUP BY bucket_t, target")) {
          const since = bound[0] as number;
          const buckets = new Map<
            string,
            { bucket_t: number; target: string; total: number; okSum: number; msSum: number }
          >();
          for (const r of rows.probe_samples) {
            if (r.checked_at < since) continue;
            const bucketT = Math.floor(r.checked_at / 3600) * 3600;
            const key = `${bucketT}:${r.target}`;
            const cur = buckets.get(key) ?? { bucket_t: bucketT, target: r.target, total: 0, okSum: 0, msSum: 0 };
            cur.total += 1;
            cur.okSum += r.ok;
            cur.msSum += r.latency_ms;
            buckets.set(key, cur);
          }
          const results = [...buckets.values()]
            .sort((a, b) => a.bucket_t - b.bucket_t || a.target.localeCompare(b.target))
            .map((b) => ({
              bucket_t: b.bucket_t,
              target: b.target,
              avg_ms: Math.round(b.msSum / b.total),
              ok_ratio: Number((b.okSum / b.total).toFixed(4)),
            }));
          return { results: results as T[] };
        }
        if (sql.includes("FROM probe_samples") && sql.includes("ORDER BY checked_at DESC, id DESC")) {
          const since = bound[0] as number;
          const limit = (bound[1] as number | undefined) ?? 1500;
          const results = rows.probe_samples
            .filter((p) => p.checked_at >= since)
            .sort((a, b) => b.checked_at - a.checked_at || b.id - a.id)
            .slice(0, limit);
          return { results: results as T[] };
        }
        if (sql.includes("FROM vps_snapshots") && sql.includes("WHERE node_id = ?")) {
          const targetNodeId = bound[0] as string;
          const since = bound[1] as number;
          const results = rows.vps_snapshots
            .filter((v) => v.node_id === targetNodeId && v.created_at >= since)
            .sort((a, b) => b.created_at - a.created_at || b.id - a.id)
            .slice(0, 720);
          return { results: results as T[] };
        }
        if (sql.includes("FROM incidents WHERE status = 'open'")) {
          const results = rows.incidents
            .filter((r) => r.status === "open")
            .sort((a, b) => b.opened_at - a.opened_at || b.id - a.id);
          return { results: results as T[] };
        }
        if (sql.includes("FROM incident_state")) {
          return { results: [...rows.incident_state] as T[] };
        }
        if (sql.includes("SELECT source FROM incidents WHERE source LIKE 'token-expiry:%' AND status = 'open'")) {
          const results = rows.incidents
            .filter((r) => r.source.startsWith("token-expiry:") && r.status === "open")
            .map((r) => ({ source: r.source }));
          return { results: results as T[] };
        }
        if (sql.includes("FROM incidents ORDER BY")) {
          const results = [...rows.incidents]
            .sort((a, b) => {
              const aOpen = a.status === "open" ? 0 : 1;
              const bOpen = b.status === "open" ? 0 : 1;
              if (aOpen !== bOpen) return aOpen - bOpen;
              return b.opened_at - a.opened_at;
            })
            .slice(0, 20);
          return { results: results as T[] };
        }
        return { results: [] as T[] };
      },
      async run() {
        executedSql.push(sql);
        const normSql = sql.replace(/\s+/g, " ").trim();
        if (normSql.startsWith("INSERT INTO vps_snapshots")) {
          const nodeId = bound[0] as string;
          let summaryValue: string | null;
          let createdAtValue: number;
          if (normSql.includes("SELECT ?,")) {
            const rawSummary = bound[15] as string | null;
            const summaryOrEmpty = bound[18] as string;
            const prev = rows.vps_snapshots
              .filter((r) => r.node_id === nodeId && r.summary !== null)
              .sort((a, b) => b.created_at - a.created_at || b.id - a.id)[0];
            summaryValue = rawSummary !== null && prev?.summary === rawSummary ? null : summaryOrEmpty;
            createdAtValue = bound[19] as number;
          } else {
            summaryValue = bound[15] as string | null;
            createdAtValue = bound[16] as number;
          }
          rows.vps_snapshots.push({
            id: nextSnapshotId++,
            node_id: nodeId,
            hostname: bound[1] as string | null,
            status: bound[2] as string,
            disk_pct: bound[3] as number | null,
            mem_avail_mb: bound[4] as number | null,
            mem_total_mb: bound[5] as number | null,
            swap_used_pct: bound[6] as number | null,
            swap_used_mb: bound[7] as number | null,
            backup_primary_age_h: bound[8] as number | null,
            backup_app_age_h: bound[9] as number | null,
            backup_sync_age_h: bound[10] as number | null,
            containers_json: bound[11] as string | null,
            aux_running: bound[12] as number | null,
            aux_total: bound[13] as number | null,
            ports_json: bound[14] as string | null,
            summary: summaryValue,
            created_at: createdAtValue,
          });
        } else if (sql.startsWith("INSERT INTO probe_samples")) {
          rows.probe_samples.push({
            id: nextProbeId++,
            target: bound[0] as string,
            ok: bound[1] as number,
            status_code: bound[2] as number,
            latency_ms: bound[3] as number,
            detail_json: bound[4] as string | null,
            error: bound[5] as string | null,
            checked_at: bound[6] as number,
          });
        } else if (normSql.startsWith("INSERT INTO incidents")) {
          const source = bound[0] as string;
          const shouldInsert = normSql.includes("SELECT consecutive_bad FROM incident_state WHERE source = ?")
            ? (bound[5] as number) === 1 ||
              (rows.incident_state.find((r) => r.source === (bound[6] as string))?.consecutive_bad ?? 0) >=
                (bound[7] as number)
            : true;
          if (shouldInsert) {
            const hasOpen = rows.incidents.some((r) => r.source === source && r.status === "open");
            if (!(normSql.includes("ON CONFLICT(source) WHERE status = 'open' DO NOTHING") && hasOpen)) {
              rows.incidents.push({
                id: nextIncidentId++,
                source,
                severity: bound[1] as string,
                status: "open",
                title: bound[2] as string,
                detail: (bound[3] as string | null) ?? null,
                opened_at: bound[4] as number,
                resolved_at: null,
              });
            }
          }
        } else if (normSql.startsWith("INSERT INTO incident_state")) {
          const source = bound[0] as string;
          const updatedAt = bound[1] as number;
          const isHealthyUpsert = normSql.includes("VALUES (?, 0, 1, ?)");
          const idx = rows.incident_state.findIndex((r) => r.source === source);
          let row: IncidentStateRowMock;
          if (idx >= 0) {
            const prev = rows.incident_state[idx];
            row = {
              source,
              consecutive_bad: isHealthyUpsert ? 0 : prev.consecutive_bad + 1,
              consecutive_good: isHealthyUpsert ? prev.consecutive_good + 1 : 0,
              updated_at: updatedAt,
            };
            rows.incident_state[idx] = row;
          } else {
            row = {
              source,
              consecutive_bad: isHealthyUpsert ? 0 : 1,
              consecutive_good: isHealthyUpsert ? 1 : 0,
              updated_at: updatedAt,
            };
            rows.incident_state.push(row);
          }
          return {
            success: true,
            results: [{ consecutive_bad: row.consecutive_bad, consecutive_good: row.consecutive_good }],
          };
        } else if (normSql.startsWith("UPDATE incidents SET status = 'resolved'")) {
          const resolvedAt = bound[0] as number;
          if (normSql.includes("WHERE source = ?")) {
            const source = bound[1] as string;
            const shouldResolve = normSql.includes("SELECT consecutive_good FROM incident_state WHERE source = ?")
              ? (rows.incident_state.find((r) => r.source === (bound[2] as string))?.consecutive_good ?? 0) >=
                (bound[3] as number)
              : true;
            if (shouldResolve) {
              for (const row of rows.incidents) {
                if (row.source === source && row.status === "open") {
                  row.status = "resolved";
                  row.resolved_at = resolvedAt;
                }
              }
            }
          } else {
            const id = bound[1] as number;
            const found = rows.incidents.find((r) => r.id === id);
            if (found) {
              found.status = "resolved";
              found.resolved_at = resolvedAt;
            }
          }
        } else if (normSql.startsWith("UPDATE incidents SET severity = ?, title = ?, detail = ?")) {
          if (normSql.includes("WHERE source = ? AND status = 'open'")) {
            const severity = bound[0] as string;
            const title = bound[1] as string;
            const detail = (bound[2] as string | null) ?? null;
            const source = bound[3] as string;
            const hasGuard = normSql.includes("AND (severity != ? OR title != ? OR detail IS NOT ?)");
            const guardSeverity = hasGuard ? (bound[4] as string) : severity;
            const guardTitle = hasGuard ? (bound[5] as string) : title;
            const guardDetail = hasGuard ? ((bound[6] as string | null) ?? null) : detail;
            for (const row of rows.incidents) {
              if (
                row.source === source &&
                row.status === "open" &&
                (!hasGuard ||
                  row.severity !== guardSeverity ||
                  row.title !== guardTitle ||
                  (row.detail ?? null) !== guardDetail)
              ) {
                row.severity = severity;
                row.title = title;
                row.detail = detail;
              }
            }
          } else {
            const id = bound[3] as number;
            const found = rows.incidents.find((r) => r.id === id);
            if (found) {
              found.severity = bound[0] as string;
              found.title = bound[1] as string;
              found.detail = bound[2] as string | null;
            }
          }
        } else if (normSql.includes("VALUES ('cron_manual_cooldown', ?, ?)")) {
          const valueJson = bound[0] as string;
          const updatedAt = bound[1] as number;
          const cooldownSec = bound[2] as number;
          const idx = rows.cache_kv.findIndex((r) => r.key === "cron_manual_cooldown");
          if (idx < 0) {
            rows.cache_kv.push({ key: "cron_manual_cooldown", value_json: valueJson, updated_at: updatedAt });
            return { success: true, meta: { changes: 1 } };
          }
          const prev = rows.cache_kv[idx];
          if (updatedAt - prev.updated_at >= cooldownSec) {
            rows.cache_kv[idx] = { key: "cron_manual_cooldown", value_json: valueJson, updated_at: updatedAt };
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        } else if (normSql.startsWith("INSERT INTO cache_kv")) {
          const key = bound[0] as string;
          const valueJson = bound[1] as string;
          const updatedAt = bound[2] as number;
          const idx = rows.cache_kv.findIndex((r) => r.key === key);
          if (idx >= 0) {
            rows.cache_kv[idx] = { key, value_json: valueJson, updated_at: updatedAt };
          } else {
            rows.cache_kv.push({ key, value_json: valueJson, updated_at: updatedAt });
          }
        } else if (normSql.startsWith("DELETE FROM cache_kv")) {
          const keys = new Set(bound.map(String));
          rows.cache_kv = rows.cache_kv.filter((r) => !keys.has(r.key));
        } else if (normSql.startsWith("DELETE FROM probe_samples")) {
          const cutoff = bound[0] as number;
          rows.probe_samples = rows.probe_samples.filter((r) => r.checked_at >= cutoff);
        } else if (normSql.startsWith("DELETE FROM vps_snapshots")) {
          const cutoff = bound[0] as number;
          rows.vps_snapshots = rows.vps_snapshots.filter((r) => r.created_at >= cutoff);
        } else if (normSql.startsWith("DELETE FROM incidents")) {
          const cutoff = bound[0] as number;
          rows.incidents = rows.incidents.filter((r) => !(r.status === "resolved" && (r.resolved_at ?? 0) < cutoff));
        }
        return { success: true };
      },
    };

    return stmt;
  }

  const db = {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      batchSizes.push(stmts.length);
      const res = [];
      for (const s of stmts) {
        res.push(await s.run());
      }
      return res;
    },
  };

  return { db: db as unknown as D1Database, rows, executedSql, batchSizes };
}

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: {
      fetch: async () => new Response("asset-ok", { status: 200 }),
    } as unknown as Fetcher,
    CF_ZONE_ID: "zone-123",
    CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    CF_ACCESS_AUD: "user-aud",
    CF_INGEST_ACCESS_AUD: "ingest-aud",
    INGEST_BEARER_TOKEN: "top-secret-123",
    LOCAL_DEV_BYPASS: "true",
    ...overrides,
  };
}

afterEach(() => {
  clearIsolateCaches();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("timingSafeSecretEqual", () => {
  it("matches identical non-empty secrets and rejects mismatches or empty expected values", async () => {
    expect(await timingSafeSecretEqual("super-secret-token", "super-secret-token")).toBe(true);
    expect(await timingSafeSecretEqual("super-secret-token", "different-token")).toBe(false);
    expect(await timingSafeSecretEqual("", "")).toBe(false);
  });
});

describe("verifyIngestAuth", () => {
  const baseEnv = {
    CF_ZONE_ID: "zone",
    CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    CF_ACCESS_AUD: "user-aud",
    CF_INGEST_ACCESS_AUD: "ingest-aud",
    INGEST_BEARER_TOKEN: "top-secret-123",
    LOCAL_DEV_BYPASS: "true",
  } as unknown as Env;

  it("allows localhost with valid Bearer when LOCAL_DEV_BYPASS=true", async () => {
    const req = new Request("http://localhost/api/ingest/vps", {
      method: "POST",
      headers: { Authorization: "Bearer top-secret-123" },
    });
    expect(await verifyIngestAuth(req, baseEnv)).toEqual({ ok: true });
  });

  it("rejects missing or bad Bearer tokens even on localhost", async () => {
    const reqBad = new Request("http://localhost/api/ingest/vps", {
      method: "POST",
      headers: { Authorization: "Bearer wrong" },
    });
    const res = await verifyIngestAuth(reqBad, baseEnv);
    expect(res.ok).toBe(false);
  });

  it("requires Access Service Token assertion in non-localhost production traffic", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reqProd = new Request("https://ops.example.com/api/ingest/vps", {
      method: "POST",
      headers: { Authorization: "Bearer top-secret-123" },
    });
    const res = await verifyIngestAuth(reqProd, { ...baseEnv, LOCAL_DEV_BYPASS: undefined } as unknown as Env);
    expect(res).toEqual({ ok: false, status: 403, error: "Forbidden" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("INGEST_MISSING_JWT"));
  });

  it("enforces strict CF_INGEST_ACCESS_AUD separation and rejects user-audience JWTs", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "kid-1";
    jwk.alg = "RS256";
    jwk.use = "sig";

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })),
    );

    const prodEnv = {
      ...baseEnv,
      CF_ACCESS_TEAM_DOMAIN: "strict-team.cloudflareaccess.com",
      LOCAL_DEV_BYPASS: undefined,
    } as unknown as Env;

    const userJwt = await new SignJWT({ email: "user@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "kid-1" })
      .setIssuer("https://strict-team.cloudflareaccess.com")
      .setAudience("user-aud")
      .setExpirationTime("5m")
      .sign(privateKey);

    const reqWithUserJwt = new Request("https://ops.example.com/api/ingest/vps", {
      method: "POST",
      headers: {
        Authorization: "Bearer top-secret-123",
        "cf-access-jwt-assertion": userJwt,
      },
    });
    expect(await verifyIngestAuth(reqWithUserJwt, prodEnv)).toEqual({
      ok: false,
      status: 403,
      error: "Forbidden",
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("INGEST_INVALID_JWT"));

    const ingestJwt = await new SignJWT({ sub: "service-token" })
      .setProtectedHeader({ alg: "RS256", kid: "kid-1" })
      .setIssuer("https://strict-team.cloudflareaccess.com")
      .setAudience("ingest-aud")
      .setExpirationTime("5m")
      .sign(privateKey);

    const reqWithIngestJwt = new Request("https://ops.example.com/api/ingest/vps", {
      method: "POST",
      headers: {
        Authorization: "Bearer top-secret-123",
        "cf-access-jwt-assertion": ingestJwt,
      },
    });
    expect(await verifyIngestAuth(reqWithIngestJwt, prodEnv)).toEqual({ ok: true });
  });
});

describe("handleIngest", () => {
  it("clamps metrics, accepts generic backup/aux fields and restic_age_h alias, and opens/resolves incidents", async () => {
    const { db, rows } = createMockDb();

    const warn1 = await handleIngest(
      db,
      {
        hostname: "prod-host-1",
        status: "WARN",
        disk_pct: 120,
        mem_avail_mb: 3500,
        restic_age_h: 4.5,
        aux_containers_running: 0,
        aux_containers_total: 7,
        containers: [{ name: "caddy-proxy", status: "Up", healthy: true }],
      },
      "vps",
      1000,
    );
    expect(warn1).toEqual({ ok: true, nodeId: "vps", status: "WARN" });
    expect(rows.vps_snapshots[0].disk_pct).toBe(100);
    expect(rows.vps_snapshots[0].hostname).toBe("prod-host-1");
    expect(rows.vps_snapshots[0].backup_primary_age_h).toBe(4.5);
    expect(rows.vps_snapshots[0].aux_total).toBe(7);
    expect(rows.incidents).toHaveLength(0);

    await handleIngest(db, { hostname: "prod-host-1", status: "WARN", disk_pct: 92 }, "vps", 1300);
    expect(rows.incidents).toHaveLength(1);
    expect(rows.incidents[0].status).toBe("open");

    await handleIngest(db, { status: "OK", disk_pct: 42, mem_avail_mb: 3800, backup_primary_age_h: 2.0 }, "vps", 1600);
    await handleIngest(db, { status: "OK", disk_pct: 42, mem_avail_mb: 3800, backup_primary_age_h: 2.0 }, "vps", 1900);
    expect(rows.incidents[0].status).toBe("open");

    const ok = await handleIngest(
      db,
      { status: "OK", disk_pct: 42, mem_avail_mb: 3800, backup_primary_age_h: 2.0 },
      "vps",
      2200,
    );
    expect(ok).toEqual({ ok: true, nodeId: "vps", status: "OK" });
    expect(rows.vps_snapshots[4].backup_primary_age_h).toBe(2.0);
    expect(rows.incidents[0].status).toBe("resolved");
    expect(rows.incidents[0].resolved_at).toBe(2200);
  });

  it("rejects invalid status payloads and invalid explicit node_id with 400 error", async () => {
    const { db } = createMockDb();
    expect((await handleIngest(db, { status: "UNKNOWN" }, "vps", 1000)).ok).toBe(false);

    const badNode = await handleIngest(db, { node_id: "bad node!", status: "OK" }, "vps", 1000);
    expect(badNode).toEqual({
      ok: false,
      error: "Invalid node_id; expected 1-32 alphanumeric, underscore, or hyphen characters",
    });

    const env = makeEnv(db);
    const resp = await worker.fetch(
      new Request("http://localhost/api/ingest/vps", {
        method: "POST",
        headers: {
          Authorization: "Bearer top-secret-123",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ node_id: "../etc", status: "OK" }),
      }),
      env,
    );
    expect(resp.status).toBe(400);
  });
});

describe("syncIncidentState", () => {
  it("updates detail on an already-open incident when detail changes", async () => {
    const { db, rows } = createMockDb();

    await syncIncidentState(db, {
      source: "vps:heartbeat",
      isHealthy: false,
      severity: "warn",
      title: "VPS watchdog heartbeat delayed (>35m)",
      detail: "Last ingest 40m ago",
      nowSec: 1000,
    });
    expect(rows.incidents).toHaveLength(1);
    expect(rows.incidents[0].detail).toBe("Last ingest 40m ago");

    await syncIncidentState(db, {
      source: "vps:heartbeat",
      isHealthy: false,
      severity: "warn",
      title: "VPS watchdog heartbeat delayed (>35m)",
      detail: "Last ingest 55m ago",
      nowSec: 1900,
    });
    expect(rows.incidents).toHaveLength(1);
    expect(rows.incidents[0].detail).toBe("Last ingest 55m ago");
  });
});

describe("getOverview & getHistory", () => {
  it("breaks same-second vps_snapshots ties by id DESC, returns sanitized config, and marks stale remote-probe as WARN", async () => {
    const { db } = createMockDb();
    await handleIngest(db, { node_id: "vps", hostname: "host-a", status: "OK", disk_pct: 40 }, "vps", 5000);
    await handleIngest(db, { node_id: "vps", hostname: "host-a", status: "OK", disk_pct: 45 }, "vps", 5000);
    await handleIngest(
      db,
      { node_id: "remote-probe", status: "OK", summary: "ok" },
      "node",
      5000 - NODE_STALE_SEC - 10,
    );

    const env = makeEnv(db, {
      DASHBOARD_NAME: "Fleet Ops",
      AUX_CONTAINERS_LABEL: "Dev sandboxes",
      DASHBOARD_LINKS_JSON: JSON.stringify([
        { label: "Docs", url: "https://example.com/docs" },
        { label: "XSS", url: "javascript:alert(1)" },
      ]),
    });
    const overview = await getOverview(env, "ops@example.com", 5000);
    const nodes = overview.nodes as Array<{
      nodeId: string;
      hostname: string | null;
      diskPct: number | null;
      stale: boolean;
    }>;
    const cfg = overview.config as {
      dashboardName: string;
      auxContainersLabel: string;
      links: Array<{ label: string; url: string }>;
    };

    expect(nodes.filter((n) => n.nodeId === "vps")).toHaveLength(1);
    expect(nodes.find((n) => n.nodeId === "vps")?.diskPct).toBe(45);
    expect(nodes.find((n) => n.nodeId === "vps")?.hostname).toBe("host-a");
    expect(nodes.find((n) => n.nodeId === "remote-probe")?.stale).toBe(true);
    expect(overview.overallStatus).toBe("WARN");
    expect(cfg.dashboardName).toBe("Fleet Ops");
    expect(cfg.auxContainersLabel).toBe("Dev sandboxes");
    expect(cfg.links).toEqual([{ label: "Docs", url: "https://example.com/docs" }]);
  });

  it("keeps newest 7d probe samples in chronological order and skips probe_samples when includeProbes=false", async () => {
    const { db, rows, executedSql } = createMockDb();
    const nowSec = 10_000_000;
    const since7d = nowSec - 7 * 86400;

    // Seed 3000 probe samples across 7d (exceeding old 2500 ASC limit)
    for (let i = 0; i < 3000; i++) {
      rows.probe_samples.push({
        id: i + 1,
        target: "site-apex",
        ok: 1,
        status_code: 200,
        latency_ms: 20 + (i % 10),
        detail_json: null,
        error: null,
        checked_at: since7d + i * 200,
      });
    }
    for (let i = 0; i < 800; i++) {
      rows.vps_snapshots.push({
        id: i + 1,
        node_id: "vps",
        hostname: "host-a",
        status: "OK",
        disk_pct: 50,
        mem_avail_mb: 3000 + i,
        mem_total_mb: 8000,
        swap_used_pct: 0,
        swap_used_mb: 0,
        backup_primary_age_h: 1,
        backup_app_age_h: 1,
        backup_sync_age_h: 1,
        containers_json: "[]",
        aux_running: 0,
        aux_total: 0,
        ports_json: "[]",
        summary: null,
        created_at: since7d + i * 750,
      });
    }

    const full7d = await getHistory(db, "7d", nowSec, true);
    const probeSeries = full7d.probeSeries as Array<{ t: number; ok: boolean; okRatio?: number; ms: number }>;
    const vpsSeries = full7d.vpsSeries as Array<{ t: number; memAvailMb: number }>;

    // 3000 samples * 200s = 600,000s (~167 hourly buckets), downsampled in SQL instead of returning 3000 raw rows
    expect(probeSeries.length).toBeLessThanOrEqual(168);
    expect(probeSeries.length).toBeGreaterThan(150);
    expect(probeSeries[0].t % 3600).toBe(0);
    expect(probeSeries[0].okRatio).toBe(1);
    expect(probeSeries[probeSeries.length - 1].t).toBeGreaterThanOrEqual(probeSeries[0].t);

    // 24h range stays raw
    const raw24h = await getHistory(db, "24h", nowSec, true);
    const raw24hProbes = raw24h.probeSeries as Array<{ t: number }>;
    expect(raw24hProbes.length).toBeGreaterThan(400);

    // vpsSeries capped at 720 newest points, ordered chronologically
    expect(vpsSeries).toHaveLength(720);
    expect(vpsSeries[0].memAvailMb).toBe(3080);
    expect(vpsSeries[719].memAvailMb).toBe(3799);

    executedSql.length = 0;
    const noProbes = await getHistory(db, "7d", nowSec, false);
    expect(noProbes.probeSeries).toEqual([]);
    expect(executedSql.some((s) => s.includes("probe_samples"))).toBe(false);

    // Default /api/history omits probes unless includeProbes=1
    const env = makeEnv(db, { LOCAL_DEV_BYPASS: "true" });
    const defaultHistRes = await worker.fetch(new Request("http://localhost/api/history?range=24h"), env);
    const defaultHist = (await defaultHistRes.json()) as { probeSeries: unknown[] };
    expect(defaultHist.probeSeries).toEqual([]);
  });

  it("serves warm overview and 7d history from in-isolate cache without D1 reads, merges userEmail per request, and clears on invalidation", async () => {
    const { db, executedSql } = createMockDb();
    const env = makeEnv(db);

    const first = await getOverview(env, "alice@example.com", 10_000);
    expect(first.userEmail).toBe("alice@example.com");
    expect(executedSql.length).toBeGreaterThan(0);

    executedSql.length = 0;
    const second = await getOverview(env, "bob@example.com", 10_010);
    expect(second.userEmail).toBe("bob@example.com");
    expect(executedSql).toEqual([]);

    const hist1 = await getHistory(db, "7d", 10_000, false);
    expect(hist1.range).toBe("7d");
    executedSql.length = 0;
    const hist2 = await getHistory(db, "7d", 10_020, false);
    expect(hist2.range).toBe("7d");
    expect(executedSql).toEqual([]);

    await invalidateDashboardCaches(db);
    executedSql.length = 0;
    await getOverview(env, "alice@example.com", 10_030);
    expect(executedSql.length).toBeGreaterThan(0);
  });

  it("uses D1 withSession('first-unconstrained') for read-only queries and primary for post-cron reads", async () => {
    const { db } = createMockDb();
    const withSessionSpy = vi.fn(() => db as unknown as D1DatabaseSession);
    (db as unknown as { withSession: typeof withSessionSpy }).withSession = withSessionSpy;
    const env = makeEnv(db);

    await getOverview(env, "alice@example.com", 20_000);
    await getHistory(db, "24h", 20_000, false);
    await getDbTables(db, null, 10);
    await getIncidentsList(db, "all", 10);
    expect(withSessionSpy).toHaveBeenCalledTimes(4);
    expect(withSessionSpy).toHaveBeenCalledWith("first-unconstrained");

    withSessionSpy.mockClear();
    await getOverview(env, "alice@example.com", 20_001, true);
    expect(withSessionSpy).not.toHaveBeenCalled();
  });

  it("stores NULL summary when unchanged from previous node snapshot and distinguishes absent summary", async () => {
    const { db, rows } = createMockDb();
    const env = makeEnv(db);

    await handleIngest(db, { node_id: "vps", status: "OK", summary: "all green" }, "vps", 30_000);
    await handleIngest(db, { node_id: "vps", status: "OK", summary: "all green" }, "vps", 30_300);

    expect(rows.vps_snapshots).toHaveLength(2);
    expect(rows.vps_snapshots[0].summary).toBe("all green");
    expect(rows.vps_snapshots[1].summary).toBeNull();

    const ov = (await getOverview(env, "alice@example.com", 30_310)) as { vps: { summary: string | null } };
    expect(ov.vps.summary).toBe("all green");

    // Absent summary (null) must not fall back to the previous non-null summary
    await handleIngest(db, { node_id: "vps", status: "OK" }, "vps", 30_600);
    expect(rows.vps_snapshots[2].summary).toBe("");
    const ovAbsent = (await getOverview(env, "alice@example.com", 30_610)) as { vps: { summary: string | null } };
    expect(ovAbsent.vps.summary).toBeNull();
  });

  it("does not repopulate isolateCache when invalidateDashboardCaches runs mid-flight", async () => {
    const { db, executedSql } = createMockDb();
    const env = makeEnv(db);

    await writeCache(db, "overview_snapshot", { overallStatus: "OK", staleMarker: true }, 40_000);

    // Simulate invalidation happening while readCache is in flight
    const origPrepare = db.prepare.bind(db);
    let invalidated = false;
    db.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes("FROM cache_kv WHERE key = ?") && !invalidated) {
        invalidated = true;
        const origFirst = stmt.first.bind(stmt);
        return {
          ...stmt,
          bind(...args: unknown[]) {
            const boundStmt = stmt.bind(...args);
            const origBoundFirst = boundStmt.first.bind(boundStmt);
            return {
              ...boundStmt,
              async first<T>() {
                const res = await origBoundFirst<T>();
                clearIsolateCaches();
                return res;
              },
            };
          },
          first: origFirst,
        };
      }
      return stmt;
    }) as typeof db.prepare;

    const first = (await getOverview(env, "alice@example.com", 40_010)) as { staleMarker?: boolean };
    expect(first.staleMarker).toBe(true);

    // Next call must NOT hit isolateCache (must query D1 again)
    executedSql.length = 0;
    await getOverview(env, "alice@example.com", 40_020);
    expect(executedSql.length).toBeGreaterThan(0);
  });
});

describe("syncCfAnalytics", () => {
  it("preserves existing cache when GraphQL returns HTTP 200 with errors or missing data", async () => {
    const { db } = createMockDb();
    const cachedPoints = [
      { date: "2026-11-10", requests: 1200, cachedRequests: 900, bytes: 50000, threats: 1, pageViews: 300 },
    ];
    await writeCache(db, "cf_analytics", cachedPoints, 1000);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: null, errors: [{ message: "quota exceeded" }] }), { status: 200 }),
      ),
    );

    const env = makeEnv(db, { CF_ANALYTICS_TOKEN: "cf-token" });
    await syncCfAnalytics(env, 2000, true);

    const after = await readCache(db, "cf_analytics");
    expect(after?.value).toEqual(cachedPoints);
    expect(after?.updatedAt).toBe(1000);
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe("probes.ts", () => {
  it("parses db_ok and service from PROBE_TARGETS_JSON without extracting extra secret fields", async () => {
    const { db, rows } = createMockDb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/health")) {
          return new Response(
            JSON.stringify({
              status: "healthy",
              db_ok: true,
              service: "media-api",
              extra_model: "should-not-store",
              extra_host: "should-not-store",
            }),
            { status: 200 },
          );
        }
        return new Response("<html>ok</html>", { status: 200 });
      }),
    );

    const targets = [
      { id: "site-apex", label: "example.com", url: "https://example.com/" },
      {
        id: "api-health",
        label: "api.example.com/api/health",
        url: "https://api.example.com/api/health",
        parseJson: true,
      },
    ];
    const results = await runEdgeProbes(db, 1000, targets);
    const api = results.find((r) => r.target === "api-health");
    expect(api?.ok).toBe(true);
    expect(JSON.parse(api?.detailJson ?? "{}")).toEqual({
      status: "healthy",
      db_ok: true,
      service: "media-api",
    });

    // Now simulate db_ok: false
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/health")) {
          return new Response(JSON.stringify({ status: "healthy", db_ok: false, service: "media-api" }), {
            status: 200,
          });
        }
        return new Response("ok", { status: 200 });
      }),
    );
    const unhealthy1 = await runEdgeProbes(db, 1300, targets);
    const apiBad1 = unhealthy1.find((r) => r.target === "api-health");
    expect(apiBad1?.ok).toBe(false);
    expect(rows.incidents.some((i) => i.source === "probe:api-health" && i.status === "open")).toBe(false);

    const unhealthy2 = await runEdgeProbes(db, 1600, targets);
    const apiBad2 = unhealthy2.find((r) => r.target === "api-health");
    expect(apiBad2?.ok).toBe(false);
    expect(rows.incidents.some((i) => i.source === "probe:api-health" && i.status === "open")).toBe(true);
  });
});

describe("cron.ts dynamic node heartbeat monitoring", () => {
  it("opens heartbeat incident for any discovered node after 35m and resolves immediately on ingest", async () => {
    const { db, rows } = createMockDb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    await handleIngest(db, { node_id: "eu-probe", status: "OK", summary: "ok" }, "node", 1000);
    const env = makeEnv(db, {
      HEALTHCHECKS_API_KEY: undefined,
      CF_ANALYTICS_TOKEN: undefined,
      HEARTBEAT_NODES_JSON: JSON.stringify({ "eu-probe": "EU probe" }),
    });

    await runScheduledTasks(env, 1000 + NODE_STALE_SEC + 60, false);
    const hb = rows.incidents.find((i) => i.source === "eu-probe:heartbeat");
    expect(hb?.status).toBe("open");
    expect(hb?.title).toContain("EU probe heartbeat delayed");

    await handleIngest(db, { node_id: "eu-probe", status: "OK", summary: "ok" }, "node", 1000 + NODE_STALE_SEC + 120);
    expect(hb?.status).toBe("resolved");
  });
});

describe("Worker HTTP security headers, CSRF, cooldown & error handler", () => {
  it("adds full security headers on /api/* responses and returns safe 500 JSON on unhandled exceptions", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db);

    const res = jsonResponse({ ok: true }, 200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(res.headers.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains");
    expect(res.headers.get("Permissions-Policy")).toBe("geolocation=(), camera=(), microphone=()");
    expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; frame-ancestors 'none'");

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenEnv = makeEnv({
      prepare: () => {
        throw new Error("D1 unavailable");
      },
    } as unknown as D1Database);
    const errResp = await worker.fetch(new Request("http://localhost/api/overview"), brokenEnv);
    expect(errResp.status).toBe(500);
    expect(errResp.headers.get("Cache-Control")).toBe("no-store");
    expect(errResp.headers.get("X-Frame-Options")).toBe("DENY");
    expect(await errResp.json()).toEqual({ error: "Internal server error" });
    expect(errSpy).toHaveBeenCalled();

    // Ensure healthy overview also carries headers
    const okResp = await worker.fetch(new Request("http://localhost/api/overview"), env);
    expect(okResp.status).toBe(200);
    expect(okResp.headers.get("Content-Security-Policy")).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("rejects cross-site POST /api/cron/run with 403 and enforces 60s cooldown with 429", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/health")) {
          return new Response(JSON.stringify({ status: "healthy", db_ok: true, service: "media-api" }), {
            status: 200,
          });
        }
        return new Response("ok", { status: 200 });
      }),
    );

    const crossOrigin = await worker.fetch(
      new Request("http://localhost/api/cron/run", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      }),
      env,
    );
    expect(crossOrigin.status).toBe(403);

    const crossFetchSite = await worker.fetch(
      new Request("http://localhost/api/cron/run", {
        method: "POST",
        headers: { Origin: "http://localhost", "Sec-Fetch-Site": "cross-site" },
      }),
      env,
    );
    expect(crossFetchSite.status).toBe(403);

    const missingHeaders = await worker.fetch(new Request("http://localhost/api/cron/run", { method: "POST" }), env);
    expect(missingHeaders.status).toBe(403);

    const first = await worker.fetch(
      new Request("http://localhost/api/cron/run", {
        method: "POST",
        headers: { Origin: "http://localhost", "Sec-Fetch-Site": "same-origin" },
      }),
      env,
    );
    expect(first.status).toBe(200);

    const second = await worker.fetch(
      new Request("http://localhost/api/cron/run", {
        method: "POST",
        headers: { Origin: "http://localhost", "Sec-Fetch-Site": "same-origin" },
      }),
      env,
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBeTruthy();
  });

  it("fails closed with 500 in verifyUserAccess when CF_ACCESS_AUD or team domain is unset", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db } = createMockDb();
    const req = new Request("https://ops.example.com/api/overview", {
      headers: { "cf-access-jwt-assertion": "dummy.jwt.token" },
    });

    const missingAud = await verifyUserAccess(req, makeEnv(db, { LOCAL_DEV_BYPASS: "false", CF_ACCESS_AUD: "" }));
    expect(missingAud).toEqual({ ok: false, status: 500, error: "Unavailable" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("USER_MISSING_CONFIG"));

    const missingDomain = await verifyUserAccess(
      req,
      makeEnv(db, { LOCAL_DEV_BYPASS: "false", CF_ACCESS_TEAM_DOMAIN: "   " }),
    );
    expect(missingDomain).toEqual({ ok: false, status: 500, error: "Unavailable" });
  });

  it("rejects oversized (>64KB) ingest payloads with 413 and JSON array payloads with 400", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db, { INGEST_BEARER_TOKEN: "test-ingest-token" });

    const oversized = await worker.fetch(
      new Request("http://localhost/api/ingest/vps", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "OK", summary: "x".repeat(70_000) }),
      }),
      env,
    );
    expect(oversized.status).toBe(413);

    const arrayPayload = await worker.fetch(
      new Request("http://localhost/api/ingest/vps", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify([{ status: "OK" }]),
      }),
      env,
    );
    expect(arrayPayload.status).toBe(400);
    expect(await arrayPayload.json()).toEqual({ error: "Request body must be a JSON object" });
  });

  it("resolves all duplicate open incidents for a source on recovery and omits userEmail from cache_kv", async () => {
    const { db, rows } = createMockDb();
    const env = makeEnv(db);

    rows.incidents.push(
      {
        id: 1,
        source: "probe:site-apex",
        severity: "critical",
        status: "open",
        title: "down 1",
        detail: null,
        opened_at: 1000,
        resolved_at: null,
      },
      {
        id: 2,
        source: "probe:site-apex",
        severity: "critical",
        status: "open",
        title: "down 2",
        detail: null,
        opened_at: 1005,
        resolved_at: null,
      },
    );

    await syncIncidentState(db, {
      source: "probe:site-apex",
      isHealthy: true,
      severity: "critical",
      title: "recovered",
      detail: null,
      nowSec: 1050,
    });
    expect(rows.incidents.every((r) => r.status === "open")).toBe(true);

    await syncIncidentState(db, {
      source: "probe:site-apex",
      isHealthy: true,
      severity: "critical",
      title: "recovered",
      detail: null,
      nowSec: 1100,
    });
    expect(rows.incidents.every((r) => r.status === "resolved" && r.resolved_at === 1100)).toBe(true);

    const overview = await getOverview(env, "operator@example.com", 2000);
    expect(overview.userEmail).toBe("operator@example.com");
    const cachedRow = rows.cache_kv.find((r) => r.key === "overview_snapshot");
    expect(cachedRow).toBeDefined();
    expect(cachedRow?.value_json).not.toContain("operator@example.com");
  });

  it("rejects blank CF_INGEST_ACCESS_AUD without falling back to CF_ACCESS_AUD, rejects delayed cooldown timestamps, and aborts oversized streams", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db, {
      LOCAL_DEV_BYPASS: "false",
      CF_ACCESS_AUD: "user-aud",
      CF_INGEST_ACCESS_AUD: "   ",
      INGEST_BEARER_TOKEN: "test-ingest-token",
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ingestNoAud = await verifyIngestAuth(
      new Request("https://ops.example.com/api/ingest/vps", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-token",
          "cf-access-jwt-assertion": "dummy.jwt.token",
        },
      }),
      env,
    );
    expect(ingestNoAud).toEqual({ ok: false, status: 500, error: "Unavailable" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("INGEST_MISSING_AUD"));

    expect(await tryAcquireManualCronCooldown(db, 1001, 60)).toEqual({ allowed: true });
    expect(await tryAcquireManualCronCooldown(db, 1000, 60)).toEqual({ allowed: false, retryAfterSec: 60 });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode("x".repeat(40_000));
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamRes = await worker.fetch(
      new Request("http://localhost/api/ingest/vps", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-ingest-token",
          "Content-Type": "application/json",
        },
        body: stream,
        duplex: "half",
      } as RequestInit),
      makeEnv(db, { INGEST_BEARER_TOKEN: "test-ingest-token" }),
    );
    expect(streamRes.status).toBe(413);
  });

  it("enforces ALLOWED_EMAILS case-insensitively and returns generic 403/500 bodies without config leaks", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "kid-allow";
    jwk.alg = "RS256";
    jwk.use = "sig";

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })),
    );

    const { db } = createMockDb();
    const env = makeEnv(db, {
      LOCAL_DEV_BYPASS: "false",
      CF_ACCESS_TEAM_DOMAIN: "allow-team.cloudflareaccess.com",
      CF_ACCESS_AUD: "user-aud",
      ALLOWED_EMAILS: "Operator@Example.com, backup@example.com",
    });

    const allowedJwt = await new SignJWT({ email: "operator@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "kid-allow" })
      .setIssuer("https://allow-team.cloudflareaccess.com")
      .setAudience("user-aud")
      .setExpirationTime("5m")
      .sign(privateKey);

    const okRes = await worker.fetch(
      new Request("https://ops.example.com/api/overview", {
        headers: { "cf-access-jwt-assertion": allowedJwt },
      }),
      env,
    );
    expect(okRes.status).toBe(200);

    const deniedJwt = await new SignJWT({ email: "intruder@evil.example" })
      .setProtectedHeader({ alg: "RS256", kid: "kid-allow" })
      .setIssuer("https://allow-team.cloudflareaccess.com")
      .setAudience("user-aud")
      .setExpirationTime("5m")
      .sign(privateKey);

    const deniedRes = await worker.fetch(
      new Request("https://ops.example.com/api/overview", {
        headers: { "cf-access-jwt-assertion": deniedJwt },
      }),
      env,
    );
    expect(deniedRes.status).toBe(403);
    const deniedBody = await deniedRes.text();
    expect(JSON.parse(deniedBody)).toEqual({ error: "Forbidden" });
    expect(deniedBody).not.toMatch(/Access|Cloudflare|JWT|audience|Bearer|domain|email/i);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("USER_EMAIL_NOT_ALLOWED"));

    const misconfiguredRes = await worker.fetch(
      new Request("https://ops.example.com/api/overview", {
        headers: { "cf-access-jwt-assertion": allowedJwt },
      }),
      makeEnv(db, { LOCAL_DEV_BYPASS: "false", CF_ACCESS_AUD: "" }),
    );
    expect(misconfiguredRes.status).toBe(500);
    const misconfiguredBody = await misconfiguredRes.text();
    expect(JSON.parse(misconfiguredBody)).toEqual({ error: "Unavailable" });
    expect(misconfiguredBody).not.toMatch(/Access|Cloudflare|JWT|audience|Bearer|domain|configuration/i);
  });

  it("limits ingest node_id to HEARTBEAT_NODES_JSON keys plus PRIMARY_NODE_ID when set", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db } = createMockDb();
    const env = makeEnv(db, {
      INGEST_BEARER_TOKEN: "test-ingest-token",
      PRIMARY_NODE_ID: "vps",
      HEARTBEAT_NODES_JSON: JSON.stringify({ "azure-fr": "Azure FR" }),
    });

    const allowedPrimary = await worker.fetch(
      new Request("http://localhost/api/ingest/vps", {
        method: "POST",
        headers: { Authorization: "Bearer test-ingest-token", "Content-Type": "application/json" },
        body: JSON.stringify({ status: "OK" }),
      }),
      env,
    );
    expect(allowedPrimary.status).toBe(202);

    const allowedSecondary = await worker.fetch(
      new Request("http://localhost/api/ingest/node", {
        method: "POST",
        headers: { Authorization: "Bearer test-ingest-token", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "azure-fr", status: "OK" }),
      }),
      env,
    );
    expect(allowedSecondary.status).toBe(202);

    const unknownNode = await worker.fetch(
      new Request("http://localhost/api/ingest/node", {
        method: "POST",
        headers: { Authorization: "Bearer test-ingest-token", "Content-Type": "application/json" },
        body: JSON.stringify({ node_id: "rogue-node", status: "OK" }),
      }),
      env,
    );
    expect(unknownNode.status).toBe(403);
    expect(await unknownNode.json()).toEqual({ error: "Forbidden" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("UNKNOWN_NODE_ID"));
  });

  it("opens a warn incident 14 days before service token expiry and resolves when >14d or removed", async () => {
    const { db, rows } = createMockDb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    // 2027-01-05T00:00:00Z
    const nowSec = Math.floor(Date.parse("2027-01-05T00:00:00Z") / 1000);
    const envWithExpiring = makeEnv(db, {
      PROBE_TARGETS_JSON: "[]",
      SERVICE_TOKEN_EXPIRIES_JSON: JSON.stringify({
        "azure-fr": "2027-01-15", // 10 days away -> warn
        vps: "2027-03-01", // >14 days away -> healthy
      }),
    });

    await runScheduledTasks(envWithExpiring, nowSec);
    const openTokenIncidents = rows.incidents.filter(
      (i) => i.source.startsWith("token-expiry:") && i.status === "open",
    );
    expect(openTokenIncidents).toHaveLength(1);
    expect(openTokenIncidents[0].source).toBe("token-expiry:azure-fr");
    expect(openTokenIncidents[0].severity).toBe("warn");

    // Rotate azure-fr to >14 days away and remove vps -> resolves azure-fr incident
    const envRotated = makeEnv(db, {
      PROBE_TARGETS_JSON: "[]",
      SERVICE_TOKEN_EXPIRIES_JSON: JSON.stringify({
        "azure-fr": "2027-06-01",
      }),
    });
    await runScheduledTasks(envRotated, nowSec + 300);
    expect(rows.incidents.every((i) => i.status === "resolved")).toBe(true);

    // Re-open, then remove entirely from SERVICE_TOKEN_EXPIRIES_JSON -> also resolves
    await runScheduledTasks(envWithExpiring, nowSec + 600);
    expect(rows.incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    await runScheduledTasks(makeEnv(db, { PROBE_TARGETS_JSON: "[]" }), nowSec + 900);
    expect(rows.incidents.every((i) => i.status === "resolved")).toBe(true);
  });

  it("preserves open token-expiry warnings on malformed JSON or unparseable entry dates", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, rows } = createMockDb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    const nowSec = Math.floor(Date.parse("2027-01-05T00:00:00Z") / 1000);
    await runScheduledTasks(
      makeEnv(db, {
        PROBE_TARGETS_JSON: "[]",
        SERVICE_TOKEN_EXPIRIES_JSON: JSON.stringify({ "azure-fr": "2027-01-15" }),
      }),
      nowSec,
    );
    expect(rows.incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    // Malformed JSON should preserve the open incident and log config_invalid
    await runScheduledTasks(
      makeEnv(db, {
        PROBE_TARGETS_JSON: "[]",
        SERVICE_TOKEN_EXPIRIES_JSON: "{not-valid-json",
      }),
      nowSec + 300,
    );
    expect(rows.incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    // Non-object JSON (e.g., array) should also preserve the open incident
    await runScheduledTasks(
      makeEnv(db, {
        PROBE_TARGETS_JSON: "[]",
        SERVICE_TOKEN_EXPIRIES_JSON: "[]",
      }),
      nowSec + 600,
    );
    expect(rows.incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    // Unparseable date for that entry should preserve the open incident
    await runScheduledTasks(
      makeEnv(db, {
        PROBE_TARGETS_JSON: "[]",
        SERVICE_TOKEN_EXPIRIES_JSON: JSON.stringify({ "azure-fr": "not-a-date" }),
      }),
      nowSec + 900,
    );
    expect(rows.incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    const structuredLogs = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.startsWith("{"))
      .map((s) => JSON.parse(s) as { event: string; source: string; status: number; ms: number });
    expect(structuredLogs).toContainEqual({
      event: "config_invalid",
      source: "SERVICE_TOKEN_EXPIRIES_JSON",
      status: 0,
      ms: 0,
    });
    expect(structuredLogs).toContainEqual({
      event: "config_invalid",
      source: "token-expiry:azure-fr",
      status: 0,
      ms: 0,
    });
    warnSpy.mockRestore();
  });

  it("emits structured JSON logs on sync and probe failures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db } = createMockDb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("error", { status: 502 })),
    );

    const env = makeEnv(db, {
      HEALTHCHECKS_API_KEY: "hc-key",
      PROBE_TARGETS_JSON: JSON.stringify([{ id: "api", label: "api", url: "https://api.example.com/health" }]),
    });

    await runScheduledTasks(env, 1_700_000_000);
    const structuredLogs = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.startsWith("{"))
      .map((s) => JSON.parse(s) as { event: string; source: string; status: number; ms: number });

    expect(
      structuredLogs.some((l) => l.event === "sync_failed" && l.source === "healthchecks" && l.status === 502),
    ).toBe(true);
    expect(structuredLogs.some((l) => l.event === "probe_failed" && l.source === "probe:api" && l.status === 502)).toBe(
      true,
    );
  });
});

describe("Incident debounce, batching & migration", () => {
  it("debounces flapping probe sequences (bad, good, bad, good stays closed; bad, bad opens; good, good closes)", async () => {
    const { db, rows } = createMockDb();
    const probeBad = {
      source: "probe:site-apex",
      isHealthy: false,
      severity: "critical" as const,
      title: "example.com unreachable or unhealthy",
      detail: "HTTP 502",
    };
    const probeGood = {
      source: "probe:site-apex",
      isHealthy: true,
      severity: "critical" as const,
      title: "example.com unreachable or unhealthy",
      detail: null,
    };

    await syncIncidentStates(db, [probeBad], 1000);
    await syncIncidentStates(db, [probeGood], 1300);
    await syncIncidentStates(db, [probeBad], 1600);
    await syncIncidentStates(db, [probeGood], 1900);
    expect(rows.incidents).toHaveLength(0);

    await syncIncidentStates(db, [probeBad], 2200);
    expect(rows.incidents).toHaveLength(0);
    await syncIncidentStates(db, [probeBad], 2500);
    expect(rows.incidents).toHaveLength(1);
    expect(rows.incidents[0].status).toBe("open");

    await syncIncidentStates(db, [probeGood], 2800);
    expect(rows.incidents[0].status).toBe("open");
    await syncIncidentStates(db, [probeGood], 3100);
    expect(rows.incidents[0].status).toBe("resolved");
    expect(rows.incidents[0].resolved_at).toBe(3100);
  });

  it("debounces watchdog WARN (2 open, 3 OK close), ignores flapping, and opens FAIL immediately", async () => {
    const { db, rows } = createMockDb();

    // Flapping WARN, OK, WARN, OK stays closed
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 1000);
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 1300);
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 1600);
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 1900);
    expect(rows.incidents).toHaveLength(0);

    // 2 consecutive WARNs open; 3 consecutive OKs close
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 2200);
    expect(rows.incidents).toHaveLength(0);
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 2500);
    expect(rows.incidents).toHaveLength(1);
    expect(rows.incidents[0].severity).toBe("warn");
    expect(rows.incidents[0].status).toBe("open");

    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 2800);
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 3100);
    expect(rows.incidents[0].status).toBe("open");
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 3400);
    expect(rows.incidents[0].status).toBe("resolved");

    // FAIL opens immediately on first ingest
    await handleIngest(db, { status: "FAIL", summary: "service down" }, "vps", 3700);
    expect(rows.incidents).toHaveLength(2);
    expect(rows.incidents[1].severity).toBe("critical");
    expect(rows.incidents[1].status).toBe("open");
  });

  it("executes syncIncidentStates in a single atomic db.batch with zero prior SELECT reads", async () => {
    const { db, rows, executedSql, batchSizes } = createMockDb();

    await syncIncidentStates(
      db,
      [
        {
          source: "probe:site-apex",
          kind: "probe",
          isHealthy: false,
          severity: "critical",
          title: "apex down",
          detail: "502",
        },
        {
          source: "probe:api-health",
          kind: "probe",
          isHealthy: false,
          severity: "critical",
          title: "api down",
          detail: "503",
        },
        {
          source: "vps:heartbeat",
          kind: "heartbeat",
          isHealthy: false,
          severity: "warn",
          title: "vps stale",
          detail: "Last ingest at 2026-01-01T00:00:00.000Z",
        },
      ],
      5000,
    );

    const priorSelects = executedSql.filter((s) => s.trimStart().startsWith("SELECT"));
    const stateUpserts = executedSql.filter((s) => s.includes("INSERT INTO incident_state"));
    expect(priorSelects).toHaveLength(0);
    expect(stateUpserts).toHaveLength(3);
    expect(batchSizes).toEqual([9]); // 3 unhealthy items * 3 statements each in one atomic batch
    expect(rows.incidents).toHaveLength(1);
    expect(rows.incidents[0].source).toBe("vps:heartbeat");
    expect(rows.incident_state).toHaveLength(3);
  });

  it("deduplicates duplicate sources in a single syncIncidentStates batch", async () => {
    const { db, rows } = createMockDb();

    // Two failed items for the same probe in one batch must only count once (stays closed after 1st batch).
    await syncIncidentStates(
      db,
      [
        { source: "probe:dup", kind: "probe", isHealthy: false, severity: "warn", title: "dup warn", detail: "502" },
        {
          source: "probe:dup",
          kind: "probe",
          isHealthy: false,
          severity: "critical",
          title: "dup down",
          detail: "503",
        },
      ],
      6000,
    );
    expect(rows.incident_state.find((s) => s.source === "probe:dup")?.consecutive_bad).toBe(1);
    expect(rows.incidents).toHaveLength(0);

    // Mixed healthy + unhealthy for the same source in one batch prefers unhealthy, opening on the 2nd batch.
    await syncIncidentStates(
      db,
      [
        { source: "probe:dup", kind: "probe", isHealthy: true, severity: "critical", title: "dup ok", detail: null },
        {
          source: "probe:dup",
          kind: "probe",
          isHealthy: false,
          severity: "critical",
          title: "dup down",
          detail: "503",
        },
      ],
      6300,
    );
    expect(rows.incident_state.find((s) => s.source === "probe:dup")?.consecutive_bad).toBe(2);
    expect(rows.incidents).toHaveLength(1);
    expect(rows.incidents[0].severity).toBe("critical");
  });

  it("uses 1/1 heartbeat thresholds even when node_id is 'probe' or 'watchdog' (with or without kind)", async () => {
    expect(getIncidentDebouncePolicy("probe:heartbeat", "heartbeat")).toEqual({
      openAfter: 1,
      closeAfter: 1,
      immediateOnCritical: false,
    });
    expect(getIncidentDebouncePolicy("watchdog:heartbeat", "heartbeat")).toEqual({
      openAfter: 1,
      closeAfter: 1,
      immediateOnCritical: false,
    });
    expect(getIncidentDebouncePolicy("probe:heartbeat")).toEqual({
      openAfter: 1,
      closeAfter: 1,
      immediateOnCritical: false,
    });
    expect(getIncidentDebouncePolicy("watchdog:heartbeat")).toEqual({
      openAfter: 1,
      closeAfter: 1,
      immediateOnCritical: false,
    });

    const { db, rows } = createMockDb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    await handleIngest(db, { node_id: "probe", status: "OK", summary: "ok" }, "vps", 1000);
    await handleIngest(db, { node_id: "watchdog", status: "OK", summary: "ok" }, "vps", 1000);

    const env = makeEnv(db, {
      HEALTHCHECKS_API_KEY: undefined,
      CF_ANALYTICS_TOKEN: undefined,
      PROBE_TARGETS_JSON: "[]",
    });

    // Single stale cron run must open both heartbeat incidents immediately (openAfter = 1)
    const staleAt = 1000 + NODE_STALE_SEC + 60;
    await runScheduledTasks(env, staleAt, false);
    const probeHb = rows.incidents.find((i) => i.source === "probe:heartbeat");
    const watchdogHb = rows.incidents.find((i) => i.source === "watchdog:heartbeat");
    expect(probeHb?.status).toBe("open");
    expect(watchdogHb?.status).toBe("open");

    // Single healthy ingest must resolve each heartbeat incident immediately (closeAfter = 1)
    await handleIngest(db, { node_id: "probe", status: "OK", summary: "ok" }, "vps", staleAt + 60);
    await handleIngest(db, { node_id: "watchdog", status: "OK", summary: "ok" }, "vps", staleAt + 60);
    expect(probeHb?.status).toBe("resolved");
    expect(watchdogHb?.status).toBe("resolved");
  });

  it("keeps stale heartbeat detail stable across cron runs without rewriting unchanged open incidents", async () => {
    const { db, rows } = createMockDb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    await handleIngest(db, { node_id: "vps", status: "OK", summary: "ok" }, "vps", 1000);
    const env = makeEnv(db, {
      HEALTHCHECKS_API_KEY: undefined,
      CF_ANALYTICS_TOKEN: undefined,
      PROBE_TARGETS_JSON: "[]",
    });

    await runScheduledTasks(env, 1000 + NODE_STALE_SEC + 60, false);
    const hb = rows.incidents.find((i) => i.source === "vps:heartbeat" && i.status === "open");
    expect(hb?.detail).toBe(`Last ingest at ${new Date(1000 * 1000).toISOString()}`);

    await runScheduledTasks(env, 1000 + NODE_STALE_SEC + 360, false);
    const openHb = rows.incidents.filter((i) => i.source === "vps:heartbeat" && i.status === "open");
    expect(openHb).toHaveLength(1);
    expect(hb?.detail).toBe(`Last ingest at ${new Date(1000 * 1000).toISOString()}`);
  });

  it("applies 0004_incident_state.sql cleanly on top of existing migrations 0001-0003", async () => {
    const fs = (await import("node:fs" as string)) as { readFileSync: (path: URL, enc: string) => string };
    const { DatabaseSync } = (await import("node:sqlite" as string)) as {
      DatabaseSync: new (
        path: string,
      ) => {
        exec: (sql: string) => void;
        prepare: (sql: string) => { get: (...args: unknown[]) => unknown };
        close: () => void;
      };
    };

    const sqlite = new DatabaseSync(":memory:");
    try {
      const migrationFiles = ["0001_init.sql", "0002_indexes.sql", "0003_incident_unique_and_cleanup.sql"];
      const baseUrl = (import.meta as unknown as { url: string }).url;
      for (const file of migrationFiles) {
        const sql = fs.readFileSync(new URL(`../migrations/${file}`, baseUrl), "utf8");
        sqlite.exec(sql);
      }

      // Seed pre-existing incident row before applying 0004
      sqlite.exec(
        "INSERT INTO incidents (source, severity, status, title, detail, opened_at) VALUES ('vps:heartbeat', 'warn', 'open', 'stale', 'Last ingest at 2026-01-01T00:00:00.000Z', 1000)",
      );

      const m0004 = fs.readFileSync(new URL("../migrations/0004_incident_state.sql", baseUrl), "utf8");
      sqlite.exec(m0004);

      sqlite.exec(
        "INSERT INTO incident_state (source, consecutive_bad, consecutive_good, updated_at) VALUES ('probe:site-apex', 1, 0, 2000)",
      );
      const row = sqlite
        .prepare("SELECT source, consecutive_bad, consecutive_good, updated_at FROM incident_state WHERE source = ?")
        .get("probe:site-apex") as {
        source: string;
        consecutive_bad: number;
        consecutive_good: number;
        updated_at: number;
      };
      expect(row).toEqual({
        source: "probe:site-apex",
        consecutive_bad: 1,
        consecutive_good: 0,
        updated_at: 2000,
      });
    } finally {
      sqlite.close();
    }
  });
});
