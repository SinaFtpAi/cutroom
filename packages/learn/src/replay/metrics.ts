import type { ProposalEvalRow, ReplayMetricName } from './types.js';

/**
 * Replay metrics (P13.06; F-134, `plan/factory.md` section 6): compares one
 * candidate station draft and one baseline station draft with the draft the
 * approver accepted. Every metric is pure and deterministic so the stored
 * `proposal_evals` numbers can be recomputed and tested.
 */

/** One caption line in a replay draft snapshot. */
export interface ReplayCaptionLine {
  /** Stable caption line id (the script line id). */
  id: string;
  /** Caption text shown for the line. */
  text: string;
}

/** One take pick in a replay draft snapshot. */
export interface ReplayTakePick {
  /** Script line id the pick belongs to. */
  lineId: string;
  /** Chosen take id. */
  takeId: string;
}

/**
 * What a station replay produces and what an approved edit stores for
 * comparison: cut frames, caption lines and take picks. A station may
 * leave a list empty when it does not produce that artifact.
 */
export interface ReplayDraft {
  /** Cut frame numbers, end-exclusive, at the edit's frame rate. */
  cutFrames: readonly number[];
  /** Caption lines keyed by line id. */
  captions: readonly ReplayCaptionLine[];
  /** Take picks keyed by line id. */
  takePicks: readonly ReplayTakePick[];
}

/**
 * Cost in frames of a missing or extra cut. The default timeline rate is
 * 30 fps (`presets/base`), so one unmatched cut costs one second of drift;
 * a cut shifted by more than two seconds is treated as an extra plus a
 * missing cut instead of one huge substitution.
 */
export const UNMATCHED_CUT_PENALTY_FRAMES = 30;

/** Direction of one replay metric: whether lower or higher is better. */
export type ReplayMetricDirection = 'lower-is-better' | 'higher-is-better';

/** One metric's aggregate verdict for one proposal. */
export interface ReplayMetricSummary {
  /** Metric name. */
  metric: ReplayMetricName;
  /** Which direction improves the metric. */
  direction: ReplayMetricDirection;
  /** Aggregate baseline value (mean, or judge baseline count). */
  baseline: number | null;
  /** Aggregate candidate value (mean, or judge candidate count). */
  candidate: number | null;
  /** Whether the candidate improved, worsened or tied the baseline. */
  verdict: 'better' | 'worse' | 'tie';
}

/** Aggregate comparison of a proposal's candidate drafts with baseline. */
export interface ReplayComparison {
  /** One summary per replay metric, in `REPLAY_METRICS` order. */
  metrics: ReplayMetricSummary[];
  /** True when the candidate is strictly better on all four metrics. */
  candidateBetterOnEveryMetric: boolean;
  /** True when the candidate is strictly worse on all four metrics. */
  candidateWorseOnEveryMetric: boolean;
}

/**
 * Sorts cut frames ascending without mutating the caller's array.
 *
 * @param cutFrames - Cut frames to copy and sort.
 * @returns Sorted cut frames.
 */
function sortedCutFrames(cutFrames: readonly number[]): number[] {
  return [...cutFrames].sort((first, second) => first - second);
}

/**
 * Aligns two ordered cut lists with edit-distance dynamic programming:
 * matching two cuts costs their frame distance, while a missing or extra
 * cut costs {@link UNMATCHED_CUT_PENALTY_FRAMES}. This keeps an inserted
 * cut from appearing as a shift of every later cut.
 *
 * @param draftCuts - Sorted draft cut frames.
 * @param approvedCuts - Sorted approved cut frames.
 * @returns Total frames off between the two cut lists.
 */
function alignedCutCost(draftCuts: readonly number[], approvedCuts: readonly number[]): number {
  let previous = Array.from(
    { length: approvedCuts.length + 1 },
    (_, columnIndex) => columnIndex * UNMATCHED_CUT_PENALTY_FRAMES,
  );
  for (let rowIndex = 1; rowIndex <= draftCuts.length; rowIndex += 1) {
    const current: number[] = [rowIndex * UNMATCHED_CUT_PENALTY_FRAMES];
    for (let columnIndex = 1; columnIndex <= approvedCuts.length; columnIndex += 1) {
      const draftCut = draftCuts[rowIndex - 1] ?? 0;
      const approvedCut = approvedCuts[columnIndex - 1] ?? 0;
      const missingCut = (previous[columnIndex] ?? 0) + UNMATCHED_CUT_PENALTY_FRAMES;
      const extraCut = (current[columnIndex - 1] ?? 0) + UNMATCHED_CUT_PENALTY_FRAMES;
      const shiftedCut = (previous[columnIndex - 1] ?? 0) + Math.abs(draftCut - approvedCut);
      current.push(Math.min(missingCut, extraCut, shiftedCut));
    }
    previous = current;
  }
  return previous[approvedCuts.length] ?? 0;
}

