/**
 * The dashboard module (task P13.09): the Dashboard page, the pure
 * metrics rules and the typed metrics API client. Integration re-exports
 * these from the package entry when it wires the metrics route.
 */
export { createDashboardApiClient } from './api.js';
export type { DashboardApi, DashboardApiClientOptions } from './api.js';
export { DashboardPage } from './DashboardPage.js';
export type { DashboardPageProps } from './DashboardPage.js';
export {
  averageApproverMinutes,
  averageRevisionRounds,
  averageUploadToFinalSeconds,
  firstPassRate,
  formatAgentAccountLine,
  formatAgentUsageValue,
  formatDurationValue,
  formatFailedRunsValue,
  formatMinutesValue,
  formatName,
  formatPercent,
  formatReelsValue,
  formatRoundsValue,
  formatStationLine,
  groupMetricBuckets,
  hasDashboardData,
  metricGroupHeading,
  projectName,
  reelsPerWeek,
  stationLabel,
} from './dashboard.js';
export {
  dashboardCatalogues,
  dashboardEnglishMessages,
  dashboardPersianMessages,
  findMissingDashboardKeys,
  translateDashboard,
} from './messages.js';
export type { DashboardMessageKey } from './messages.js';
export type {
  AgentUsageByAccountMetric,
  AgentUsageMetric,
  DashboardReport,
  EditMetric,
  EngineHealthMetric,
  JudgeAgreementMetric,
  MetricBucket,
  MetricGroup,
  StationApprovalMetric,
} from './types.js';
