/**
 * Replay tests (P13.06; F-134, `plan/factory.md` section 6): re-runs the
 * affected station on the last N approved edits of a format with and
 * without a preset, playbook, skill or judge-rubric proposal, compares
 * both drafts with the approved version, stores `proposal_evals`, marks
 * the proposal `ready` and refuses approval when no evaluations exist.
 */
export { checkProposalApprovable } from './approval.js';
export type { ProposalApprovalCheck } from './approval.js';
export { buildReplayJob } from './job.js';
export type { ReplayJob, ReplayJobBuildResult } from './job.js';
export {
  UNMATCHED_CUT_PENALTY_FRAMES,
  captionEditDistance,
  compareReplayEvals,
  cutFramesOff,
  takeAgreement,
} from './metrics.js';
export type {
  ReplayCaptionLine,
  ReplayComparison,
  ReplayDraft,
  ReplayMetricDirection,
  ReplayMetricSummary,
  ReplayTakePick,
} from './metrics.js';
export type {
  ReplayApprovedEdit,
  ReplayJudge,
  ReplayJudgeInput,
  ReplaySourcePort,
  ReplayStationInputs,
  ReplayStationRequest,
  ReplayStationRunner,
  ReplayStorePort,
  ReplayVariant,
} from './ports.js';
export { runReplayTest } from './runner.js';
export type { ReplayTestOutcome, RunReplayTestInput } from './runner.js';
export { InMemoryReplayStore } from './store.js';
export {
  DEFAULT_REPLAY_EDIT_COUNT,
  JUDGE_PREFERENCES,
  PROPOSAL_EVALS_REQUIRED_CODE,
  PROPOSAL_KINDS,
  PROPOSAL_STATES,
  REPLAY_METRICS,
  REPLAY_RUN_FAILED_CODE,
  REPLAY_SPEC_INVALID_CODE,
  REPLAY_STATIONS,
  REPLAYABLE_PROPOSAL_KINDS,
} from './types.js';
export type {
  JudgePreference,
  ProposalEvalRow,
  ProposalKind,
  ProposalState,
  ReplayIssue,
  ReplayMetricName,
  ReplayProposalRow,
  ReplayableProposalKind,
  ReplayStation,
} from './types.js';
