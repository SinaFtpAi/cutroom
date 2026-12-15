/**
 * Triage agent (P13.04, F-132; `plan/factory.md` section 7): the bundle
 * builder for new engine issues, the strict agent output validator, the
 * task-shape renderer with the failing edit as regression fixture, the
 * draft-only run and its in-memory draft store.
 */
export { buildTriageBundle, isFixCandidate, selectTriageIssues } from './bundle.js';
export { parseTriageOutputText, validateTriageOutput } from './output.js';
export { runTriage } from './run-triage.js';
export { InMemoryTriageDraftStore } from './store.js';
export { renderTriageTaskDraft, validateTaskDraftShape } from './task-draft.js';
export {
  TRIAGE_CANDIDATE_STATES,
  TRIAGE_ISSUE_STATES,
  TRIAGE_OUTPUT_INVALID_CODE,
  TRIAGE_TASK_SHAPE_FIELDS,
  TRIAGE_TASK_SIZES,
} from './types.js';
export type {
  IssueTriageDraft,
  RunTriageOptions,
  TriageAgentOutput,
  TriageAgentRunner,
  TriageBundle,
  TriageBundleIssue,
  TriageDraftStore,
  TriageGroupProposal,
  TriageIssueEventRow,
  TriageIssueRow,
  TriageIssueState,
  TriageMergeSuggestion,
  TriageMergeSuggestionProposal,
  TriageNearDuplicate,
  TriageOutputIssue,
  TriageOutputValidation,
  TriageRunResult,
  TriageTaskDraft,
  TriageTaskDraftProposal,
  TriageTaskSize,
} from './types.js';
