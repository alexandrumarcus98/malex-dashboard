import { env as testEnv } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

interface IncidentRow {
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

interface IncidentStateRow {
  source: string;
  consecutive_bad: number;
  consecutive_good: number;
  updated_at: number;
}

async function allRows<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const res = await db
    .prepare(sql)
    .bind(...params)
    .all<T>();
  return res.results;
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

beforeEach(async () => {
  await testEnv.DB.batch([
    testEnv.DB.prepare("DELETE FROM probe_samples"),
    testEnv.DB.prepare("DELETE FROM vps_snapshots"),
    testEnv.DB.prepare("DELETE FROM incidents"),
    testEnv.DB.prepare("DELETE FROM incident_state"),
    testEnv.DB.prepare("DELETE FROM cache_kv"),
  ]);
});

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
    const db = testEnv.DB;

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
    let snapshots = await allRows<SnapshotRow>(db, "SELECT * FROM vps_snapshots ORDER BY id ASC");
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(snapshots[0].disk_pct).toBe(100);
    expect(snapshots[0].hostname).toBe("prod-host-1");
    expect(snapshots[0].backup_primary_age_h).toBe(4.5);
    expect(snapshots[0].aux_total).toBe(7);
    expect(incidents).toHaveLength(0);

    await handleIngest(db, { hostname: "prod-host-1", status: "WARN", disk_pct: 92 }, "vps", 1300);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(1);
    expect(incidents[0].status).toBe("open");

    await handleIngest(db, { status: "OK", disk_pct: 42, mem_avail_mb: 3800, backup_primary_age_h: 2.0 }, "vps", 1600);
    await handleIngest(db, { status: "OK", disk_pct: 42, mem_avail_mb: 3800, backup_primary_age_h: 2.0 }, "vps", 1900);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents[0].status).toBe("open");

    const ok = await handleIngest(
      db,
      { status: "OK", disk_pct: 42, mem_avail_mb: 3800, backup_primary_age_h: 2.0 },
      "vps",
      2200,
    );
    expect(ok).toEqual({ ok: true, nodeId: "vps", status: "OK" });
    snapshots = await allRows<SnapshotRow>(db, "SELECT * FROM vps_snapshots ORDER BY id ASC");
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(snapshots[4].backup_primary_age_h).toBe(2.0);
    expect(incidents[0].status).toBe("resolved");
    expect(incidents[0].resolved_at).toBe(2200);
  });

  it("rejects invalid status payloads and invalid explicit node_id with 400 error", async () => {
    const db = testEnv.DB;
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
    const db = testEnv.DB;

    await syncIncidentState(db, {
      source: "vps:heartbeat",
      isHealthy: false,
      severity: "warn",
      title: "VPS watchdog heartbeat delayed (>35m)",
      detail: "Last ingest 40m ago",
      nowSec: 1000,
    });
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(1);
    expect(incidents[0].detail).toBe("Last ingest 40m ago");

    await syncIncidentState(db, {
      source: "vps:heartbeat",
      isHealthy: false,
      severity: "warn",
      title: "VPS watchdog heartbeat delayed (>35m)",
      detail: "Last ingest 55m ago",
      nowSec: 1900,
    });
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(1);
    expect(incidents[0].detail).toBe("Last ingest 55m ago");
  });
});

