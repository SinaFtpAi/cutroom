import { addAgentRun, addJudgeAgreement } from './accumulators.js';
import { bucketFor } from './context.js';
import type { MetricsContext } from './context.js';
import type { MetricAgentRunRow, MetricIssueEventRow, MetricsDataset } from './types.js';
import { METRIC_OPEN_ISSUE_STATES } from './types.js';
import { weekStartOf } from './week.js';

/** Issue states counted as open in engine health. */
const OPEN_ISSUE_SET = new Set<string>(METRIC_OPEN_ISSUE_STATES);

/**
 * Counts runs and failed runs globally and per weekly bucket. A run is
 * failed when its linked job failed or any of its nodes failed.
 *
 * @param context - Shared metrics context.
 * @param dataset - Metrics rows.
 */
export function computeRunsHealth(context: MetricsContext, dataset: MetricsDataset): void {
  const failedRunIds = new Set<string>();
  for (const node of dataset.runNodes) {
    if (node.status === 'failed') {
      failedRunIds.add(node.runId);
    }
  }
  for (const run of dataset.runs) {
    const job = run.jobId === null ? undefined : context.jobsById.get(run.jobId);
    const failed = job?.state === 'failed' || failedRunIds.has(run.id);
    context.globalHealth.runs += 1;
    if (failed) {
      context.globalHealth.failedRuns += 1;
    }
    const edit = context.editsById.get(run.editId);
    if (edit === undefined) {
      continue;
    }
    const bucket = bucketFor(context, weekStartOf(run.startedAt), edit.projectId, edit.formatId);
    bucket.engineHealth.runs += 1;
    if (failed) {
      bucket.engineHealth.failedRuns += 1;
    }
  }
}

/**
 * Counts open and regressed issues globally, and per weekly bucket when
 * an issue event links the issue to an edit (latest event wins).
 *
 * @param context - Shared metrics context.
 * @param dataset - Metrics rows.
 */
export function computeIssuesHealth(context: MetricsContext, dataset: MetricsDataset): void {
  const latestLink = new Map<string, { editId: string; atMs: number; index: number }>();
  dataset.issueEvents.forEach((event: MetricIssueEventRow, index: number) => {
    if (event.editId === null) {
      return;
    }
    const atMs = Date.parse(event.at);
    const current = latestLink.get(event.issueId);
    if (
      current === undefined ||
      atMs > current.atMs ||
      (atMs === current.atMs && index > current.index)
    ) {
      latestLink.set(event.issueId, { editId: event.editId, atMs, index });
    }
  });
  for (const issue of dataset.issues) {
    if (!OPEN_ISSUE_SET.has(issue.state)) {
      continue;
    }
    context.globalHealth.openIssues += 1;
    if (issue.state === 'regressed') {
      context.globalHealth.regressions += 1;
    }
    const link = latestLink.get(issue.id);
    const edit = link === undefined ? undefined : context.editsById.get(link.editId);
    if (edit === undefined) {
      continue;
    }
    const bucket = bucketFor(context, weekStartOf(issue.lastSeen), edit.projectId, edit.formatId);
    bucket.engineHealth.openIssues += 1;
    if (issue.state === 'regressed') {
      bucket.engineHealth.regressions += 1;
    }
  }
}

/**
 * Counts decided judge scores globally and per bucket through the score's
 * station, edit, project and format.
 *
 * @param context - Shared metrics context.
 * @param dataset - Metrics rows.
 */
export function computeJudgeAgreement(context: MetricsContext, dataset: MetricsDataset): void {
  for (const score of dataset.judgeScores) {
    if (score.agreedWithApprover === null) {
      continue;
    }
    addJudgeAgreement(context.globalJudge, score.agreedWithApprover);
    const station = context.stationsById.get(score.stationId);
    const edit = station === undefined ? undefined : context.editsById.get(station.editId);
    if (edit === undefined) {
      continue;
    }
    const bucket = bucketFor(context, weekStartOf(score.createdAt), edit.projectId, edit.formatId);
    addJudgeAgreement(bucket.judgeAgreement, score.agreedWithApprover);
  }
}

/**
 * Resolves the edit one agent run belongs to: its station's edit first,
 * then its job's edit when the run names no station.
 *
 * @param context - Shared metrics context.
 * @param run - Agent run row.
 * @returns The edit id, or undefined when the row has no edit link.
 */
function agentRunEditId(context: MetricsContext, run: MetricAgentRunRow): string | undefined {
  const station = run.stationId === null ? undefined : context.stationsById.get(run.stationId);
  if (station !== undefined) {
    return station.editId;
  }
  const job = context.jobsById.get(run.jobId);
  return job?.editId ?? undefined;
}

/**
 * Aggregates agent usage globally, per edit and per weekly bucket. Runs
 * with no resolvable edit still count globally but never on an edit or bucket.
 *
 * @param context - Shared metrics context.
 * @param dataset - Metrics rows.
 */
export function computeAgentUsage(context: MetricsContext, dataset: MetricsDataset): void {
  for (const run of dataset.agentRuns) {
    addAgentRun(context.globalAgent, run);
    const editId = agentRunEditId(context, run);
    if (editId === undefined) {
      continue;
    }
    const edit = context.editsById.get(editId);
    if (edit === undefined) {
      continue;
    }
    const accumulator = context.editMetrics.get(editId);
    if (accumulator !== undefined) {
      addAgentRun(accumulator.agentUsage, run);
    }
    const bucket = bucketFor(context, weekStartOf(run.createdAt), edit.projectId, edit.formatId);
    addAgentRun(bucket.agentUsage, run);
  }
}
