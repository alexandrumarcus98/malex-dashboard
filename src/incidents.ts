export type IncidentSourceKind = "probe" | "watchdog" | "heartbeat";

export interface IncidentSyncItem {
  source: string;
  kind?: IncidentSourceKind;
  isHealthy: boolean;
  severity: "warn" | "critical";
  title: string;
  detail: string | null;
}

export interface IncidentDebouncePolicy {
  openAfter: number;
  closeAfter: number;
  immediateOnCritical: boolean;
}

const DEFAULT_DEBOUNCE_POLICY: IncidentDebouncePolicy = {
  openAfter: 1,
  closeAfter: 1,
  immediateOnCritical: false,
};

const POLICY_BY_KIND: Record<IncidentSourceKind, IncidentDebouncePolicy> = {
  probe: { openAfter: 2, closeAfter: 2, immediateOnCritical: false },
  watchdog: { openAfter: 2, closeAfter: 3, immediateOnCritical: true },
  heartbeat: { openAfter: 1, closeAfter: 1, immediateOnCritical: false },
};

const SOURCE_DEBOUNCE_RULES: Array<{
  match: (source: string) => boolean;
  policy: IncidentDebouncePolicy;
}> = [
  {
    match: (source) => source.startsWith("probe:"),
    policy: POLICY_BY_KIND.probe,
  },
  {
    match: (source) => source.startsWith("watchdog:"),
    policy: POLICY_BY_KIND.watchdog,
  },
  {
    match: (source) => source.endsWith(":heartbeat"),
    policy: POLICY_BY_KIND.heartbeat,
  },
];

/** Return the debounce thresholds for a given incident source and optional explicit kind. */
export function getIncidentDebouncePolicy(
  source: string,
  kind?: IncidentSourceKind,
): IncidentDebouncePolicy {
  if (kind !== undefined) {
    return POLICY_BY_KIND[kind];
  }
  for (const rule of SOURCE_DEBOUNCE_RULES) {
    if (rule.match(source)) {
      return rule.policy;
    }
  }
  return DEFAULT_DEBOUNCE_POLICY;
}

interface OpenIncidentRow {
  id: number;
  source: string;
  severity: string;
  title: string;
  detail: string | null;
}

interface IncidentStateCounts {
  consecutive_bad: number;
  consecutive_good: number;
}

/**
 * Batch-synchronize open/resolved incident states with per-source debouncing.
 * Atomically increments/resets incident_state counters in a single db.batch(...)
 * with RETURNING, then executes all resulting incident writes in one db.batch(...).
 */
export async function syncIncidentStates(
  db: D1Database,
  items: IncidentSyncItem[],
  nowSec: number,
): Promise<void> {
  if (items.length === 0) {
    return;
  }

  const healthyUpsertStmt = db.prepare(
    `INSERT INTO incident_state (source, consecutive_bad, consecutive_good, updated_at)
     VALUES (?, 0, 1, ?)
     ON CONFLICT(source) DO UPDATE SET
       consecutive_bad = 0,
       consecutive_good = incident_state.consecutive_good + 1,
       updated_at = excluded.updated_at
     RETURNING consecutive_bad, consecutive_good`,
  );
  const unhealthyUpsertStmt = db.prepare(
    `INSERT INTO incident_state (source, consecutive_bad, consecutive_good, updated_at)
     VALUES (?, 1, 0, ?)
     ON CONFLICT(source) DO UPDATE SET
       consecutive_bad = incident_state.consecutive_bad + 1,
       consecutive_good = 0,
       updated_at = excluded.updated_at
     RETURNING consecutive_bad, consecutive_good`,
  );

  const stateUpserts = items.map((item) =>
    (item.isHealthy ? healthyUpsertStmt : unhealthyUpsertStmt).bind(item.source, nowSec),
  );

  const [openRes, stateResults] = await Promise.all([
    db
      .prepare(
        "SELECT id, source, severity, title, detail FROM incidents WHERE status = 'open' ORDER BY opened_at DESC, id DESC",
      )
      .all<OpenIncidentRow>(),
    db.batch<IncidentStateCounts>(stateUpserts),
  ]);

  const openBySource = new Map<string, OpenIncidentRow>();
  for (const row of openRes.results ?? []) {
    if (!openBySource.has(row.source)) {
      openBySource.set(row.source, { ...row });
    }
  }

  const writes: D1PreparedStatement[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const counts = stateResults[i]?.results?.[0];
    const nextBad = counts?.consecutive_bad ?? (item.isHealthy ? 0 : 1);
    const nextGood = counts?.consecutive_good ?? (item.isHealthy ? 1 : 0);
    const policy = getIncidentDebouncePolicy(item.source, item.kind);
    const existing = openBySource.get(item.source) ?? null;

    if (item.isHealthy) {
      if (existing && nextGood >= policy.closeAfter) {
        writes.push(
          db
            .prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE source = ? AND status = 'open'")
            .bind(nowSec, item.source),
        );
        openBySource.delete(item.source);
      }
    } else {
      const effectiveOpenAfter =
        policy.immediateOnCritical && item.severity === "critical" ? 1 : policy.openAfter;
      const nextDetail = item.detail ?? null;

      if (existing) {
        if (
          existing.id > 0 &&
          (existing.severity !== item.severity ||
            existing.title !== item.title ||
            (existing.detail ?? null) !== nextDetail)
        ) {
          writes.push(
            db
              .prepare("UPDATE incidents SET severity = ?, title = ?, detail = ? WHERE id = ?")
              .bind(item.severity, item.title, nextDetail, existing.id),
          );
          existing.severity = item.severity;
          existing.title = item.title;
          existing.detail = nextDetail;
        }
      } else if (nextBad >= effectiveOpenAfter) {
        writes.push(
          db
            .prepare(
              "INSERT INTO incidents (source, severity, status, title, detail, opened_at) VALUES (?, ?, 'open', ?, ?, ?) ON CONFLICT(source) WHERE status = 'open' DO NOTHING",
            )
            .bind(item.source, item.severity, item.title, nextDetail, nowSec),
        );
        openBySource.set(item.source, {
          id: -1,
          source: item.source,
          severity: item.severity,
          title: item.title,
          detail: nextDetail,
        });
      }
    }
  }

  if (writes.length > 0) {
    await db.batch(writes);
  }
}

/**
 * Synchronize open/resolved incident state for a single named source.
 * Thin wrapper over syncIncidentStates for single-item callers.
 */
export async function syncIncidentState(
  db: D1Database,
  params: IncidentSyncItem & { nowSec: number },
): Promise<void> {
  await syncIncidentStates(
    db,
    [
      {
        source: params.source,
        kind: params.kind,
        isHealthy: params.isHealthy,
        severity: params.severity,
        title: params.title,
        detail: params.detail,
      },
    ],
    params.nowSec,
  );
}
