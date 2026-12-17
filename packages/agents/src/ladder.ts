import { AGENT_ADAPTER_NAMES, AGENT_ROLES } from './adapter.js';
import type {
  AgentAdapterName,
  AgentBudgets,
  AgentLadder,
  AgentLadders,
  AgentPauseReason,
  AgentRole,
  LadderStep,
  UsageWindow,
} from './adapter.js';
import {
  agentConfigError,
  asConfigRecord,
  configRecord,
  parseAgentBudgets,
  rejectUnknownConfigKeys,
  unknownNameHint,
} from './budget.js';
import { isUsageWindowExhausted, latestUsageWindows } from './usage.js';

/**
 * Per-role provider ladders (F-121; `factory.md` section 4, `factory.yaml`
 * section 17): the ordered model and account choices a role tries, first
 * step first. The runner moves down the ladder when a step's account is
 * exhausted and pauses the role's agent jobs when every step is.
 *
 * Which usage window belongs to a step: every adapter stamps `provider`
 * with its own name (P12.02), and opencode reports no windows at all, so
 * only a window whose provider equals the step's adapter can meter it. A
 * model id such as `openai/gpt-opencode` is not a provider stamp. An
 * omitted account means the adapter's signed-in default, which adapters
 * stamp `default` (codex, claude) or `main` (agy), so only those stamps
 * count for that step; a named account only counts its own windows.
 */

/**
 * The parsed `agents` block of `factory.yaml`: every role's ladder plus
 * the run budgets that stop a runaway loop.
 */
export interface FactoryAgentsConfig {
  /** Ordered steps per role; a role without one has no agent jobs. */
  ladders: AgentLadders;
  /** Per-edit and per-day run limits. */
  budgets: AgentBudgets;
}

/**
 * Parses `factory.yaml` `agents.ladders` (role to ordered steps) into
 * {@link AgentLadders}. An explicitly empty ladder is kept: it disables
 * the role on purpose, which differs from omitting the role only in that
 * the operator's intent is visible in the file.
 *
 * @param value - The parsed `agents.ladders` block.
 * @returns The validated ladders, roles omitted where unset.
 * @throws {CutwrightError} CR-E1101 to CR-E1104 at the offending key path.
 */
export function parseAgentLadders(value: unknown): AgentLadders {
  const record = asConfigRecord(value, 'agents.ladders');
  const ladders: Partial<Record<AgentRole, LadderStep[]>> = {};
  for (const [role, ladderValue] of Object.entries(record)) {
    if (!(AGENT_ROLES as readonly string[]).includes(role)) {
      const { hint, suggestions } = unknownNameHint(role, AGENT_ROLES, `agents.ladders.${role}`);
      throw agentConfigError(
        'CR-E1101',
        `agents.ladders.${role}`,
        `Unknown agent role ${role} at agents.ladders.`,
        hint,
        { suggestions },
      );
    }
    ladders[role as AgentRole] = parseLadder(ladderValue, `agents.ladders.${role}`);
  }
  return ladders;
}

/**
 * Parses the whole `agents` block of `factory.yaml` (ladders plus
 * budgets). The caller passes the already parsed YAML value; this
 * package adds no YAML dependency for one block. Unknown keys are
 * rejected so a misspelt section cannot silently leave a role without
 * its ladder.
 *
 * @param value - The parsed `agents` block.
 * @returns The validated ladders and budgets.
 * @throws {CutwrightError} CR-E1101 to CR-E1104 at the offending key path.
 */
export function parseFactoryAgents(value: unknown): FactoryAgentsConfig {
  const record = asConfigRecord(value, 'agents');
  rejectUnknownConfigKeys(record, ['ladders', 'budgets'], 'agents');
  const ladders = parseAgentLadders(configRecord(record, 'ladders', 'agents', 'ladders object'));
  const budgets = parseAgentBudgets(configRecord(record, 'budgets', 'agents', 'budgets object'));
  return { ladders, budgets };
}

