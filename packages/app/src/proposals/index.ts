/**
 * The proposals module (task P13.09): the Proposals page, the pure
 * proposal rules and the typed proposals API client. Integration
 * re-exports these from the package entry when it wires the proposal
 * routes.
 */
export { createProposalsApiClient } from './api.js';
export type { ProposalsApi, ProposalsApiClientOptions } from './api.js';
export { ProposalsPage } from './ProposalsPage.js';
export type { ProposalsPageProps } from './ProposalsPage.js';
export {
  applyProposalDecision,
  canDecideProposal,
  proposalChangeLines,
  proposalDecidable,
  proposalDecisionBlockers,
  proposalDecisionTextKey,
  proposalEvidenceCountText,
  proposalFormatVersionText,
  proposalIsDecided,
  proposalKindLabelKey,
  proposalNeedsReplay,
  proposalReplayEditCount,
  proposalStateLabelKey,
  replayMetricLabelKey,
  replayVerdictLabelKey,
  sortProposals,
  summariseReplayEvals,
  validateProposalDecision,
} from './proposals.js';
export {
  findMissingProposalsKeys,
  proposalsCatalogues,
  proposalsEnglishMessages,
  proposalsPersianMessages,
  translateProposals,
} from './messages.js';
export type { ProposalsMessageKey } from './messages.js';
export {
  JUDGE_PREFERENCES,
  PROPOSAL_DECISIONS,
  PROPOSAL_KINDS,
  PROPOSAL_STATES,
  REPLAYABLE_PROPOSAL_KINDS,
  REPLAY_METRICS,
} from './types.js';
export type {
  JudgePreference,
  ProposalChangeLine,
  ProposalDecision,
  ProposalDecisionDraft,
  ProposalEvalView,
  ProposalKind,
  ProposalState,
  ProposalView,
  ProposalViewPatch,
  ReplayMetricName,
  ReplayMetricSummaryView,
} from './types.js';