/**
 * Total frames by which a draft's cuts sit off the approved edit's cuts;
 * lower is better.
 *
 * @param draft - Draft to score.
 * @param approved - Approved draft that sets the bar.
 * @returns Total frames off (0 is cut-exact).
 */
export function cutFramesOff(draft: ReplayDraft, approved: ReplayDraft): number {
  return alignedCutCost(sortedCutFrames(draft.cutFrames), sortedCutFrames(approved.cutFrames));
}

/**
 * Character edit distance between two strings, counted in Unicode code
 * points so Persian letters, digits and emoji each count as one edit.
 *
 * @param left - First text.
 * @param right - Second text.
 * @returns Levenshtein distance between the two texts.
 */
function editDistance(left: string, right: string): number {
  const leftChars = Array.from(left);
  const rightChars = Array.from(right);
  let previous = Array.from({ length: rightChars.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= leftChars.length; leftIndex += 1) {
    const current: number[] = [leftIndex];
    for (let rightIndex = 1; rightIndex <= rightChars.length; rightIndex += 1) {
      const substitutionCost = leftChars[leftIndex - 1] === rightChars[rightIndex - 1] ? 0 : 1;
      const deletion = (previous[rightIndex] ?? 0) + 1;
      const insertion = (current[rightIndex - 1] ?? 0) + 1;
      const substitution = (previous[rightIndex - 1] ?? 0) + substitutionCost;
      current.push(Math.min(deletion, insertion, substitution));
    }
    previous = current;
  }
  return previous[rightChars.length] ?? 0;
}

/**
 * Maps caption lines by id; a later duplicate id wins so a malformed draft
 * still compares deterministically.
 *
 * @param captions - Caption lines of one draft.
 * @returns Caption text by line id.
 */
function captionTextById(captions: readonly ReplayCaptionLine[]): Map<string, string> {
  const textById = new Map<string, string>();
  for (const caption of captions) {
    textById.set(caption.id, caption.text);
  }
  return textById;
}

/**
 * Sums the character edit distance of each caption line between a draft
 * and the approved edit, treating a missing or extra line as distance from
 * empty text; lower is better.
 *
 * @param draft - Draft to score.
 * @param approved - Approved draft that sets the bar.
 * @returns Total character edit distance (0 is caption-exact).
 */
export function captionEditDistance(draft: ReplayDraft, approved: ReplayDraft): number {
  const draftById = captionTextById(draft.captions);
  const approvedById = captionTextById(approved.captions);
  const lineIds = [...new Set([...draftById.keys(), ...approvedById.keys()])].sort(
    (first, second) => (first < second ? -1 : first > second ? 1 : 0),
  );
  let totalDistance = 0;
  for (const lineId of lineIds) {
    totalDistance += editDistance(draftById.get(lineId) ?? '', approvedById.get(lineId) ?? '');
  }
  return totalDistance;
}

/**
 * Maps take picks by line id; a later duplicate pick wins.
 *
 * @param takePicks - Picks of one draft.
 * @returns Chosen take id by line id.
 */
function takeIdByLine(takePicks: readonly ReplayTakePick[]): Map<string, string> {
  const takeByLine = new Map<string, string>();
  for (const pick of takePicks) {
    takeByLine.set(pick.lineId, pick.takeId);
  }
  return takeByLine;
}

/**
 * Fraction of script lines whose take pick matches the approved edit,
 * over the union of picked lines so wrong, missing and extra picks all
 * lower the score; higher is better.
 *
 * @param draft - Draft to score.
 * @param approved - Approved draft that sets the bar.
 * @returns Agreement from 0 to 1; 1 when neither draft picks any take.
 */
export function takeAgreement(draft: ReplayDraft, approved: ReplayDraft): number {
  const draftByLine = takeIdByLine(draft.takePicks);
  const approvedByLine = takeIdByLine(approved.takePicks);
  const lineIds = new Set([...draftByLine.keys(), ...approvedByLine.keys()]);
  if (lineIds.size === 0) {
    return 1;
  }
  let agreedLines = 0;
  for (const lineId of lineIds) {
    const draftTake = draftByLine.get(lineId);
    const approvedTake = approvedByLine.get(lineId);
    if (draftTake !== undefined && approvedTake !== undefined && draftTake === approvedTake) {
      agreedLines += 1;
    }
  }
  return agreedLines / lineIds.size;
}

/**
 * Means a list of numeric values, or null when the list is empty.
 *
 * @param values - Values to average.
 * @returns The arithmetic mean, or null.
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
 * Compares baseline and candidate means in a metric's improvement direction.
 *
 * @param baseline - Baseline mean, or null when no rows exist.
 * @param candidate - Candidate mean, or null when no rows exist.
 * @param direction - Which direction improves the metric.
 * @returns The candidate's verdict.
 */
function compareNumbers(
  baseline: number | null,
  candidate: number | null,
  direction: ReplayMetricDirection,
): ReplayMetricSummary['verdict'] {
  if (baseline === null || candidate === null || baseline === candidate) {
    return 'tie';
  }
  const candidateIsLower = candidate < baseline;
  const lowerIsBetter = direction === 'lower-is-better';
  return candidateIsLower === lowerIsBetter ? 'better' : 'worse';
}

/**
 * Summarises one numeric metric across the evaluation rows.
 *
 * @param evals - Evaluation rows of one proposal.
 * @param metric - Metric name to summarise.
 * @param direction - Which direction improves the metric.
 * @returns The metric summary.
 */
function summariseNumericMetric(
  evals: readonly ProposalEvalRow[],
  metric: ReplayMetricName,
  direction: ReplayMetricDirection,
): ReplayMetricSummary {
  const rows = evals.filter((row) => row.metric === metric);
  const baselineValues = rows
    .map((row) => row.baseline)
    .filter((value): value is number => value !== null);
  const candidateValues = rows
    .map((row) => row.candidate)
    .filter((value): value is number => value !== null);
  const baseline = meanOf(baselineValues);
  const candidate = meanOf(candidateValues);
  return {
    metric,
    direction,
    baseline,
    candidate,
    verdict: compareNumbers(baseline, candidate, direction),
  };
}

/**
 * Summarises the pairwise judge preference rows: baseline count versus
 * candidate count; ties count for neither side.
 *
 * @param evals - Evaluation rows of one proposal.
 * @returns The judge-preference summary.
 */
function summariseJudgePreference(evals: readonly ProposalEvalRow[]): ReplayMetricSummary {
  const rows = evals.filter((row) => row.metric === 'judge-preference');
  const baseline = rows.filter((row) => row.judgePreference === 'baseline').length;
  const candidate = rows.filter((row) => row.judgePreference === 'candidate').length;
  const verdict =
    candidate > baseline ? 'better' : candidate < baseline ? 'worse' : ('tie' as const);
  return {
    metric: 'judge-preference',
    direction: 'higher-is-better',
    baseline,
    candidate,
    verdict,
  };
}

/**
 * Summarises all replay metrics of one proposal and tells whether the
 * candidate won or lost on every metric. A good proposal should be better
 * on every metric and a harmful one worse on every metric.
 *
 * @param evals - Evaluation rows stored for one proposal.
 * @returns The aggregate comparison.
 */
export function compareReplayEvals(evals: readonly ProposalEvalRow[]): ReplayComparison {
  const metrics: ReplayMetricSummary[] = [
    summariseNumericMetric(evals, 'cut-frames-off', 'lower-is-better'),
    summariseNumericMetric(evals, 'caption-edit-distance', 'lower-is-better'),
    summariseNumericMetric(evals, 'take-agreement', 'higher-is-better'),
    summariseJudgePreference(evals),
  ];
  return {
    metrics,
    candidateBetterOnEveryMetric: metrics.every((entry) => entry.verdict === 'better'),
    candidateWorseOnEveryMetric: metrics.every((entry) => entry.verdict === 'worse'),
  };
}
