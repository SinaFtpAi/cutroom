import { CutwrightError, finding } from '@cutwright/core';
import { suggest } from '@cutwright/schema';

import type { AgentBudgets, AgentPauseReason, IssueEventInput } from './adapter.js';

/**
 * Per-edit and per-day agent run budgets (F-121; `factory.md` section 4).
 *
 * The counts themselves live with the caller: the server counts
 * `agent_runs` rows for the edit and for the UTC day, because only the
 * server owns that table and a counter kept here would reset on restart
 * and let a looping edit run again. This module owns the rules around
 * the counts: parsing `factory.yaml` `agents.budgets`, deciding whether
 * the next run may start, and the issue event a breach writes so the
 * stopped loop stays visible (section 16) instead of silently ending.
 */

/**
 * Builds the config error every `factory.yaml` agents parser in this
 * package throws. Codes stay in the registered CR-E110x config family:
 * CR-E1101 unknown key, CR-E1102 wrong type, CR-E1103 missing value and
 * CR-E1104 invalid value, each located by its `factory.yaml` key path so
 * the operator fixes the exact line section 17 describes. Callers pass a
 * hint naming the exact key to add, remove or rename, because a generic
 * hint makes the operator search the whole section.
 *
 * @param code - Registered config finding code.
 * @param keyPath - Key path into `factory.yaml`, for example `agents.budgets`.
 * @param message - One sentence naming what is wrong at that path.
 * @param hint - One sentence naming the exact edit that fixes it.
 * @param data - Optional machine-readable details, such as suggestions.
 * @returns The error to throw.
 */
export function agentConfigError(
  code: string,
  keyPath: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(
    finding(code, {
      message,
      hint,
      location: { file: 'factory.yaml', keyPath },
      ...(data === undefined ? {} : { data }),
    }),
  );
}

/**
 * Builds the "did you mean" hint for an unknown agents config name, with
 * the same edit-distance rule preset errors use: a near miss gets the
 * nearest allowed name, and a name with no close match gets the full
 * allowed list. The hint names the exact key path so the operator fixes
 * one line.
 *
 * @param name - The unknown key, role or adapter name as written.
 * @param allowed - Every name that block or field accepts.
 * @param keyPath - Key path of the unknown name, for the hint.
 * @returns The hint sentence and the suggestions for finding data.
 */
export function unknownNameHint(
  name: string,
  allowed: readonly string[],
  keyPath: string,
): { hint: string; suggestions: string[] } {
  const suggestions = suggest(name, allowed);
  const [nearest] = suggestions;
  return {
    hint:
      nearest === undefined
        ? `Rename '${name}' at ${keyPath} to one of: ${allowed.join(', ')}.`
        : `Rename '${name}' to '${nearest}' at ${keyPath}.`,
    suggestions,
  };
}

/**
 * Reads one required field of a parsed config object, distinguishing a
 * missing key (CR-E1103) from a present value of the wrong type, so the
 * operator sees which of the two edits their config needs.
 *
 * @param record - The parsed config object.
 * @param key - Field name inside the object.
 * @param keyPath - Key path of the object itself.
 * @param expected - Human name of the expected type, for the message.
 * @returns The field value, once proven to be an object record.
 */
export function configRecord(
  record: Record<string, unknown>,
  key: string,
  keyPath: string,
  expected: string,
): Record<string, unknown> {
  const value: unknown = record[key];
  if (value === undefined) {
    throw agentConfigError(
      'CR-E1103',
      `${keyPath}.${key}`,
      `Missing required ${expected} at ${keyPath}.${key}.`,
      `Add ${keyPath}.${key} to factory.yaml.`,
    );
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw agentConfigError(
      'CR-E1102',
      `${keyPath}.${key}`,
      `Expected ${expected} at ${keyPath}.${key}.`,
      `Set ${keyPath}.${key} to an object.`,
    );
  }
  return value as Record<string, unknown>;
}

/**
 * Narrows an unknown parsed-YAML value to a plain record, or throws the
 * wrong-type config error at `keyPath`. Arrays are rejected because a
 * config block read as a list is always a misplaced edit.
 *
 * @param value - The unknown value to narrow.
 * @param keyPath - Key path the value sits at.
 * @returns The value as a string-keyed record.
 */
