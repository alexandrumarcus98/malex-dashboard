import { describe, expect, it } from "vitest";
import { fmtAgeMin, fmtBytes } from "../public/js/format.js";
import { collectIssues } from "../public/js/issues.js";
import type { NodeStatus, OverviewResponse } from "../src/types.ts";

function makeVps(overrides: Partial<NodeStatus> = {}): NodeStatus {
  return {
    nodeId: "vps",
    hostname: "host-1",
    status: "OK",
    stale: false,
    ageMinutes: 2,
    diskPct: 42,
    memAvailMb: 4096,
    memTotalMb: 8192,
    swapUsedPct: 0,
    swapUsedMb: 0,
    backupPrimaryAgeH: 4,
    backupAppAgeH: 6,
    backupSyncAgeH: 2,
    containers: [{ name: "caddy", status: "Up 2d", healthy: true }],
    auxRunning: 1,
    auxTotal: 2,
    ports: [{ port: 443, label: "https", open: true }],
    summary: null,
    createdAt: 1_699_999_880,
    ...overrides,
  };
}

function makeOverview(overrides: Partial<OverviewResponse> = {}): OverviewResponse {
  return {
    generatedAt: 1_700_000_000,
    overallStatus: "OK",
    config: {
      dashboardName: "Edge Ops",
      primaryNodeId: "vps",
      auxContainersLabel: "Aux containers",
      backupLabels: {
        primary: "Off-site backup",
        app: "App snapshot",
        sync: "Remote sync",
      },
      links: [],
    },
    vps: makeVps(),
    nodes: [],
    probes: [
      {
        id: "api",
        label: "API /health",
        url: "https://example.com/health",
        latest: {
          ok: true,
          statusCode: 200,
          latencyMs: 45,
          detail: null,
          error: null,
          checkedAt: 1_699_999_900,
        },
        uptime24h: 100,
        uptime7d: 100,
        avgMs24h: 45,
        recentSeries: [],
      },
    ],
    healthchecks: {
      updatedAt: 1_699_999_900,
      checks: [],
    },
    cfAnalytics: {
      updatedAt: 1_699_999_900,
      days: [],
    },
    incidents: [],
    ...overrides,
  };
}

describe("public/js/format.js", () => {
  it("formats age minutes across sub-minute, minute, hour, and day ranges", () => {
    expect(fmtAgeMin(Number.NaN)).toBe("just now");
    expect(fmtAgeMin(0)).toBe("just now");
    expect(fmtAgeMin(0.9)).toBe("just now");
    expect(fmtAgeMin(1)).toBe("1m ago");
    expect(fmtAgeMin(42.4)).toBe("42m ago");
    expect(fmtAgeMin(90)).toBe("1.5h ago");
    expect(fmtAgeMin(120)).toBe("2h ago");
    expect(fmtAgeMin(12 * 60)).toBe("12h ago");
    expect(fmtAgeMin(48 * 60)).toBe("2d ago");
  });

  it("formats byte sizes cleanly", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(-10)).toBe("0 B");
    expect(fmtBytes(Number.NaN)).toBe("0 B");
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(fmtBytes(2.5 * 1024 ** 3)).toBe("2.5 GB");
  });
});

