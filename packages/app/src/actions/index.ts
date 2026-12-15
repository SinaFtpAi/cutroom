/**
 * Action module (task P12.09): the command and action API client, the
 * pure action tracker and stream parser, the shared action card and
 * the agent action buttons. Integration mounts `ActionCenterProvider`
 * in the app shell and places `AgentActionButton` where the design
 * spec puts each P12.08 agent action.
 */
export { createActionApiClient } from './api.js';
export type {
  ActionApi,
  ActionApiClientOptions,
  CommandEditContext,
  CommandPageContext,
  CommandProposal,
  DispatchActionOptions,
} from './api.js';
export { ActionCenterProvider, useActionCenter } from './ActionCenter.js';
export type { ActionCenterProviderProps, ActionCenterValue } from './ActionCenter.js';
export { ActionStatusCard } from './ActionStatusCard.js';
export type { ActionStatusCardProps } from './ActionStatusCard.js';
export { AgentActionButton } from './AgentActionButton.js';
export type { AgentActionButtonProps } from './AgentActionButton.js';
export {
  actionCatalogues,
  actionEnglishMessages,
  actionPersianMessages,
  actionStateMessageKey,
  findMissingActionKeys,
  translateAction,
} from './messages.js';
export type { ActionMessageKey } from './messages.js';
export {
  ADD_FORMAT_ACTION,
  FIX_JUDGE_PROBLEMS_ACTION,
  IMPORT_SHOOTS_ACTION,
  MAKE_STORY_VERSIONS_ACTION,
  NEW_PROJECT_ACTION,
  PROPOSE_FORMAT_CHANGE_ACTION,
  buildAgentActionInput,
  initialAgentFieldValues,
} from './specs.js';
export type {
  AgentActionSpec,
  AgentFieldKind,
  AgentFieldOption,
  AgentFieldSpec,
  AgentInputResult,
} from './specs.js';
export {
  actionById,
  applyActionConfirmation,
  applyActionStreamEvent,
  createActionTrackerState,
  markActionVersionUndone,
  trackDispatchedAction,
  versionsFromActionResult,
} from './store.js';
export type { ActionTrackerState, TrackedAction } from './store.js';
export { parseActionStreamEvent, parseActionStreamText } from './stream.js';
export type {
  ActionChangedEventView,
  ActionPlanEventView,
  ActionProgressEventView,
  ActionStreamEventView,
  ActionVersionEventView,
} from './stream.js';
export {
  ActionModeSchema,
  ActionStateSchema,
  actionResultError,
  actionResultOutput,
  actionResultSummary,
  parseActionPlan,
  parseActionRecord,
  parseActionVersionRef,
} from './types.js';
export type {
  ActionDispatchStatus,
  ActionMode,
  ActionPlan,
  ActionPlanStep,
  ActionProgressUpdate,
  ActionRecordView,
  ActionState,
  ActionSubmission,
  ActionVersionRef,
} from './types.js';
