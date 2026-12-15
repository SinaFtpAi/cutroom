/**
 * Learning pass and proposals (P13.05, F-133; `plan/factory.md` section
 * 6, `plan/architecture.md` section 11 `proposals`): learning config and
 * schedule, the deterministic feedback bundle, the learning agent
 * output contract, rejected-idea matching, the proposal store and the
 * learning pass that writes proposals or hands engine issues to the
 * issue loop.
 */
export {
  buildLearningBundle,
  selectOpenFeedbackEvents,
  selectRejectedProposals,
} from './bundle.js';
export {
  DEFAULT_LEARNING_CONFIG,
  LEARNING_SCHEDULE_DAYS,
  nextScheduledLearningRun,
  parseLearningConfig,
  parseLearningSchedule,
  previousScheduledLearningRun,
} from './config.js';
export { LearningError, learningFinding } from './errors.js';
export type {
  LearningFinding,
  LearningFindingLocation,
  LearningFindingOverrides,
} from './errors.js';
export { filterProposedChanges, proposalsMatch } from './matching.js';
export { parseLearningOutputText, validateLearningOutput } from './output.js';
export { runLearningPass } from './run-learning.js';
export { buildLearningPassJob, checkLearningPassDue } from './schedule.js';
export { InMemoryProposalStore } from './store.js';
export {
  LEARNING_FEEDBACK_KINDS,
  LEARNING_FEEDBACK_OUTCOMES,
  LEARNING_PROPOSAL_TITLE_MAX,
  PROPOSAL_KINDS,
  PROPOSAL_STATES,
} from './types.js';
export {
  LEARNING_ISSUE_REPORT_KINDS,
  LEARNING_NOTE_TOPICS,
  LEARNING_STATIONS,
} from './vocabularies.js';
export type { LearningConfig, LearningSchedule, LearningScheduleDay } from './config.js';
export type { MatchableProposal } from './matching.js';
export type {
  LearningPassCheck,
  LearningPassDueInput,
  LearningPassJob,
  LearningPassTrigger,
} from './schedule.js';
export type {
  LearningAgentOutput,
  LearningAgentRunner,
  LearningBundle,
  LearningBundleInput,
  LearningFeedbackEvent,
  LearningFeedbackKind,
  LearningFeedbackOutcome,
  LearningIssueEventInput,
  LearningIssueEventRecorder,
  LearningOutputIssue,
  LearningOutputValidation,
  LearningProposalCandidate,
  LearningRejectedProposal,
  LearningRunResult,
  LearningSkipReason,
  ProposalKind,
  ProposalRow,
  ProposalState,
  ProposalStore,
  RunLearningOptions,
  SkippedLearningProposal,
} from './types.js';
export type {
  LearningIssueReportKind,
  LearningNoteTopic,
  LearningStation,
} from './vocabularies.js';
