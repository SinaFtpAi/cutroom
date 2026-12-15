import type {
  JudgePreference,
  ProposalEvalView,
  ReplayMetricName,
  ReplayMetricSummaryView,
} from './types.js';

/**
 * Replay aggregation rules of the Proposals page (task P13.09,
 * `plan/factory.md` section 6): the distinct approved edits replayed and
 * the per-metric mean or judge-preference count shown on each card.
 */

/**
 * The mean of some numbers, or null when the list is empty.
 *
 * @param values - Values to average.
 * @returns The mean, or null.
 */
function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  let sum = 0;
  for (const value of values) {
    sum += value;
  }
  return sum / values.length;
}

/**
 * The better, worse or tie verdict of a candidate mean against a
 * baseline mean in one metric direction.
 *
 * @param baseline - Baseline mean, or null.
 * @param candidate - Candidate mean, or null.
 * @param direction - Which direction improves the metric.
 * @returns The verdict.
 */
function compareMetric(
  baseline: number | null,
  candidate: number | null,
  direction: ReplayMetricSummaryView['direction'],
): ReplayMetricSummaryView['verdict'] {
  if (baseline === null || candidate === null || baseline === candidate) {
    return 'tie';
  }
  const candidateIsLower = candidate < baseline;
  const lowerIsBetter = direction === 'lower-is-better';
  return candidateIsLower === lowerIsBetter ? 'better' : 'worse';
}

/**
 * One numeric metric summary across all replay rows.
 *
 * @param evals - Evaluation rows of one proposal.
 * @param metric - Metric to summarise.
 * @param direction - Which direction improves it.
 * @returns The summary.
 */
function summariseNumericMetric(
  evals: readonly ProposalEvalView[],
  metric: ReplayMetricName,
  direction: ReplayMetricSummaryView['direction'],
): ReplayMetricSummaryView {
  const rows = evals.filter((row) => row.metric === metric);
  const baseline = meanOf(
    rows.map((row) => row.baseline).filter((value): value is number => value !== null),
  );
  const candidate = meanOf(
    rows.map((row) => row.candidate).filter((value): value is number => value !== null),
  );
  return {
    metric,
    direction,
    baseline,
    candidate,
    verdict: compareMetric(baseline, candidate, direction),
  };
}

/**
 * The judge-preference summary: baseline count against candidate count,
 * ties counted for neither side.
 *
 * @param evals - Evaluation rows of one proposal.
 * @returns The summary.
 */
function summariseJudgePreference(evals: readonly ProposalEvalView[]): ReplayMetricSummaryView {
  const rows = evals.filter((row) => row.metric === 'judge-preference');
  const count = (preference: JudgePreference): number =>
    rows.filter((row) => row.judgePreference === preference).length;
  const baseline = count('baseline');
  const candidate = count('candidate');
  return {
    metric: 'judge-preference',
    direction: 'higher-is-better',
    baseline,
    candidate,
    verdict: candidate > baseline ? 'better' : candidate < baseline ? 'worse' : 'tie',
  };
}

/**
 * Summarises all replay metrics of one proposal for the card, in
 * `REPLAY_METRICS` order. Numeric metrics use the mean of their rows;
 * judge preference uses the count of baseline and candidate wins.
 *
 * @param evals - Evaluation rows stored for the proposal.
 * @returns One summary per metric.
 */
export function summariseReplayEvals(
  evals: readonly ProposalEvalView[],
): ReplayMetricSummaryView[] {
  return [
    summariseNumericMetric(evals, 'cut-frames-off', 'lower-is-better'),
    summariseNumericMetric(evals, 'caption-edit-distance', 'lower-is-better'),
    summariseNumericMetric(evals, 'take-agreement', 'higher-is-better'),
    summariseJudgePreference(evals),
  ];
}

/**
 * The number of distinct approved edits the replay test replayed, for
 * the replay heading.
 *
 * @param proposal - The proposal to read.
 * @returns The distinct edit count.
 */
export function proposalReplayEditCount(proposal: { evals: readonly ProposalEvalView[] }): number {
  return new Set(proposal.evals.map((row) => row.editId)).size;
}