describe("public/js/issues.js collectIssues", () => {
  it("returns empty list when all checks are healthy", () => {
    expect(collectIssues(makeOverview())).toEqual([]);
  });

  it("reports down and slow probes, disk/memory/container/port issues, and sorts fail before warn", () => {
    const ov = makeOverview({
      overallStatus: "FAIL",
      probes: [
        {
          id: "slow",
          label: "Slow /api",
          url: "https://example.com/slow",
          latest: { ok: true, statusCode: 200, latencyMs: 450, detail: null, error: null, checkedAt: 1_700_000_000 },
          uptime24h: 100,
          uptime7d: 100,
          avgMs24h: 450,
          recentSeries: [],
        },
        {
          id: "down",
          label: "Down /api",
          url: "https://example.com/down",
          latest: {
            ok: false,
            statusCode: 502,
            latencyMs: 120,
            detail: null,
            error: "Bad Gateway",
            checkedAt: 1_700_000_000,
          },
          uptime24h: 50,
          uptime7d: 90,
          avgMs24h: 120,
          recentSeries: [],
        },
      ],
      vps: makeVps({
        diskPct: 92,
        memAvailMb: 512,
        containers: [{ name: "worker", status: "exited", healthy: false }],
        ports: [{ port: 8443, label: "tunnel", open: false }],
      }),
    });

    const issues = collectIssues(ov);
    expect(issues.map((i) => i.t)).toEqual(["fail", "fail", "fail", "fail", "warn", "warn"]);
    expect(issues.map((i) => i.text)).toEqual([
      "Down  is down (502)",
      "Host root disk at 92%",
      "Container worker: exited",
      "Tunnel port 8443 (tunnel) closed",
      "Slow  is slow: 450 ms",
      "Host memory low: 512 MiB free",
    ]);
  });

  it("handles missing vps telemetry, stale non-primary nodes, and uncovered server overallStatus", () => {
    const ov = makeOverview({
      vps: null,
      overallStatus: "WARN",
      nodes: [
        {
          nodeId: "remote-probe",
          hostname: null,
          status: "OK",
          stale: true,
          ageMinutes: 50,
          diskPct: null,
          memAvailMb: null,
          memTotalMb: null,
          swapUsedPct: null,
          swapUsedMb: null,
          backupPrimaryAgeH: null,
          backupAppAgeH: null,
          backupSyncAgeH: null,
          containers: [],
          auxRunning: null,
          auxTotal: null,
          ports: [],
          summary: null,
          createdAt: 1_699_997_000,
        },
      ],
    });

    const issues = collectIssues(ov);
    expect(issues).toEqual([
      { t: "warn", text: "remote-probe heartbeat is 50m ago", href: "#endpoints" },
      { t: "warn", text: "No host telemetry received yet", href: "#vps" },
    ]);

    const serverOnlyWarn = makeOverview({ overallStatus: "FAIL" });
    expect(collectIssues(serverOnlyWarn)).toEqual([
      { t: "fail", text: "Server reports overall FAIL", href: "#incidents" },
    ]);
  });

  it("deduplicates backup warnings against matching non-ok Healthchecks and open incidents", () => {
    const ov = makeOverview({
      vps: makeVps({
        backupPrimaryAgeH: 30,
        backupAppAgeH: 30,
      }),
      healthchecks: {
        updatedAt: 1_700_000_000,
        checks: [
          {
            name: "Off-site backup",
            slug: "off-site-backup",
            status: "down",
            lastPing: new Date(Date.now() - 36 * 3600 * 1000).toISOString(),
            nextPing: null,
            nPings: 10,
            graceSec: 3600,
          },
        ],
      },
      incidents: [
        {
          id: 1,
          source: "healthchecks:down",
          severity: "critical",
          status: "open",
          title: "Healthchecks down",
          detail: null,
          opened_at: 1_699_990_000,
          resolved_at: null,
        },
        {
          id: 2,
          source: "custom:alert",
          severity: "warn",
          status: "open",
          title: "Custom warning",
          detail: null,
          opened_at: 1_699_995_000,
          resolved_at: null,
        },
      ],
    });

    const issues = collectIssues(ov);
    expect(issues.some((i) => i.text === "Off-site backup is 30h ago")).toBe(false);
    expect(issues.some((i) => i.text.startsWith("Off-site backup is late:"))).toBe(true);
    expect(issues.some((i) => i.text.startsWith("App snapshot is "))).toBe(true);
    expect(issues.some((i) => i.text === "Healthchecks down")).toBe(false);
    expect(issues.some((i) => i.text === "Custom warning")).toBe(true);
  });
});
