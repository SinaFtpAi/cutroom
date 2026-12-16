import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { translateProposals } from './messages.js';
import type { ProposalsMessageKey } from './messages.js';
import type {
  ProposalDecision,
  ProposalKind,
  ProposalState,
  ProposalView,
  ReplayMetricName,
  ReplayMetricSummaryView,
} from './types.js';

export {
  applyProposalDecision,
  canDecideProposal,
  proposalDecidable,
  proposalDecisionBlockers,
  proposalIsDecided,
  proposalNeedsReplay,
  validateProposalDecision,
} from './proposal-decisions.js';
export { proposalChangeLines } from './proposal-change.js';
export { proposalReplayEditCount, summariseReplayEvals } from './proposal-replay.js';

/**
 * Pure display and ordering rules of the Proposals page (task P13.09,
 * `plan/factory.md` section 6): listing order, kind, state, replay and
 * verdict labels, evidence and format-version text. Decision rules live
 * in `./proposal-decisions.ts`, replay and change helpers beside it.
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