describe("getOverview & getHistory", () => {
  it("breaks same-second vps_snapshots ties by id DESC, returns sanitized config, and marks stale remote-probe as WARN", async () => {
    const db = testEnv.DB;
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
    const db = testEnv.DB;
    const nowSec = 10_000_000;
    const since7d = nowSec - 7 * 86400;

    // Seed 3000 probe samples across 7d (exceeding old 2500 ASC limit)
    for (let start = 0; start < 3000; start += 500) {
      const values: string[] = [];
      for (let i = start; i < Math.min(start + 500, 3000); i++) {
        values.push(`('site-apex', 1, 200, ${20 + (i % 10)}, NULL, NULL, ${since7d + i * 200})`);
      }
      await db
        .prepare(
          `INSERT INTO probe_samples (target, ok, status_code, latency_ms, detail_json, error, checked_at) VALUES ${values.join(",")}`,
        )
        .run();
    }
    for (let start = 0; start < 800; start += 400) {
      const values: string[] = [];
      for (let i = start; i < Math.min(start + 400, 800); i++) {
        values.push(
          `('vps', 'host-a', 'OK', 50, ${3000 + i}, 8000, 0, 0, 1, 1, 1, '[]', 0, 0, '[]', NULL, ${since7d + i * 750})`,
        );
      }
      await db
        .prepare(
          `INSERT INTO vps_snapshots (node_id, hostname, status, disk_pct, mem_avail_mb, mem_total_mb, swap_used_pct, swap_used_mb, backup_primary_age_h, backup_app_age_h, backup_sync_age_h, containers_json, aux_running, aux_total, ports_json, summary, created_at) VALUES ${values.join(",")}`,
        )
        .run();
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

    vi.spyOn(db, "withSession").mockReturnValue(db as unknown as D1DatabaseSession);
    const prepareSpy = vi.spyOn(db, "prepare");
    const noProbes = await getHistory(db, "7d", nowSec, false);
    expect(noProbes.probeSeries).toEqual([]);
    expect(prepareSpy.mock.calls.some(([sql]) => sql.includes("probe_samples"))).toBe(false);

    // Default /api/history omits probes unless includeProbes=1
    const env = makeEnv(db, { LOCAL_DEV_BYPASS: "true" });
    const defaultHistRes = await worker.fetch(new Request("http://localhost/api/history?range=24h"), env);
    const defaultHist = (await defaultHistRes.json()) as { probeSeries: unknown[] };
    expect(defaultHist.probeSeries).toEqual([]);
  });

  it("serves warm overview and 7d history from in-isolate cache without D1 reads, merges userEmail per request, and clears on invalidation", async () => {
    const db = testEnv.DB;
    vi.spyOn(db, "withSession").mockReturnValue(db as unknown as D1DatabaseSession);
    const prepareSpy = vi.spyOn(db, "prepare");
    const env = makeEnv(db);

    const first = await getOverview(env, "alice@example.com", 10_000);
    expect(first.userEmail).toBe("alice@example.com");
    expect(prepareSpy).toHaveBeenCalled();

    prepareSpy.mockClear();
    const second = await getOverview(env, "bob@example.com", 10_010);
    expect(second.userEmail).toBe("bob@example.com");
    expect(prepareSpy).not.toHaveBeenCalled();

    const hist1 = await getHistory(db, "7d", 10_000, false);
    expect(hist1.range).toBe("7d");
    prepareSpy.mockClear();
    const hist2 = await getHistory(db, "7d", 10_020, false);
    expect(hist2.range).toBe("7d");
    expect(prepareSpy).not.toHaveBeenCalled();

    await invalidateDashboardCaches(db);
    prepareSpy.mockClear();
    await getOverview(env, "alice@example.com", 10_030);
    expect(prepareSpy).toHaveBeenCalled();
  });

  it("uses D1 withSession('first-unconstrained') for read-only queries and primary for post-cron reads", async () => {
    const db = testEnv.DB;
    const withSessionSpy = vi.spyOn(db, "withSession");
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
    const db = testEnv.DB;
    const env = makeEnv(db);

    await handleIngest(db, { node_id: "vps", status: "OK", summary: "all green" }, "vps", 30_000);
    await handleIngest(db, { node_id: "vps", status: "OK", summary: "all green" }, "vps", 30_300);

    let snapshots = await allRows<SnapshotRow>(db, "SELECT * FROM vps_snapshots ORDER BY id ASC");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0].summary).toBe("all green");
    expect(snapshots[1].summary).toBeNull();

    const ov = (await getOverview(env, "alice@example.com", 30_310)) as { vps: { summary: string | null } };
    expect(ov.vps.summary).toBe("all green");

    // Absent summary (null) must not fall back to the previous non-null summary
    await handleIngest(db, { node_id: "vps", status: "OK" }, "vps", 30_600);
    snapshots = await allRows<SnapshotRow>(db, "SELECT * FROM vps_snapshots ORDER BY id ASC");
    expect(snapshots[2].summary).toBe("");
    const ovAbsent = (await getOverview(env, "alice@example.com", 30_610)) as { vps: { summary: string | null } };
    expect(ovAbsent.vps.summary).toBeNull();
  });

  it("does not repopulate isolateCache when invalidateDashboardCaches runs mid-flight", async () => {
    const db = testEnv.DB;
    const env = makeEnv(db);

    await writeCache(db, "overview_snapshot", { overallStatus: "OK", staleMarker: true }, 40_000);

    // Simulate invalidation happening while readCache is in flight
    vi.spyOn(db, "withSession").mockReturnValue(db as unknown as D1DatabaseSession);
    const origPrepare = db.prepare.bind(db);
    let invalidated = false;
    const prepareSpy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes("FROM cache_kv WHERE key = ?") && !invalidated) {
        invalidated = true;
        const origBind = stmt.bind.bind(stmt);
        vi.spyOn(stmt, "bind").mockImplementation((...args: unknown[]) => {
          const boundStmt = origBind(...args);
          const origBoundFirst = boundStmt.first.bind(boundStmt);
          vi.spyOn(boundStmt, "first").mockImplementation(async <T>() => {
            const res = await origBoundFirst<T>();
            clearIsolateCaches();
            return res;
          });
          return boundStmt;
        });
      }
      return stmt;
    });

    const first = (await getOverview(env, "alice@example.com", 40_010)) as { staleMarker?: boolean };
    expect(first.staleMarker).toBe(true);

    // Next call must NOT hit isolateCache (must query D1 again)
    prepareSpy.mockClear();
    await getOverview(env, "alice@example.com", 40_020);
    expect(prepareSpy).toHaveBeenCalled();
  });
});