/**
 * Parses one role's ladder value into its ordered steps.
 *
 * @param value - The parsed ladder, expected to be a list of step objects.
 * @param keyPath - Key path of the ladder, for error locations.
 * @returns The validated steps, in ladder order.
 */
function parseLadder(value: unknown, keyPath: string): LadderStep[] {
  if (!Array.isArray(value)) {
    throw agentConfigError(
      'CR-E1102',
      keyPath,
      `Expected a list of ladder steps at ${keyPath}.`,
      `Set ${keyPath} to a list of {adapter, model, account} steps.`,
    );
  }
  return value.map((stepValue, index) =>
    parseLadderStep(stepValue, `${keyPath}[${String(index)}]`),
  );
}

/**
 * Parses one ladder step (`{adapter, model, account?}`). The account is a
 * name only; its credential stays in the CLI's own store and is never
 * read here.
 *
 * @param value - The parsed step object.
 * @param keyPath - Key path of the step, for error locations.
 * @returns The validated step.
 */
function parseLadderStep(value: unknown, keyPath: string): LadderStep {
  const record = asConfigRecord(value, keyPath);
  rejectUnknownConfigKeys(record, ['adapter', 'model', 'account'], keyPath);
  const adapter = requiredConfigString(record, 'adapter', keyPath);
  if (!(AGENT_ADAPTER_NAMES as readonly string[]).includes(adapter)) {
    const { hint, suggestions } = unknownNameHint(
      adapter,
      AGENT_ADAPTER_NAMES,
      `${keyPath}.adapter`,
    );
    throw agentConfigError(
      'CR-E1104',
      `${keyPath}.adapter`,
      `Unknown agent adapter ${adapter} at ${keyPath}.adapter.`,
      hint,
      { suggestions },
    );
  }
  const model = requiredConfigString(record, 'model', keyPath);
  const accountValue: unknown = record.account;
  if (accountValue === undefined) {
    return { adapter: adapter as AgentAdapterName, model };
  }
  if (typeof accountValue !== 'string' || accountValue.trim() === '') {
    throw agentConfigError(
      'CR-E1102',
      `${keyPath}.account`,
      `Expected an account name at ${keyPath}.account.`,
      `Set ${keyPath}.account to an account name, or remove it to use the signed-in default account.`,
    );
  }
  return { adapter: adapter as AgentAdapterName, model, account: accountValue.trim() };
}

/**
 * Reads one required non-empty string field of a config object.
 *
 * @param record - The parsed config object.
 * @param key - Field name inside the object.
 * @param keyPath - Key path of the object itself.
 * @returns The trimmed field value.
 */
function requiredConfigString(
  record: Record<string, unknown>,
  key: string,
  keyPath: string,
): string {
  const value: unknown = record[key];
  if (value === undefined) {
    throw agentConfigError(
      'CR-E1103',
      `${keyPath}.${key}`,
      `Missing required ${key} at ${keyPath}.${key}.`,
      `Add ${keyPath}.${key} to the ladder step.`,
    );
  }
  if (typeof value !== 'string') {
    throw agentConfigError(
      'CR-E1102',
      `${keyPath}.${key}`,
      `Expected a string at ${keyPath}.${key}.`,
      `Set ${keyPath}.${key} to a string.`,
    );
  }
  if (value.trim() === '') {
    throw agentConfigError(
      'CR-E1104',
      `${keyPath}.${key}`,
      `Empty ${key} at ${keyPath}.${key}.`,
      `Set ${keyPath}.${key} to a non-empty string.`,
    );
  }
  return value.trim();
}

/**
 * Account stamps adapters emit for their signed-in default (account `''`):
 * codex and claude stamp `default`, agy stamps `main` (P12.02). A step
 * that names no account matches only these stamps, so a named account
 * sampled for another step or role cannot exhaust the default account.
 */
const DEFAULT_ACCOUNT_STAMPS: readonly string[] = ['default', 'main'];

/**
 * Whether one usage window belongs to a ladder step (see the module note
 * for the provider and account matching rule).
 *
 * @param step - The ladder step being judged.
 * @param window - One sampled usage window.
 * @returns True when the window meters the step's provider and account.
 */
