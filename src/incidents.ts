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
    match: (source) => source.endsWith(":heartbeat"),
    policy: POLICY_BY_KIND.heartbeat,
  },
  {
    match: (source) => source.startsWith("probe:"),
    policy: POLICY_BY_KIND.probe,
  },
  {
    match: (source) => source.startsWith("watchdog:"),
    policy: POLICY_BY_KIND.watchdog,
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

/**
 * Batch-synchronize open/resolved incident states with per-source debouncing.
 * Executes all incident_state upserts and guarded incident writes in a single
 * atomic db.batch(...) call with no prior snapshot reads.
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
       updated_at = excluded.updated_at`,
  );
  const resolveStmt = db.prepare(
    `UPDATE incidents
     SET status = 'resolved', resolved_at = ?
     WHERE source = ? AND status = 'open'
       AND (SELECT consecutive_good FROM incident_state WHERE source = ?) >= ?`,
  );

  const unhealthyUpsertStmt = db.prepare(
    `INSERT INTO incident_state (source, consecutive_bad, consecutive_good, updated_at)
     VALUES (?, 1, 0, ?)
     ON CONFLICT(source) DO UPDATE SET
       consecutive_bad = incident_state.consecutive_bad + 1,
       consecutive_good = 0,
       updated_at = excluded.updated_at`,
  );
  const updateOpenStmt = db.prepare(
    `UPDATE incidents
     SET severity = ?, title = ?, detail = ?
     WHERE source = ? AND status = 'open'
       AND (severity != ? OR title != ? OR detail IS NOT ?)`,
  );
  const insertOpenStmt = db.prepare(
    `INSERT INTO incidents (source, severity, status, title, detail, opened_at)
     SELECT ?, ?, 'open', ?, ?, ?
     WHERE (? = 1 OR (SELECT consecutive_bad FROM incident_state WHERE source = ?) >= ?)
     ON CONFLICT(source) WHERE status = 'open' DO NOTHING`,
  );

  const stmts: D1PreparedStatement[] = [];
  const deduped = new Map<string, IncidentSyncItem>();
  for (const item of items) {
    const prev = deduped.get(item.source);
    if (!prev || (!item.isHealthy && (prev.isHealthy || (item.severity === "critical" && prev.severity !== "critical")))) {
      deduped.set(item.source, item);
    }
  }

  for (const item of deduped.values()) {
    const policy = getIncidentDebouncePolicy(item.source, item.kind);

    if (item.isHealthy) {
      stmts.push(healthyUpsertStmt.bind(item.source, nowSec));
      stmts.push(resolveStmt.bind(nowSec, item.source, item.source, policy.closeAfter));
    } else {
      const nextDetail = item.detail ?? null;
      const immediate = policy.immediateOnCritical && item.severity === "critical" ? 1 : 0;

      stmts.push(unhealthyUpsertStmt.bind(item.source, nowSec));
      stmts.push(
        updateOpenStmt.bind(
          item.severity,
          item.title,
          nextDetail,
          item.source,
          item.severity,
          item.title,
          nextDetail,
        ),
      );
      stmts.push(
        insertOpenStmt.bind(
          item.source,
          item.severity,
          item.title,
          nextDetail,
          nowSec,
          immediate,
          item.source,
          policy.openAfter,
        ),
      );
    }
  }

  await db.batch(stmts);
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
