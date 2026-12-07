export interface IncidentSyncItem {
  source: string;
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

const SOURCE_DEBOUNCE_RULES: Array<{
  match: (source: string) => boolean;
  policy: IncidentDebouncePolicy;
}> = [
  {
    match: (source) => source.startsWith("probe:"),
    policy: { openAfter: 2, closeAfter: 2, immediateOnCritical: false },
  },
  {
    match: (source) => source.startsWith("watchdog:"),
    policy: { openAfter: 2, closeAfter: 3, immediateOnCritical: true },
  },
  {
    match: (source) => source.endsWith(":heartbeat"),
    policy: { openAfter: 1, closeAfter: 1, immediateOnCritical: false },
  },
];

/** Return the debounce thresholds for a given incident source. */
export function getIncidentDebouncePolicy(source: string): IncidentDebouncePolicy {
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

interface IncidentStateRow {
  source: string;
  consecutive_bad: number;
  consecutive_good: number;
  updated_at: number;
}

/**
 * Batch-synchronize open/resolved incident states with per-source debouncing.
 * Reads all open incidents and incident_state rows once, computes transitions in memory,
 * and executes all writes in a single db.batch(...) call.
 */
export async function syncIncidentStates(
  db: D1Database,
  items: IncidentSyncItem[],
  nowSec: number,
): Promise<void> {
  if (items.length === 0) {
    return;
  }

  const [openRes, stateRes] = await Promise.all([
    db
      .prepare(
        "SELECT id, source, severity, title, detail FROM incidents WHERE status = 'open' ORDER BY opened_at DESC, id DESC",
      )
      .all<OpenIncidentRow>(),
    db
      .prepare("SELECT source, consecutive_bad, consecutive_good, updated_at FROM incident_state")
      .all<IncidentStateRow>(),
  ]);

  const openBySource = new Map<string, OpenIncidentRow>();
  for (const row of openRes.results ?? []) {
    if (!openBySource.has(row.source)) {
      openBySource.set(row.source, { ...row });
    }
  }

  const stateBySource = new Map<string, { consecutive_bad: number; consecutive_good: number }>();
  for (const row of stateRes.results ?? []) {
    stateBySource.set(row.source, {
      consecutive_bad: row.consecutive_bad,
      consecutive_good: row.consecutive_good,
    });
  }

  const writes: D1PreparedStatement[] = [];
  const dirtySources = new Set<string>();

  for (const item of items) {
    const policy = getIncidentDebouncePolicy(item.source);
    const prev = stateBySource.get(item.source) ?? { consecutive_bad: 0, consecutive_good: 0 };
    const existing = openBySource.get(item.source) ?? null;

    let nextBad: number;
    let nextGood: number;

    if (item.isHealthy) {
      nextBad = 0;
      nextGood = Math.min(policy.closeAfter, prev.consecutive_good + 1);
      if (existing && nextGood >= policy.closeAfter) {
        writes.push(
          db
            .prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE source = ? AND status = 'open'")
            .bind(nowSec, item.source),
        );
        openBySource.delete(item.source);
      }
    } else {
      nextBad = Math.min(policy.openAfter, prev.consecutive_bad + 1);
      nextGood = 0;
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

    if (nextBad !== prev.consecutive_bad || nextGood !== prev.consecutive_good) {
      stateBySource.set(item.source, { consecutive_bad: nextBad, consecutive_good: nextGood });
      dirtySources.add(item.source);
    }
  }

  const upsertStateStmt = db.prepare(
    `INSERT INTO incident_state (source, consecutive_bad, consecutive_good, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET
       consecutive_bad = excluded.consecutive_bad,
       consecutive_good = excluded.consecutive_good,
       updated_at = excluded.updated_at`,
  );

  for (const source of dirtySources) {
    const st = stateBySource.get(source)!;
    writes.push(upsertStateStmt.bind(source, st.consecutive_bad, st.consecutive_good, nowSec));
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
        isHealthy: params.isHealthy,
        severity: params.severity,
        title: params.title,
        detail: params.detail,
      },
    ],
    params.nowSec,
  );
}
