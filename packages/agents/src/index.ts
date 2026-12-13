/**
 * Stable name of the `@cutroom/agents` package: the agent runner, CLI
 * adapters, ladder, budgets and sandbox (P12; `plan/architecture.md`
 * section 14).
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/agents' as const;

export {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  USAGE_WINDOW_KINDS,
} from './adapter.js';
export type {
  AgentAdapter,
  AgentAdapterName,
  AgentBudgets,
  AgentJob,
  AgentJobBundle,
  AgentLadder,
  AgentLadders,
  AgentMcpServer,
  AgentPauseReason,
  AgentResult,
  AgentRole,
  IssueEventInput,
  LadderStep,
  UsageWindow,
  UsageWindowKind,
} from './adapter.js';
