export const NODE_STALE_SEC = 35 * 60;
export const MANUAL_CRON_COOLDOWN_SEC = 60;

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  CF_ZONE_ID?: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
  CF_INGEST_ACCESS_AUD?: string;
  INGEST_BEARER_TOKEN?: string;
  HEALTHCHECKS_API_KEY?: string;
  CF_ANALYTICS_TOKEN?: string;
  LOCAL_DEV_BYPASS?: string;
  ALLOWED_EMAILS?: string;
  SERVICE_TOKEN_EXPIRIES_JSON?: string;
  DASHBOARD_NAME?: string;
  PRIMARY_NODE_ID?: string;
  PROBE_TARGETS_JSON?: string;
  DASHBOARD_LINKS_JSON?: string;
  HEARTBEAT_NODES_JSON?: string;
  AUX_CONTAINERS_LABEL?: string;
  BACKUP_LABELS_JSON?: string;
}

export interface DashboardLink {
  label: string;
  url: string;
}

export interface BackupLabels {
  primary: string;
  app: string;
  sync: string;
}

export interface ProbeTarget {
  id: string;
  label: string;
  url: string;
  parseJson?: boolean;
}

export interface ProbeResult {
  target: string;
  label: string;
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  detailJson: string | null;
  error: string | null;
  checkedAt: number;
}

export interface ContainerState {
  name: string;
  status: string;
  healthy: boolean;
}

export interface PortState {
  port: number;
  label: string;
  open: boolean;
}

export interface VpsIngestPayload {
  node_id?: string;
  hostname?: string | null;
  status: "OK" | "WARN" | "FAIL";
  disk_pct?: number | null;
  mem_avail_mb?: number | null;
  mem_total_mb?: number | null;
  swap_used_pct?: number | null;
  swap_used_mb?: number | null;
  backup_primary_age_h?: number | null;
  restic_age_h?: number | null;
  backup_app_age_h?: number | null;
  backup_sync_age_h?: number | null;
  containers?: ContainerState[];
  aux_containers_running?: number | null;
  aux_containers_total?: number | null;
  ports?: PortState[];
  summary?: string | null;
}

export interface HealthcheckItem {
  name: string;
  slug: string;
  status: string;
  lastPing: string | null;
  nextPing: string | null;
  nPings: number;
  graceSec: number;
}

export interface CfDayPoint {
  date: string;
  requests: number;
  cachedRequests: number;
  bytes: number;
  threats: number;
  pageViews: number;
}

export interface IncidentRow {
  id: number;
  source: string;
  severity: string;
  status: string;
  title: string;
  detail: string | null;
  opened_at: number;
  resolved_at: number | null;
}

export interface DashboardConfig {
  dashboardName: string;
  primaryNodeId: string;
  auxContainersLabel: string;
  backupLabels: BackupLabels;
  links: DashboardLink[];
}

export interface NodeStatus {
  nodeId: string;
  hostname: string | null;
  status: string;
  stale: boolean;
  ageMinutes: number;
  diskPct: number | null;
  memAvailMb: number | null;
  memTotalMb: number | null;
  swapUsedPct: number | null;
  swapUsedMb: number | null;
  backupPrimaryAgeH: number | null;
  backupAppAgeH: number | null;
  backupSyncAgeH: number | null;
  containers: ContainerState[];
  auxRunning: number | null;
  auxTotal: number | null;
  ports: PortState[];
  summary: string | null;
  createdAt: number;
}

export interface ProbeLatest {
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  detail: Record<string, unknown> | null;
  error: string | null;
  checkedAt: number;
}

export interface ProbeSeriesPoint {
  t: number;
  ms: number;
  ok: boolean;
}

export interface ProbeSummary {
  id: string;
  label: string;
  url: string;
  latest: ProbeLatest | null;
  uptime24h: number | null;
  uptime7d: number | null;
  avgMs24h: number | null;
  recentSeries: ProbeSeriesPoint[];
}

export interface OverviewResponse {
  generatedAt: number;
  overallStatus: string;
  userEmail?: string;
  config: DashboardConfig;
  vps: NodeStatus | null;
  nodes: NodeStatus[];
  probes: ProbeSummary[];
  healthchecks: {
    updatedAt: number | null;
    checks: HealthcheckItem[];
  };
  cfAnalytics: {
    updatedAt: number | null;
    days: CfDayPoint[];
  };
  incidents: IncidentRow[];
}

export interface VpsHistoryPoint {
  t: number;
  diskPct: number | null;
  memAvailMb: number | null;
  memTotalMb: number | null;
  swapUsedPct: number | null;
}

export interface HistoryProbePoint {
  t: number;
  target: string;
  ok: boolean;
  okRatio?: number;
  ms: number;
}

export interface HistoryResponse {
  range: "24h" | "7d";
  since: number;
  vpsSeries: VpsHistoryPoint[];
  probeSeries: HistoryProbePoint[];
}

export interface IncidentsResponse {
  incidents: IncidentRow[];
}

export interface DbTableSummary {
  name: string;
  count: number;
}

export interface DbTablesResponse {
  tables: DbTableSummary[];
  selectedTable: string | null;
  rows: Array<Record<string, unknown>>;
}
