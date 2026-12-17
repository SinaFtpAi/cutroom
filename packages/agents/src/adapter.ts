import type { AgentAdapterName, AgentRole } from '@cutwright/core';

/**
 * The agent runner contract (`plan/architecture.md` section 14, frozen
 * from P12.01): `AgentAdapter`, its job (request), its result (response)
 * and the usage windows it reports.
 *
 * The interfaces are defined in `@cutwright/core` (`src/extensions/agent.ts`)
 * because `agent` is also an extension point (section 19) and
 * `@cutwright/extension-api` may import only `schema` and `core`; this
 * module is their home in `@cutwright/agents`, so the runner, the adapters
 * and the server import them from here. The ladder and budget types below
 * are this package's own; P12.04 implements them in `ladder.ts`,
 * `usage.ts` and `budget.ts`.
 */
export {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  USAGE_WINDOW_KINDS,
} from '@cutwright/core';
export type {
  AgentAdapter,
  AgentAdapterName,
  AgentJob,
  AgentJobBundle,
  AgentMcpServer,
  AgentResult,
  AgentRole,
  IssueEventInput,
  UsageWindow,
  UsageWindowKind,
} from '@cutwright/core';

/**
 * One step of a provider ladder (`factory.yaml` `agents.ladders.<role>`,
 * section 17): which adapter runs which model on which account. The
 * account is a name; its credential stays in the CLI's own store.
 */
export interface LadderStep {
  adapter: AgentAdapterName;
  /** Model id the adapter passes to its CLI, for example `<provider>/<model>`. */
  model: string;
  /** Account name; omitted when the CLI has a single signed-in account. */
  account?: string;
}

/**
 * A role's ordered ladder: the runner tries the first step whose account
 * is not exhausted and moves down when one is (F-121).
 */
export type AgentLadder = readonly LadderStep[];

/**
 * Every role's ladder. A role with no ladder has no agent jobs; until P13
 * fills `learning` and `triage`, only `station` and `judge` are set.
 */
export type AgentLadders = Readonly<Partial<Record<AgentRole, AgentLadder>>>;

/**
 * Run budgets that stop a runaway loop (`factory.yaml`
 * `agents.budgets`): at most `perEditRuns` agent runs for one edit and
 * `perDayRuns` across the instance per day.
 */
export interface AgentBudgets {
  perEditRuns: number;
  perDayRuns: number;
}

/**
 * Why an agent job may not start now. `ladder-exhausted` pauses only
 * agent jobs of that role until the first reset (render jobs continue);
 * the budget reasons stop the edit's loop with an issue event.
 */
export type AgentPauseReason = 'ladder-exhausted' | 'per-edit-budget' | 'per-day-budget';
