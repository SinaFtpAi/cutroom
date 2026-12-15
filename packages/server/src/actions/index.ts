/**
 * Action registry and agent actions (P12.08; `plan/factory.md` section
 * 4b and `plan/architecture.md` sections 11 and 12): one registry drives
 * direct actions, agent actions, the API route table, MCP tools, CLI
 * bindings and the action log. See `types.ts` for value shapes,
 * `ports.ts` for caller effects, `engine.ts` for dispatch and
 * confirmation, and `command.ts` for command-box proposals.
 */
export {
  ACTION_AGENT_FORBIDDEN_CODE,
  ACTION_CONFIRMATION_CODE,
  ACTION_CONFIRMATION_STATE_CODE,
  ACTION_EXECUTION_CODE,
  ACTION_INVALID_INPUT_CODE,
  ACTION_ROLE_CODE,
  ACTION_UNKNOWN_CODE,
} from './codes.js';
export { ACTION_REGISTRY } from './definitions.js';
export { ACTION_HANDLERS } from './handlers.js';
export { ACTION_INPUT_SCHEMAS } from './schemas.js';
export type { ActionInputOf } from './schemas.js';
export {
  ACTION_APP_BUTTONS,
  ACTION_NAMES,
  APP_BUTTON_ACTIONS,
  P10_APP_BUTTONS,
  actionForAppButton,
  actionRoleRank,
  agentActionNames,
  getActionDefinition,
  requiresPersonConfirmation,
  roleMeetsMinimum,
} from './registry.js';
export type { P10AppButton } from './registry.js';
export {
  actionMcpToolName,
  buildActionApiBindings,
  buildActionCliBindings,
  buildActionMcpBindings,
} from './bindings.js';
export { dispatchAction, confirmAction, runActionAgentJob } from './engine.js';
export { proposeCommandActions } from './command.js';
export { createInMemoryActionBackend } from './in-memory.js';
export type {
  InMemoryActionState,
  InMemoryEdit,
  InMemoryFormat,
  InMemoryProject,
  InMemoryStation,
  InMemoryVersion,
} from './in-memory.js';
export { InMemoryActionStore } from './ports.js';
export type {
  ActionAgentQueuePort,
  ActionBackendPort,
  ActionFeedbackEventInput,
  ActionIssueEventInput,
  ActionProposalInput,
  ActionServicePorts,
  ActionStorePort,
  ActionVersionWrite,
  FormatBodyInput,
  StationCommandInput,
} from './ports.js';
export { ActionAgentPlanSchema, ActionAgentPlanStepSchema } from './types.js';
export type {
  ActionActor,
  ActionAgentAdapter,
  ActionAgentBundle,
  ActionAgentJobPayload,
  ActionAgentPlan,
  ActionAgentPlanStep,
  ActionAgentRole,
  ActionAgentRunOutcome,
  ActionAgentRunner,
  ActionAgentRunnerRequest,
  ActionAgentTarget,
  ActionApiBinding,
  ActionApiRoute,
  ActionCliBinding,
  ActionCliOption,
  ActionCommandContext,
  ActionCommandEdit,
  ActionConfirmRequest,
  ActionContext,
  ActionDefinition,
  ActionDispatchOutcome,
  ActionExecute,
  ActionHandlerOutcome,
  ActionMcpBinding,
  ActionMode,
  ActionProgressUpdate,
  ActionRecord,
  ActionRequest,
  ActionState,
  ActionStreamEvent,
  ActionVersionRef,
  ProposedAction,
} from './types.js';
