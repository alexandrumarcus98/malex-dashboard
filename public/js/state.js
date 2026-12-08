// @ts-check

/** @typedef {import("./api-types.d.ts").DashboardConfig} DashboardConfig */
/** @typedef {import("./api-types.d.ts").DashboardState} DashboardState */
/** @typedef {import("./api-types.d.ts").OverviewResponse} OverviewResponse */

/** @type {DashboardConfig} */
export const DEFAULT_CONFIG = {
  dashboardName: "Edge Ops",
  primaryNodeId: "vps",
  auxContainersLabel: "Aux containers",
  backupLabels: {
    primary: "Off-site backup",
    app: "App snapshot",
    sync: "Remote sync",
  },
  links: [
    { label: "Healthchecks", url: "https://healthchecks.io/projects/" },
    { label: "Cloudflare", url: "https://dash.cloudflare.com" },
  ],
};

/**
 * @param {Partial<OverviewResponse> | null | undefined} ov
 * @returns {DashboardConfig}
 */
export function getConfig(ov) {
  const c = /** @type {Partial<DashboardConfig>} */ (ov?.config || {});
  return {
    dashboardName:
      typeof c.dashboardName === "string" && c.dashboardName.trim()
        ? c.dashboardName.trim()
        : DEFAULT_CONFIG.dashboardName,
    primaryNodeId:
      typeof c.primaryNodeId === "string" && c.primaryNodeId.trim()
        ? c.primaryNodeId.trim()
        : DEFAULT_CONFIG.primaryNodeId,
    auxContainersLabel:
      typeof c.auxContainersLabel === "string" && c.auxContainersLabel.trim()
        ? c.auxContainersLabel.trim()
        : DEFAULT_CONFIG.auxContainersLabel,
    backupLabels: {
      primary: c.backupLabels?.primary || DEFAULT_CONFIG.backupLabels.primary,
      app: c.backupLabels?.app || DEFAULT_CONFIG.backupLabels.app,
      sync: c.backupLabels?.sync || DEFAULT_CONFIG.backupLabels.sync,
    },
    links: Array.isArray(c.links) ? c.links : DEFAULT_CONFIG.links,
  };
}

export const ROUTES = new Set(["/", "/infra", "/backups", "/db", "/incidents"]);

/**
 * @param {string} pathname
 * @returns {string}
 */
export function normalizeRoute(pathname) {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return ROUTES.has(clean) ? clean : "/";
}

const initialPathname = /** @type {{ location?: { pathname?: string } }} */ (globalThis).location?.pathname ?? "/";

/** @type {DashboardState} */
export const state = {
  route: normalizeRoute(initialPathname),
  range: "24h",
  overview: null,
  history: null,
  updatedAt: null,
  dbInfo: null,
  dbTable: "probe_samples",
  dbLoading: false,
  dbError: null,
  incidentsList: null,
  incidentsFilter: "all",
  incidentsLoading: false,
  incidentsError: null,
};