export function asConfigRecord(value: unknown, keyPath: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw agentConfigError(
      'CR-E1102',
      keyPath,
      `Expected an object at ${keyPath}.`,
      `Set ${keyPath} to an object.`,
    );
  }
  return value as Record<string, unknown>;
}

/**
 * Rejects keys the agents config does not define. A misspelt key such as
 * `per_edit_run` would otherwise be ignored and the budget silently
 * absent, which is exactly the runaway loop this module exists to stop.
 *
 * @param record - The parsed config object.
 * @param allowedKeys - Every key this block defines.
 * @param keyPath - Key path of the object itself.
 */
export function rejectUnknownConfigKeys(
  record: Record<string, unknown>,
  allowedKeys: readonly string[],
  keyPath: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.includes(key)) {
      const { hint, suggestions } = unknownNameHint(key, allowedKeys, `${keyPath}.${key}`);
      throw agentConfigError(
        'CR-E1101',
        `${keyPath}.${key}`,
        `Unknown key ${key} at ${keyPath}.`,
        hint,
        { suggestions },
      );
    }
  }
}

/**
 * Parses `factory.yaml` `agents.budgets` (`{per_edit_runs, per_day_runs}`,
 * section 17) into {@link AgentBudgets}. The caller passes the already
 * parsed YAML document value; this package adds no YAML dependency for
 * one block. Both limits must be positive whole numbers of runs: zero
 * would pause every agent job from the first run, which is a mis-set
 * config, not a budget.
 *
 * @param value - The parsed `agents.budgets` block.
 * @returns The validated budgets.
 * @throws {CutwrightError} CR-E1101 to CR-E1104 at the offending key path.
 */
export function parseAgentBudgets(value: unknown): AgentBudgets {
  const record = asConfigRecord(value, 'agents.budgets');
  rejectUnknownConfigKeys(record, ['per_edit_runs', 'per_day_runs'], 'agents.budgets');
  return {
    perEditRuns: budgetLimit(record, 'per_edit_runs'),
    perDayRuns: budgetLimit(record, 'per_day_runs'),
  };
}

/**
 * Reads one budget limit field, requiring a positive whole number.
 *
 * @param record - The parsed budgets object.
 * @param key - `per_edit_runs` or `per_day_runs`.
 * @returns The limit in runs.
 */
function budgetLimit(record: Record<string, unknown>, key: string): number {
  const keyPath = `agents.budgets.${key}`;
  const limit: unknown = record[key];
  if (limit === undefined) {
    throw agentConfigError(
      'CR-E1103',
      keyPath,
      `Missing required budget limit at ${keyPath}.`,
      `Add ${keyPath} with a positive whole number of runs, for example 40.`,
    );
  }
  if (typeof limit !== 'number') {
    throw agentConfigError(
      'CR-E1102',
      keyPath,
      `Expected a number of runs at ${keyPath}.`,
      `Set ${keyPath} to a whole number of runs, for example 40.`,
    );
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw agentConfigError(
      'CR-E1104',
      keyPath,
      `Budget limit at ${keyPath} must be a positive whole number of runs.`,
      `Set ${keyPath} to a positive whole number of runs, for example 40.`,
    );
  }
  return limit;
}

/**
 * Run counts a budget decision is made from: runs already started for one
 * edit, and runs already started across the instance on the decision day.
 * The server derives both from `agent_runs` (see the module note).
 */
export interface AgentRunCounts {
  /** Runs already started for the edit being considered. */
  editRuns: number;
  /** Runs already started today across the instance. */
  dayRuns: number;
  /** Edit the counts belong to; named in the breach issue event. */
  editId?: string;
}

/**
 * Whether the next agent run may start. A blocked decision carries the
 * pause reason and the issue event the server stores, so a stopped loop
 * is visible to owners instead of ending without a trace.
 */
export type BudgetCheck =
  | { allowed: true }
  | {
      allowed: false;
      /** Why the run may not start: the edit limit or the day limit. */
      reason: Extract<AgentPauseReason, 'per-edit-budget' | 'per-day-budget'>;
      /** The issue event describing the breach, ready to store. */
      issueEvent: IssueEventInput;
    };

