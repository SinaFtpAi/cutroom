import { CutroomError } from '@cutroom/core';
import { describe, expect, it } from 'vitest';

import type { AgentBudgets } from '../src/index.js';
import {
  agentRunDayKey,
  checkAgentBudgets,
  nextAgentRunDayStart,
  parseAgentBudgets,
} from '../src/index.js';

/** The budgets of `factory.yaml` section 17, used across these cases. */
const BUDGETS: AgentBudgets = { perEditRuns: 3, perDayRuns: 5 };

/**
 * Runs `action` and returns its finding code, for parse rejection cases.
 *
 * @param action - The call expected to throw a CutroomError.
 * @returns The thrown finding code.
 */
function findingCodeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof CutroomError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('Expected the call to throw a CutroomError.');
}

/**
 * Per-edit and per-day run budgets (`factory.md`: provider ladder and
 * budget). A breach stops the looping edit and carries the issue event the
 * server stores.
 */
describe('agent run budgets (P12.04)', () => {
  it('parses the snake_case factory.yaml budgets', () => {
    expect(parseAgentBudgets({ per_edit_runs: 40, per_day_runs: 400 })).toEqual({
      perEditRuns: 40,
      perDayRuns: 400,
    });
  });

  it('rejects missing, mistyped, non-positive and unknown budget keys', () => {
    expect(findingCodeOf(() => parseAgentBudgets({ per_edit_runs: 40 }))).toBe('CR-E1103');
    expect(findingCodeOf(() => parseAgentBudgets({ per_edit_runs: '40', per_day_runs: 400 }))).toBe(
      'CR-E1102',
    );
    expect(findingCodeOf(() => parseAgentBudgets({ per_edit_runs: 0, per_day_runs: 400 }))).toBe(
      'CR-E1104',
    );
    expect(findingCodeOf(() => parseAgentBudgets({ per_edit_runs: 1.5, per_day_runs: 400 }))).toBe(
      'CR-E1104',
    );
    expect(
      findingCodeOf(() =>
        parseAgentBudgets({ per_edit_runs: 40, per_day_runs: 400, per_week_runs: 9 }),
      ),
    ).toBe('CR-E1101');
  });

  it('allows a run below both limits', () => {
    expect(checkAgentBudgets(BUDGETS, { editRuns: 2, dayRuns: 4, editId: 'edit-1' })).toEqual({
      allowed: true,
    });
  });

  it('stops a looping edit at the per-edit limit with an issue event', () => {
    let editRuns = 0;
    let dayRuns = 0;
    let runsStarted = 0;
    let breach: ReturnType<typeof checkAgentBudgets> | undefined;
    // The loop an agent revision cycle runs: start a run only while the
    // budget allows, count it, repeat. The breach must end the loop.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const check = checkAgentBudgets(BUDGETS, { editRuns, dayRuns, editId: 'edit-9' });
      if (!check.allowed) {
        breach = check;
        break;
      }
      runsStarted += 1;
      editRuns += 1;
      dayRuns += 1;
    }

    expect(runsStarted).toBe(BUDGETS.perEditRuns);
    expect(breach).toBeDefined();
    if (breach === undefined || breach.allowed) {
      throw new Error('Expected the loop to stop on a budget breach.');
    }
    expect(breach.reason).toBe('per-edit-budget');
    expect(breach.issueEvent.kind).toBe('budget-exceeded');
    expect(breach.issueEvent.text).toContain('edit-9');
    expect(breach.issueEvent.data).toMatchObject({
      reason: 'per-edit-budget',
      editId: 'edit-9',
      editRuns: BUDGETS.perEditRuns,
      perEditRuns: BUDGETS.perEditRuns,
    });
  });

  it('blocks every edit at the per-day limit, and prefers the per-edit reason when both breach', () => {
    const dayOnly = checkAgentBudgets(BUDGETS, { editRuns: 1, dayRuns: 5, editId: 'edit-2' });
    expect(dayOnly.allowed).toBe(false);
    if (!dayOnly.allowed) {
      expect(dayOnly.reason).toBe('per-day-budget');
      expect(dayOnly.issueEvent.data).toMatchObject({ dayRuns: 5, perDayRuns: 5 });
    }

    const both = checkAgentBudgets(BUDGETS, { editRuns: 3, dayRuns: 5, editId: 'edit-2' });
    expect(both.allowed).toBe(false);
    if (!both.allowed) {
      expect(both.reason).toBe('per-edit-budget');
    }
  });

  it('rejects impossible run counts instead of silently allowing the run', () => {
    expect(findingCodeOf(() => checkAgentBudgets(BUDGETS, { editRuns: -1, dayRuns: 0 }))).toBe(
      'CR-E1104',
    );
  });

  it('keys the per-day count by UTC day and finds the next day start', () => {
    expect(agentRunDayKey(new Date('2026-12-14T23:30:00.000Z'))).toBe('2026-12-14');
    expect(agentRunDayKey(new Date('2026-12-15T00:30:00.000Z'))).toBe('2026-12-15');
    expect(nextAgentRunDayStart(new Date('2026-12-14T23:30:00.000Z'))).toBe(
      '2026-12-15T00:00:00.000Z',
    );
  });
});
