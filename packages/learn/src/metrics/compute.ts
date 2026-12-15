import { computeActiveTime } from './active-time-pass.js';
import {
  compareText,
  freezeAgentUsage,
  freezeEngineHealth,
  freezeJudgeAgreement,
  freezeStationApprovals,
  roundMetric,
} from './accumulators.js';
import type { MutableBucket, MutableEditMetrics } from './accumulators.js';
import { buildContext } from './context.js';
import {
  computeAgentUsage,
  computeIssuesHealth,
  computeJudgeAgreement,
  computeRunsHealth,
} from './health-passes.js';
import type { EditMetrics, MetricsReport, MetricWeekBucket } from './report-types.js';
import type { MetricsDataset } from './types.js';
import { computeCompletions, computeStationApprovals } from './workflow-passes.js';

/** Options for {@link computeMetrics}. */
export interface ComputeMetricsOptions {
  /** Clock used for `generatedAt`; defaults to now. */
  now?: Date;
}

/**
 * Freezes one edit accumulator into report shape.
 *
 * @param edit - Mutable edit accumulator.
 * @returns Immutable edit metrics.
 */
function freezeEditMetrics(edit: MutableEditMetrics): EditMetrics {
  const approverActiveSeconds = roundMetric(edit.activeMs / 1000, 3);
  return {
    editId: edit.editId,
    projectId: edit.projectId,
    formatId: edit.formatId,
    createdAt: edit.createdAt,
    approverActiveSeconds,
    approverActiveMinutes: roundMetric(approverActiveSeconds / 60, 2),
    uploadToFinalSeconds:
      edit.uploadToFinalSeconds === null ? null : roundMetric(edit.uploadToFinalSeconds, 2),
    finalApprovedAt: edit.finalApprovedAt,
    agentUsage: freezeAgentUsage(edit.agentUsage),
  };
}

/**
 * Freezes one weekly bucket accumulator into report shape.
 *
 * @param bucket - Mutable bucket accumulator.
 * @returns Immutable weekly bucket metrics.
 */
function freezeBucket(bucket: MutableBucket): MetricWeekBucket {
  const approverActiveSeconds = roundMetric(bucket.activeMs / 1000, 3);
  return {
    weekStart: bucket.weekStart,
    projectId: bucket.projectId,
    formatId: bucket.formatId,
    approverActiveSeconds,
    approverActiveMinutes: roundMetric(approverActiveSeconds / 60, 2),
    stations: freezeStationApprovals(bucket.stations),
    editsCompleted: bucket.editsCompleted,
    averageUploadToFinalSeconds:
      bucket.editsCompleted === 0
        ? null
        : roundMetric(bucket.uploadToFinalSecondsTotal / bucket.editsCompleted, 2),
    engineHealth: freezeEngineHealth(bucket.engineHealth),
    judgeAgreement: freezeJudgeAgreement(bucket.judgeAgreement),
    agentUsage: freezeAgentUsage(bucket.agentUsage),
  };
}

/**
 * Computes every F-135 metric from one dataset: approver active minutes
 * per edit, first-pass approval and rounds per station and format,
 * throughput and upload-to-final time, engine health, judge agreement
 * and agent usage per edit and account, with weekly project and format
 * buckets and instance-wide roll-ups.
 *
 * @param dataset - Section 11 rows to aggregate.
 * @param options - Clock options for `generatedAt`.
 * @returns The deterministic metrics report.
 */
export function computeMetrics(
  dataset: MetricsDataset,
  options: ComputeMetricsOptions = {},
): MetricsReport {
  const context = buildContext(dataset);
  computeActiveTime(context, dataset);
  computeStationApprovals(context);
  computeCompletions(context, dataset);
  computeRunsHealth(context, dataset);
  computeIssuesHealth(context, dataset);
  computeJudgeAgreement(context, dataset);
  computeAgentUsage(context, dataset);
  const edits = [...context.editMetrics.values()]
    .toSorted((left, right) => compareText(left.editId, right.editId))
    .map(freezeEditMetrics);
  const buckets = [...context.buckets.values()]
    .toSorted(
      (left, right) =>
        compareText(left.weekStart, right.weekStart) ||
        compareText(left.projectId, right.projectId) ||
        compareText(left.formatId, right.formatId),
    )
    .map(freezeBucket);
  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    edits,
    buckets,
    engineHealth: freezeEngineHealth(context.globalHealth),
    judgeAgreement: freezeJudgeAgreement(context.globalJudge),
    agentUsage: freezeAgentUsage(context.globalAgent),
  };
}