/**
 * Decides whether one more agent run may start under `budgets`. The
 * per-edit limit is checked first because it is the more specific stop:
 * a looping edit gets its own visible breach even on a day whose global
 * limit is also reached, and other edits keep running until the day
 * limit alone blocks them. A count at or over its limit blocks, so the
 * limit is the number of runs allowed, never runs plus one.
 *
 * @param budgets - The configured per-edit and per-day limits.
 * @param counts - Runs already started for the edit and today.
 * @returns Allowed, or blocked with the reason and its issue event.
 * @throws {CutwrightError} `CR-E1104` when a count is negative or not finite.
 */
export function checkAgentBudgets(budgets: AgentBudgets, counts: AgentRunCounts): BudgetCheck {
  for (const [name, count] of [
    ['editRuns', counts.editRuns],
    ['dayRuns', counts.dayRuns],
  ] as const) {
    if (!Number.isFinite(count) || count < 0) {
      throw agentConfigError(
        'CR-E1104',
        'agents.budgets',
        `Agent run count ${name} must be a non-negative number.`,
        `Fix the ${name} count read from agent_runs; it must be zero or more.`,
      );
    }
  }
  if (counts.editRuns >= budgets.perEditRuns) {
    return {
      allowed: false,
      reason: 'per-edit-budget',
      issueEvent: budgetBreachIssueEvent(
        'per-edit-budget',
        counts.editId,
        `Agent run budget reached for ${counts.editId === undefined ? 'this edit' : `edit ${counts.editId}`} (${String(counts.editRuns)} of ${String(budgets.perEditRuns)} runs). The edit loop stopped until a person raises the per-edit budget.`,
        {
          editRuns: counts.editRuns,
          dayRuns: counts.dayRuns,
          perEditRuns: budgets.perEditRuns,
          perDayRuns: budgets.perDayRuns,
        },
      ),
    };
  }
  if (counts.dayRuns >= budgets.perDayRuns) {
    return {
      allowed: false,
      reason: 'per-day-budget',
      issueEvent: budgetBreachIssueEvent(
        'per-day-budget',
        counts.editId,
        `Agent run budget reached for today (${String(counts.dayRuns)} of ${String(budgets.perDayRuns)} runs). Agent runs stopped until the day resets or a person raises the per-day budget.`,
        {
          editRuns: counts.editRuns,
          dayRuns: counts.dayRuns,
          perEditRuns: budgets.perEditRuns,
          perDayRuns: budgets.perDayRuns,
        },
      ),
    };
  }
  return { allowed: true };
}

/**
 * Builds the issue event input for one budget breach. The server completes
 * it into an `issue_events` row (section 16); `data` carries the counts
 * and limits so triage can tell a mis-set budget from a runaway loop.
 *
 * @param reason - Which limit breached.
 * @param editId - Edit whose run was refused, when known.
 * @param text - One or two sentences on the breach.
 * @param counts - Counts and limits at the breach.
 * @returns The event input to store.
 */
function budgetBreachIssueEvent(
  reason: 'per-edit-budget' | 'per-day-budget',
  editId: string | undefined,
  text: string,
  counts: { editRuns: number; dayRuns: number; perEditRuns: number; perDayRuns: number },
): IssueEventInput {
  return {
    kind: 'budget-exceeded',
    text,
    data: {
      reason,
      ...(editId === undefined ? {} : { editId }),
      ...counts,
    },
  };
}

/**
 * The UTC day key a per-day count belongs to (`YYYY-MM-DD`). UTC keeps the
 * day boundary the same on every host in every timezone, so the server's
 * count query and this decision can never disagree about which day a run
 * at midnight belongs to.
 *
 * @param at - The instant being keyed.
 * @returns The day key.
 */
export function agentRunDayKey(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * The ISO instant the next UTC day starts: when a per-day budget that is
 * exhausted now lifts again if no run starts meanwhile. Passed to the
 * server pause planner as the resume ETA.
 *
 * @param at - The instant being judged.
 * @returns Next UTC midnight as an ISO 8601 string.
 */
export function nextAgentRunDayStart(at: Date): string {
  const nextDay = new Date(at);
  nextDay.setUTCHours(24, 0, 0, 0);
  return nextDay.toISOString();
}