describe("syncCfAnalytics", () => {
  it("preserves existing cache when GraphQL returns HTTP 200 with errors or missing data", async () => {
    const db = testEnv.DB;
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
    const db = testEnv.DB;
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
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.some((i) => i.source === "probe:api-health" && i.status === "open")).toBe(false);

    const unhealthy2 = await runEdgeProbes(db, 1600, targets);
    const apiBad2 = unhealthy2.find((r) => r.target === "api-health");
    expect(apiBad2?.ok).toBe(false);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.some((i) => i.source === "probe:api-health" && i.status === "open")).toBe(true);
  });
});

describe("cron.ts dynamic node heartbeat monitoring", () => {
  it("opens heartbeat incident for any discovered node after 35m and resolves immediately on ingest", async () => {
    const db = testEnv.DB;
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
    let hb = (await allRows<IncidentRow>(db, "SELECT * FROM incidents WHERE source = ?", "eu-probe:heartbeat"))[0];
    expect(hb?.status).toBe("open");
    expect(hb?.title).toContain("EU probe heartbeat delayed");

    await handleIngest(db, { node_id: "eu-probe", status: "OK", summary: "ok" }, "node", 1000 + NODE_STALE_SEC + 120);
    hb = (await allRows<IncidentRow>(db, "SELECT * FROM incidents WHERE source = ?", "eu-probe:heartbeat"))[0];
    expect(hb?.status).toBe("resolved");
  });
});

