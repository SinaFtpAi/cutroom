import type { ProjectRole } from '@cutroom/schema';

import { formatDiffValue } from '../formats/formats.js';
import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { translateProposals } from './messages.js';
import type { ProposalsMessageKey } from './messages.js';
import { REPLAYABLE_PROPOSAL_KINDS } from './types.js';
import type {
  JudgePreference,
  ProposalChangeLine,
  ProposalDecision,
  ProposalDecisionDraft,
  ProposalKind,
  ProposalState,
  ProposalView,
  ReplayMetricName,
  ReplayMetricSummaryView,
} from './types.js';

/**
 * Pure rules of the Proposals page (task P13.09, `plan/factory.md`
 * section 6): ordering, the evidence and replay conditions that make a
 * proposal decidable, owner-only decisions, the required reason, replay
 * aggregation for display and change diff lines. Every helper is pure so
 * unit tests pin the behaviour without a browser.
 */

/**
 * The state rank for listing: proposals awaiting the owner first, then
 * evaluating, changes, drafts and decided rows. Lower lists earlier.
 *
 * @param state - The proposal state.
 * @returns Its rank.
 */
function stateRank(state: ProposalState): number {
  switch (state) {
    case 'ready':
      return 0;
    case 'evaluating':
      return 1;
    case 'changes':
      return 2;
    case 'draft':
      return 3;
    case 'approved':
      return 4;
    case 'rejected':
      return 5;
  }
}

/**
 * Orders proposals: ready first, then state rank, newest first inside a
 * state, then id for a stable order. The input is not mutated.
 *
 * @param proposals - Proposals to order.
 * @returns A new ordered array.
 */
export function sortProposals(proposals: readonly ProposalView[]): ProposalView[] {
  return [...proposals].sort((left, right) => {
    const byState = stateRank(left.state) - stateRank(right.state);
    if (byState !== 0) {
      return byState;
    }
    if (left.createdAt !== right.createdAt) {
      return left.createdAt < right.createdAt ? 1 : -1;
    }
    return left.id.localeCompare(right.id);
  });
}

/**
 * The catalogue key naming one proposal kind.
 *
 * @param kind - The proposal kind.
 * @returns Its message key.
 */
export function proposalKindLabelKey(kind: ProposalKind): ProposalsMessageKey {
  switch (kind) {
    case 'preset':
      return 'proposals.kindPreset';
    case 'playbook':
      return 'proposals.kindPlaybook';
    case 'golden':
      return 'proposals.kindGolden';
    case 'skill':
      return 'proposals.kindSkill';
    case 'judge-rubric':
      return 'proposals.kindJudgeRubric';
    case 'block-request':
      return 'proposals.kindBlockRequest';
    case 'engine-issue':
      return 'proposals.kindEngineIssue';
  }
}

/**
 * The catalogue key naming one proposal state.
 *
 * @param state - The proposal state.
 * @returns Its message key.
 */
export function proposalStateLabelKey(state: ProposalState): ProposalsMessageKey {
  switch (state) {
    case 'draft':
      return 'proposals.stateDraft';
    case 'evaluating':
      return 'proposals.stateEvaluating';
    case 'ready':
      return 'proposals.stateReady';
    case 'approved':
      return 'proposals.stateApproved';
    case 'rejected':
      return 'proposals.stateRejected';
    case 'changes':
      return 'proposals.stateChanges';
  }
}

/**
 * The catalogue key naming one replay metric.
 *
 * @param metric - The metric name.
 * @returns Its message key.
 */
export function replayMetricLabelKey(metric: ReplayMetricName): ProposalsMessageKey {
  switch (metric) {
    case 'cut-frames-off':
      return 'proposals.metricCutFramesOff';
    case 'caption-edit-distance':
      return 'proposals.metricCaptionEditDistance';
    case 'take-agreement':
      return 'proposals.metricTakeAgreement';
    case 'judge-preference':
      return 'proposals.metricJudgePreference';
  }
}

/**
 * The catalogue key naming one replay verdict.
 *
 * @param verdict - The aggregate verdict.
 * @returns Its message key.
 */
export function replayVerdictLabelKey(
  verdict: ReplayMetricSummaryView['verdict'],
): ProposalsMessageKey {
  switch (verdict) {
    case 'better':
      return 'proposals.verdictBetter';
    case 'worse':
      return 'proposals.verdictWorse';
    case 'tie':
      return 'proposals.verdictTie';
  }
}

/**
 * The catalogue key naming one owner decision.
 *
 * @param decision - The decision.
 * @returns Its status message key.
 */
export function proposalDecisionTextKey(decision: ProposalDecision): ProposalsMessageKey {
  switch (decision) {
    case 'approved':
      return 'proposals.decidedApproved';
    case 'rejected':
      return 'proposals.decidedRejected';
    case 'changes':
      return 'proposals.decidedChanges';
  }
}

/**
 * Whether a proposal kind needs stored replay numbers before the owner
 * can approve it (`plan/factory.md` section 6).
 *
 * @param kind - The proposal kind.
 * @returns True for preset, playbook, skill and judge-rubric proposals.
 */
export function proposalNeedsReplay(kind: ProposalKind): boolean {
  return (REPLAYABLE_PROPOSAL_KINDS as readonly ProposalKind[]).includes(kind);
}

