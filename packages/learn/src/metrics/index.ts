/**
 * Factory metrics (P13.07, F-135; `plan/factory.md` section 10): the
 * approver active minutes, first-pass approval and rounds, throughput
 * and upload-to-final time, engine health, judge agreement and agent
 * usage per edit, grouped per station, project, format and ISO week.
 */
export { mergeActiveIntervals } from './active-time.js';
export type { ActiveInterval } from './active-time.js';
export { computeMetrics } from './compute.js';
export type { ComputeMetricsOptions } from './compute.js';
export { emptyMetricsDataset, InMemoryMetricsSource } from './source.js';
export type { MetricsSource } from './source.js';
export { MetricsService } from './service.js';
export type { MetricsServiceOptions } from './service.js';
export { nextWeekStart, weekStartMs, weekStartOf } from './week.js';
export {
  METRIC_IDLE_GAP_MS,
  METRIC_OPEN_ISSUE_STATES,
  METRIC_REVISION_EVENTS,
  METRIC_STATIONS,
} from './types.js';
export type {
  MetricAgentRunRow,
  MetricEditRow,
  MetricHoldRow,
  MetricIssueEventRow,
  MetricIssueRow,
  MetricIssueState,
  MetricJobRow,
  MetricJobState,
  MetricJudgeScoreRow,
  MetricRevisionEvent,
  MetricRunNodeRow,
  MetricRunRow,
  MetricsDataset,
  MetricStationEventRow,
  MetricStationName,
  MetricStationRow,
  MetricStationState,
  MetricUploadRow,
  MetricUploadState,
} from './types.js';
export type {
  AgentUsageByAccountMetrics,
  AgentUsageMetrics,
  EditMetrics,
  EngineHealthMetrics,
  JudgeAgreementMetrics,
  MetricsReport,
  MetricWeekBucket,
  StationApprovalMetrics,
} from './report-types.js';