describe("Worker HTTP security headers, CSRF, cooldown & error handler", () => {
  it("adds full security headers on /api/* responses and returns safe 500 JSON on unhandled exceptions", async () => {
    const db = testEnv.DB;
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
    const db = testEnv.DB;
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
    const db = testEnv.DB;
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
    const db = testEnv.DB;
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

  it("enforces unique open incident per source, resolves on recovery, and omits userEmail from cache_kv", async () => {
    const db = testEnv.DB;
    const env = makeEnv(db);

    await db
      .prepare(
        "INSERT INTO incidents (source, severity, status, title, detail, opened_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind("probe:site-apex", "critical", "open", "down 1", null, 1000, null)
      .run();

    await expect(
      db
        .prepare(
          "INSERT INTO incidents (source, severity, status, title, detail, opened_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind("probe:site-apex", "critical", "open", "down 2", null, 1005, null)
        .run(),
    ).rejects.toThrow(/UNIQUE/i);

    await syncIncidentState(db, {
      source: "probe:site-apex",
      isHealthy: true,
      severity: "critical",
      title: "recovered",
      detail: null,
      nowSec: 1050,
    });
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.every((r) => r.status === "open")).toBe(true);

    await syncIncidentState(db, {
      source: "probe:site-apex",
      isHealthy: true,
      severity: "critical",
      title: "recovered",
      detail: null,
      nowSec: 1100,
    });
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.every((r) => r.status === "resolved" && r.resolved_at === 1100)).toBe(true);

    const overview = await getOverview(env, "operator@example.com", 2000);
    expect(overview.userEmail).toBe("operator@example.com");
    const cachedRow = (await allRows<CacheKvRow>(db, "SELECT * FROM cache_kv WHERE key = ?", "overview_snapshot"))[0];
    expect(cachedRow).toBeDefined();
    expect(cachedRow?.value_json).not.toContain("operator@example.com");
  });

  it("rejects blank CF_INGEST_ACCESS_AUD without falling back to CF_ACCESS_AUD, rejects delayed cooldown timestamps, and aborts oversized streams", async () => {
    const db = testEnv.DB;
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

    const db = testEnv.DB;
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
    const db = testEnv.DB;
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
    const db = testEnv.DB;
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
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    const openTokenIncidents = incidents.filter((i) => i.source.startsWith("token-expiry:") && i.status === "open");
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
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.every((i) => i.status === "resolved")).toBe(true);

    // Re-open, then remove entirely from SERVICE_TOKEN_EXPIRIES_JSON -> also resolves
    await runScheduledTasks(envWithExpiring, nowSec + 600);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    await runScheduledTasks(makeEnv(db, { PROBE_TARGETS_JSON: "[]" }), nowSec + 900);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.every((i) => i.status === "resolved")).toBe(true);
  });

  it("preserves open token-expiry warnings on malformed JSON or unparseable entry dates", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = testEnv.DB;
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
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    // Malformed JSON should preserve the open incident and log config_invalid
    await runScheduledTasks(
      makeEnv(db, {
        PROBE_TARGETS_JSON: "[]",
        SERVICE_TOKEN_EXPIRIES_JSON: "{not-valid-json",
      }),
      nowSec + 300,
    );
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    // Non-object JSON (e.g., array) should also preserve the open incident
    await runScheduledTasks(
      makeEnv(db, {
        PROBE_TARGETS_JSON: "[]",
        SERVICE_TOKEN_EXPIRIES_JSON: "[]",
      }),
      nowSec + 600,
    );
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

    // Unparseable date for that entry should preserve the open incident
    await runScheduledTasks(
      makeEnv(db, {
        PROBE_TARGETS_JSON: "[]",
        SERVICE_TOKEN_EXPIRIES_JSON: JSON.stringify({ "azure-fr": "not-a-date" }),
      }),
      nowSec + 900,
    );
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(incidents.some((i) => i.source === "token-expiry:azure-fr" && i.status === "open")).toBe(true);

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
    const db = testEnv.DB;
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
    const db = testEnv.DB;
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
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(0);

    await syncIncidentStates(db, [probeBad], 2200);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(0);
    await syncIncidentStates(db, [probeBad], 2500);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(1);
    expect(incidents[0].status).toBe("open");

    await syncIncidentStates(db, [probeGood], 2800);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents[0].status).toBe("open");
    await syncIncidentStates(db, [probeGood], 3100);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents[0].status).toBe("resolved");
    expect(incidents[0].resolved_at).toBe(3100);
  });

  it("debounces watchdog WARN (2 open, 3 OK close), ignores flapping, and opens FAIL immediately", async () => {
    const db = testEnv.DB;

    // Flapping WARN, OK, WARN, OK stays closed
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 1000);
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 1300);
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 1600);
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 1900);
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(0);

    // 2 consecutive WARNs open; 3 consecutive OKs close
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 2200);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(0);
    await handleIngest(db, { status: "WARN", summary: "disk 91%" }, "vps", 2500);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(1);
    expect(incidents[0].severity).toBe("warn");
    expect(incidents[0].status).toBe("open");

    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 2800);
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 3100);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents[0].status).toBe("open");
    await handleIngest(db, { status: "OK", summary: "ok" }, "vps", 3400);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents[0].status).toBe("resolved");

    // FAIL opens immediately on first ingest
    await handleIngest(db, { status: "FAIL", summary: "service down" }, "vps", 3700);
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    expect(incidents).toHaveLength(2);
    expect(incidents[1].severity).toBe("critical");
    expect(incidents[1].status).toBe("open");
  });

  it("executes syncIncidentStates in a single atomic db.batch with zero prior SELECT reads", async () => {
    const db = testEnv.DB;
    const prepareSpy = vi.spyOn(db, "prepare");
    const batchSpy = vi.spyOn(db, "batch");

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

    const executedSql = prepareSpy.mock.calls.map(([sql]) => sql);
    const priorSelects = executedSql.filter((s) => s.trimStart().startsWith("SELECT"));
    const stateUpserts = executedSql.filter((s) => s.includes("INSERT INTO incident_state"));
    expect(priorSelects).toHaveLength(0);
    expect(stateUpserts).toHaveLength(2);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0][0]).toHaveLength(9); // 3 unhealthy items * 3 statements each in one atomic batch

    const incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents ORDER BY id ASC");
    const states = await allRows<IncidentStateRow>(db, "SELECT * FROM incident_state");
    expect(incidents).toHaveLength(1);
    expect(incidents[0].source).toBe("vps:heartbeat");
    expect(states).toHaveLength(3);
  });

  it("deduplicates duplicate sources in a single syncIncidentStates batch", async () => {
    const db = testEnv.DB;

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
    let state = (await allRows<IncidentStateRow>(db, "SELECT * FROM incident_state WHERE source = ?", "probe:dup"))[0];
    let incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(state?.consecutive_bad).toBe(1);
    expect(incidents).toHaveLength(0);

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
    state = (await allRows<IncidentStateRow>(db, "SELECT * FROM incident_state WHERE source = ?", "probe:dup"))[0];
    incidents = await allRows<IncidentRow>(db, "SELECT * FROM incidents");
    expect(state?.consecutive_bad).toBe(2);
    expect(incidents).toHaveLength(1);
    expect(incidents[0].severity).toBe("critical");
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

    const db = testEnv.DB;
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
    let probeHb = (await allRows<IncidentRow>(db, "SELECT * FROM incidents WHERE source = ?", "probe:heartbeat"))[0];
    let watchdogHb = (
      await allRows<IncidentRow>(db, "SELECT * FROM incidents WHERE source = ?", "watchdog:heartbeat")
    )[0];
    expect(probeHb?.status).toBe("open");
    expect(watchdogHb?.status).toBe("open");

    // Single healthy ingest must resolve each heartbeat incident immediately (closeAfter = 1)
    await handleIngest(db, { node_id: "probe", status: "OK", summary: "ok" }, "vps", staleAt + 60);
    await handleIngest(db, { node_id: "watchdog", status: "OK", summary: "ok" }, "vps", staleAt + 60);
    probeHb = (await allRows<IncidentRow>(db, "SELECT * FROM incidents WHERE source = ?", "probe:heartbeat"))[0];
    watchdogHb = (await allRows<IncidentRow>(db, "SELECT * FROM incidents WHERE source = ?", "watchdog:heartbeat"))[0];
    expect(probeHb?.status).toBe("resolved");
    expect(watchdogHb?.status).toBe("resolved");
  });

  it("keeps stale heartbeat detail stable across cron runs without rewriting unchanged open incidents", async () => {
    const db = testEnv.DB;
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
    let openHb = await allRows<IncidentRow>(
      db,
      "SELECT * FROM incidents WHERE source = ? AND status = 'open'",
      "vps:heartbeat",
    );
    expect(openHb[0]?.detail).toBe(`Last ingest at ${new Date(1000 * 1000).toISOString()}`);

    await runScheduledTasks(env, 1000 + NODE_STALE_SEC + 360, false);
    openHb = await allRows<IncidentRow>(
      db,
      "SELECT * FROM incidents WHERE source = ? AND status = 'open'",
      "vps:heartbeat",
    );
    expect(openHb).toHaveLength(1);
    expect(openHb[0]?.detail).toBe(`Last ingest at ${new Date(1000 * 1000).toISOString()}`);
  });

  it("applies 0004_incident_state.sql and unique open-incident index cleanly in real D1", async () => {
    const db = testEnv.DB;

    const schemaObjects = await allRows<{ name: string; type: string }>(
      db,
      "SELECT name, type FROM sqlite_master WHERE name IN ('incident_state', 'idx_incidents_open_source') ORDER BY name",
    );
    expect(schemaObjects).toEqual([
      { name: "idx_incidents_open_source", type: "index" },
      { name: "incident_state", type: "table" },
    ]);

    const columns = await allRows<{ name: string; type: string; pk: number }>(db, "PRAGMA table_info(incident_state)");
    expect(columns.map((c) => c.name)).toEqual(["source", "consecutive_bad", "consecutive_good", "updated_at"]);
    expect(columns.find((c) => c.name === "source")?.pk).toBe(1);

    const indexes = await allRows<{ name: string; unique: number }>(db, "PRAGMA index_list(incidents)");
    expect(indexes.some((idx) => idx.name === "idx_incidents_open_source" && idx.unique === 1)).toBe(true);

    await db
      .prepare(
        "INSERT INTO incident_state (source, consecutive_bad, consecutive_good, updated_at) VALUES ('probe:site-apex', 1, 0, 2000)",
      )
      .run();
    const row = await db
      .prepare("SELECT source, consecutive_bad, consecutive_good, updated_at FROM incident_state WHERE source = ?")
      .bind("probe:site-apex")
      .first<IncidentStateRow>();
    expect(row).toEqual({
      source: "probe:site-apex",
      consecutive_bad: 1,
      consecutive_good: 0,
      updated_at: 2000,
    });
  });
});