/**
 * The reasons a proposal cannot be decided yet, in display order: not
 * ready, no evidence, or no replay numbers for a replayable kind.
 *
 * @param proposal - The proposal to check.
 * @returns Message keys, empty when it is decidable.
 */
export function proposalDecisionBlockers(proposal: ProposalView): ProposalsMessageKey[] {
  const blockers: ProposalsMessageKey[] = [];
  if (proposal.state !== 'ready') {
    blockers.push('proposals.notReady');
  }
  if (proposal.evidenceEventIds.length === 0) {
    blockers.push('proposals.evidenceMissing');
  }
  if (proposalNeedsReplay(proposal.kind) && proposal.evals.length === 0) {
    blockers.push('proposals.replayMissing');
  }
  return blockers;
}

/**
 * Whether a proposal has everything the owner needs to decide it.
 *
 * @param proposal - The proposal to check.
 * @returns True when no blocker remains.
 */
export function proposalDecidable(proposal: ProposalView): boolean {
  return proposalDecisionBlockers(proposal).length === 0;
}

/**
 * Whether a role may decide one proposal: only an owner, and only when
 * the proposal is ready with its evidence and replay numbers.
 *
 * @param role - The signed-in user's project role.
 * @param proposal - The proposal to decide.
 * @returns True when the page shows the decision form.
 */
export function canDecideProposal(role: ProjectRole, proposal: ProposalView): boolean {
  return role === 'owner' && proposalDecidable(proposal);
}

/**
 * The first problem with a decision the owner is about to record, or
 * null when it can be sent. Reject and ask-for-changes need a reason;
 * approve does not.
 *
 * @param proposal - The proposal being decided.
 * @param draft - The typed decision.
 * @returns The message key of the problem, or null.
 */
export function validateProposalDecision(
  proposal: ProposalView,
  draft: ProposalDecisionDraft,
): ProposalsMessageKey | null {
  if (!proposalDecidable(proposal)) {
    return 'proposals.notDecidable';
  }
  if ((draft.decision === 'rejected' || draft.decision === 'changes') && draft.note.trim() === '') {
    return 'proposals.reasonRequired';
  }
  return null;
}

/**
 * Applies a decision reply to the page list: replaces the row with the
 * same id, or appends it when it was not on the page yet. The input is
 * not mutated.
 *
 * @param proposals - Proposals currently shown.
 * @param updated - The row the server returned.
 * @returns A new list.
 */
export function applyProposalDecision(
  proposals: readonly ProposalView[],
  updated: ProposalView,
): ProposalView[] {
  const index = proposals.findIndex((proposal) => proposal.id === updated.id);
  if (index === -1) {
    return [...proposals, updated];
  }
  return proposals.map((proposal, position) => (position === index ? updated : proposal));
}

/**
 * The evidence count in the language's digits and words.
 *
 * @param proposal - The proposal to describe.
 * @param language - The language to write in.
 * @returns For example `3 feedback events`.
 */
export function proposalEvidenceCountText(proposal: ProposalView, language: AppLanguage): string {
  return translateProposals(language, 'proposals.evidenceCount', {
    count: formatNumber(proposal.evidenceEventIds.length, language),
  });
}

/**
 * The number of distinct approved edits the replay test replayed, for
 * the replay heading.
 *
 * @param proposal - The proposal to read.
 * @returns The distinct edit count.
 */
export function proposalReplayEditCount(proposal: ProposalView): number {
  return new Set(proposal.evals.map((row) => row.editId)).size;
}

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
  evals: readonly ProposalView['evals'][number][],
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
function summariseJudgePreference(
  evals: readonly ProposalView['evals'][number][],
): ReplayMetricSummaryView {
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
  evals: readonly ProposalView['evals'][number][],
): ReplayMetricSummaryView[] {
  return [
    summariseNumericMetric(evals, 'cut-frames-off', 'lower-is-better'),
    summariseNumericMetric(evals, 'caption-edit-distance', 'lower-is-better'),
    summariseNumericMetric(evals, 'take-agreement', 'higher-is-better'),
    summariseJudgePreference(evals),
  ];
}

/**
 * The display lines of a proposal change: a unified diff string split by
 * line, or the structured keys sorted with their values rendered through
 * the formats page's one value formatter.
 *
 * @param change - The proposal change record.
 * @returns The lines to show.
 */
export function proposalChangeLines(change: Record<string, unknown>): ProposalChangeLine[] {
  const diff = change.diff;
  if (typeof diff === 'string') {
    return diff
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => ({ kind: 'diff', text: line }));
  }
  return Object.keys(change)
    .sort()
    .map((key) => ({ kind: 'value', key, text: formatDiffValue(change[key]) }));
}

/**
 * The format-version line of an approved proposal, or null when no
 * version is recorded.
 *
 * @param proposal - The proposal to describe.
 * @param language - The language to write in.
 * @returns The version words, or null.
 */
export function proposalFormatVersionText(
  proposal: ProposalView,
  language: AppLanguage,
): string | null {
  if (proposal.formatVersionId === null) {
    return null;
  }
  return translateProposals(language, 'proposals.formatVersion', {
    id: proposal.formatVersionId,
  });
}