function windowBelongsToStep(step: LadderStep, window: UsageWindow): boolean {
  if (window.provider !== step.adapter) {
    return false;
  }
  return step.account === undefined
    ? DEFAULT_ACCOUNT_STAMPS.includes(window.account)
    : window.account === step.account;
}

/**
 * Whether a ladder step's account is exhausted at `now`: any latest
 * window of the step (see the module note) is exhausted at `now`. Only
 * the newest sample per key counts, so a superseded exhausted sample
 * cannot keep pausing a step after fresher usage shows headroom. No
 * matching window means nothing is known to be exhausted, so the step
 * is usable; sampling runs before resolution in the runner, and an
 * unsampled provider must not pause the factory.
 *
 * @param step - The ladder step being judged.
 * @param usage - Sampled usage windows, superseded samples allowed.
 * @param now - The instant being judged.
 * @returns True when the step must be skipped until its reset.
 */
export function isLadderStepExhausted(
  step: LadderStep,
  usage: readonly UsageWindow[],
  now: Date,
): boolean {
  return latestUsageWindows(usage).some(
    (window) => windowBelongsToStep(step, window) && isUsageWindowExhausted(window, now),
  );
}

/**
 * The earliest reset among a step's exhausted windows at `now`: the
 * instant this step may be tried again. Undefined when the step is not
 * exhausted.
 *
 * @param step - The ladder step being judged.
 * @param usage - Sampled usage windows.
 * @param now - The instant being judged.
 * @returns The earliest exhausted reset as an ISO string, or undefined.
 */
export function ladderStepResetAt(
  step: LadderStep,
  usage: readonly UsageWindow[],
  now: Date,
): string | undefined {
  let earliest: string | undefined;
  for (const window of latestUsageWindows(usage)) {
    if (!windowBelongsToStep(step, window) || !isUsageWindowExhausted(window, now)) {
      continue;
    }
    if (earliest === undefined || window.resetsAt < earliest) {
      earliest = window.resetsAt;
    }
  }
  return earliest;
}

/**
 * The outcome of resolving one role's ladder against sampled usage: the
 * first usable step, or the reason no job of the role may start now.
 */
export interface LadderResolution {
  /** First step whose account is not exhausted; set when a job may run. */
  step?: LadderStep;
  /** Why no step may run; set only when `step` is unset. */
  reason?: Extract<AgentPauseReason, 'ladder-exhausted'>;
  /**
   * Earliest reset among the exhausted steps, when known: the ETA the
   * pause shows. Unset for a missing or empty ladder.
   */
  resumeAt?: string;
  /** Steps skipped as exhausted, in ladder order. */
  exhaustedSteps: LadderStep[];
}

/**
 * Picks the first usable step of a role's ladder at `now`. When every
 * step is exhausted the role pauses until `resumeAt`, the earliest reset
 * among its steps; an unset or empty ladder also resolves to paused with
 * no ETA, because a role with no ladder has no agent jobs.
 *
 * @param ladder - The role's ordered steps, or undefined when unset.
 * @param usage - Sampled usage windows, superseded samples allowed.
 * @param now - The instant being judged.
 * @returns The step to run, or the pause with its ETA.
 */
export function resolveLadderStep(
  ladder: AgentLadder | undefined,
  usage: readonly UsageWindow[],
  now: Date,
): LadderResolution {
  const exhaustedSteps: LadderStep[] = [];
  let resumeAt: string | undefined;
  for (const step of ladder ?? []) {
    if (!isLadderStepExhausted(step, usage, now)) {
      return { step, exhaustedSteps };
    }
    exhaustedSteps.push(step);
    const stepResetAt = ladderStepResetAt(step, usage, now);
    if (stepResetAt !== undefined && (resumeAt === undefined || stepResetAt < resumeAt)) {
      resumeAt = stepResetAt;
    }
  }
  return {
    reason: 'ladder-exhausted',
    ...(resumeAt === undefined ? {} : { resumeAt }),
    exhaustedSteps,
  };
}
