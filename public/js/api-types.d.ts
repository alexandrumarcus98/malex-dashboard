export type {
  BackupLabels,
  CfDayPoint,
  ContainerState,
  DashboardConfig,
  DashboardLink,
  DbTablesResponse,
  DbTableSummary,
  HealthcheckItem,
  HistoryProbePoint,
  HistoryResponse,
  IncidentRow,
  IncidentsResponse,
  NodeStatus,
  OverviewResponse,
  PortState,
  ProbeLatest,
  ProbeSeriesPoint,
  ProbeSummary,
  VpsHistoryPoint,
} from "../../src/types";

export type Tone = "ok" | "warn" | "fail" | "muted";

export interface IssueItem {
  t: Tone;
  text: string;
  href: string;
}

export interface DashboardState {
  route: string;
  range: "24h" | "7d";
  overview: import("../../src/types").OverviewResponse | null;
  history: import("../../src/types").HistoryResponse | null;
  updatedAt: number | null;
  dbInfo: import("../../src/types").DbTablesResponse | null;
  dbTable: string;
  dbLoading: boolean;
  dbError: string | null;
  incidentsList: import("../../src/types").IncidentsResponse | null;
  incidentsFilter: "all" | "open" | "resolved";
  incidentsLoading: boolean;
  incidentsError: string | null;
}
