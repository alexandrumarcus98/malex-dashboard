// @ts-check

/** @typedef {import("./api-types.d.ts").DbTablesResponse} DbTablesResponse */
/** @typedef {import("./api-types.d.ts").HistoryResponse} HistoryResponse */
/** @typedef {import("./api-types.d.ts").IncidentsResponse} IncidentsResponse */
/** @typedef {import("./api-types.d.ts").OverviewResponse} OverviewResponse */

/**
 * @param {Response} res
 * @param {string} label
 * @returns {Promise<string>}
 */
export async function readErrorMessage(res, label) {
  let detail = "";
  try {
    const body = /** @type {{ error?: unknown } | null} */ (await res.json());
    if (body && typeof body.error === "string") {
      detail = body.error;
    }
  } catch {
    // Ignore non-JSON error responses.
  }
  if (res.status === 401 || res.status === 403) {
    return `${label}: Access session expired or unauthorized (${res.status}). Reload to re-authenticate.`;
  }
  return detail ? `${label}: ${detail}` : `${label}: HTTP ${res.status}`;
}

/**
 * @param {"24h" | "7d"} range
 * @param {AbortSignal} [signal]
 * @returns {Promise<HistoryResponse>}
 */
export async function fetchHistory(range, signal) {
  const histRes = await fetch(`/api/history?range=${encodeURIComponent(range)}&includeProbes=0`, { signal });
  if (!histRes.ok) {
    throw new Error(await readErrorMessage(histRes, "History"));
  }
  return /** @type {Promise<HistoryResponse>} */ (histRes.json());
}

/**
 * @param {string} tableName
 * @param {AbortSignal} [signal]
 * @returns {Promise<DbTablesResponse>}
 */
export async function fetchDbTables(tableName, signal) {
  const res = await fetch(`/api/db/tables?table=${encodeURIComponent(tableName)}&limit=40`, { signal });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "DB"));
  }
  return /** @type {Promise<DbTablesResponse>} */ (res.json());
}

/**
 * @param {"all" | "open" | "resolved"} filter
 * @param {AbortSignal} [signal]
 * @returns {Promise<IncidentsResponse>}
 */
export async function fetchIncidents(filter, signal) {
  const res = await fetch(`/api/incidents?status=${encodeURIComponent(filter)}&limit=100`, { signal });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Incidents"));
  }
  return /** @type {Promise<IncidentsResponse>} */ (res.json());
}

/**
 * @returns {Promise<OverviewResponse>}
 */
export async function postManualProbe() {
  const res = await fetch("/api/cron/run", { method: "POST" });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Run probe"));
  }
  return /** @type {Promise<OverviewResponse>} */ (res.json());
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAbortError(err) {
  return err instanceof Error && err.name === "AbortError";
}

/** @type {AbortController | null} */
let dashboardController = null;
/** @type {AbortController | null} */
let historyController = null;
/** @type {AbortController | null} */
let dbController = null;
/** @type {AbortController | null} */
let incidentsController = null;

/**
 * @param {boolean} needHistory
 * @param {"24h" | "7d"} requestedRange
 * @returns {{
 *   controller: AbortController,
 *   histController: AbortController | null,
 *   ovPromise: Promise<Response>,
 *   histPromise: Promise<Response | null>,
 * }}
 */
export function startDashboardFetch(needHistory, requestedRange) {
  dashboardController?.abort();
  const controller = new AbortController();
  dashboardController = controller;
  const ovPromise = fetch("/api/overview", { signal: controller.signal });
  /** @type {AbortController | null} */
  let histController = null;
  /** @type {Promise<Response | null>} */
  let histPromise = Promise.resolve(null);
  if (needHistory) {
    historyController?.abort();
    histController = new AbortController();
    historyController = histController;
    controller.signal.addEventListener("abort", () => histController?.abort(), { once: true });
    histPromise = fetch(`/api/history?range=${encodeURIComponent(requestedRange)}&includeProbes=0`, {
      signal: histController.signal,
    }).catch((err) => {
      if (isAbortError(err) && !controller.signal.aborted) return null;
      throw err;
    });
  }
  return { controller, histController, ovPromise, histPromise };
}

/**
 * @returns {AbortController}
 */
export function nextHistoryController() {
  historyController?.abort();
  const controller = new AbortController();
  historyController = controller;
  return controller;
}

/**
 * @returns {AbortController}
 */
export function nextDbController() {
  dbController?.abort();
  const controller = new AbortController();
  dbController = controller;
  return controller;
}

/**
 * @returns {AbortController}
 */
export function nextIncidentsController() {
  incidentsController?.abort();
  const controller = new AbortController();
  incidentsController = controller;
  return controller;
}
