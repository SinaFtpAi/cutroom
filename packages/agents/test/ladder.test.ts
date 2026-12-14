import { CutroomError } from '@cutroom/core';
import { describe, expect, it } from 'vitest';

import type { LadderStep, UsageWindow } from '../src/index.js';
import {
  isLadderStepExhausted,
  ladderStepResetAt,
  parseAgentLadders,
  parseFactoryAgents,
  resolveLadderStep,
} from '../src/index.js';

/** The instant every exhaustion case is judged at: after the samples below. */
const NOW = new Date('2026-12-14T12:00:00.000Z');

/**
 * Builds one usage window for `account` at `provider`, exhausted by default
 * (used reaches the limit and the reset is still ahead of {@link NOW}).
 *
 * @param overrides - Fields the case changes.
 * @returns The window, ready for the ladder.
 */
function usageWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    account: 'main',
    provider: 'codex',
    window: '5h',
    used: 100,
    limit: 100,
    resetsAt: '2026-12-14T17:00:00.000Z',
    sampledAt: '2026-12-14T11:00:00.000Z',
    ...overrides,
  };
}

/**
 * Runs `action` and returns the finding code it threw, so a parse case can
 * pin the exact code instead of only that something failed.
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
 * Ladder parsing and step selection (`plan/factory.md`: provider ladder).
 * The two steps below mirror `factory.yaml` section 17: an opencode step
 * with the provider prefix in the model id, then a named codex account.
 */
describe('agent ladders (P12.04)', () => {
  const stationLadder: LadderStep[] = [
    { adapter: 'opencode', model: 'openai/gpt-opencode' },
    { adapter: 'codex', model: 'gpt-codex', account: 'main' },
  ];

  it('parses the factory.yaml agents block into ladders and budgets', () => {
    const config = parseFactoryAgents({
      ladders: {
        station: [
          { adapter: 'opencode', model: 'openai/gpt-opencode' },
          { adapter: 'codex', model: 'gpt-codex', account: 'main' },
        ],
        judge: [{ adapter: 'claude', model: 'vision-model', account: 'main' }],
      },
      budgets: { per_edit_runs: 40, per_day_runs: 400 },
    });

    expect(config.ladders.station).toEqual(stationLadder);
    expect(config.ladders.judge).toEqual([
      { adapter: 'claude', model: 'vision-model', account: 'main' },
    ]);
    expect(config.ladders.learning).toBeUndefined();
    expect(config.budgets).toEqual({ perEditRuns: 40, perDayRuns: 400 });
  });

  it('rejects an unknown role, adapter, step key and missing model by key path', () => {
    expect(findingCodeOf(() => parseAgentLadders({ pilot: [] }))).toBe('CR-E1101');
    expect(
      findingCodeOf(() => parseAgentLadders({ station: [{ adapter: 'gpt-cli', model: 'model' }] })),
    ).toBe('CR-E1104');
    expect(
      findingCodeOf(() =>
        parseAgentLadders({
          station: [{ adapter: 'codex', model: 'model', acount: 'main' }],
        }),
      ),
    ).toBe('CR-E1101');
    expect(findingCodeOf(() => parseAgentLadders({ station: [{ adapter: 'codex' }] }))).toBe(
      'CR-E1103',
    );
    expect(
      findingCodeOf(() => parseAgentLadders({ station: [{ adapter: 'codex', model: '' }] })),
    ).toBe('CR-E1104');
    expect(findingCodeOf(() => parseAgentLadders({ station: 'codex' }))).toBe('CR-E1102');
    expect(findingCodeOf(() => parseFactoryAgents({ ladders: {} }))).toBe('CR-E1103');
  });

  it('moves down the ladder when the first account is exhausted', () => {
    const usage = [
      usageWindow({ provider: 'openai', account: 'default', resetsAt: '2026-12-14T15:00:00.000Z' }),
      usageWindow({ used: 10 }),
    ];

    const resolution = resolveLadderStep(stationLadder, usage, NOW);

    expect(resolution.step).toEqual(stationLadder[1]);
    expect(resolution.exhaustedSteps).toEqual([stationLadder[0]]);
    expect(resolution.reason).toBeUndefined();
    expect(resolution.resumeAt).toBeUndefined();
    const firstStep = stationLadder[0];
    if (firstStep === undefined) {
      throw new Error('Expected the station ladder to have a first step.');
    }
    expect(isLadderStepExhausted(firstStep, usage, NOW)).toBe(true);
    expect(ladderStepResetAt(firstStep, usage, NOW)).toBe('2026-12-14T15:00:00.000Z');
  });

  it('treats a reset that already passed as available again', () => {
    const usage = [
      usageWindow({ provider: 'openai', account: 'default', resetsAt: '2026-12-14T11:30:00.000Z' }),
    ];

    const resolution = resolveLadderStep(stationLadder, usage, NOW);

    expect(resolution.step).toEqual(stationLadder[0]);
    expect(resolution.exhaustedSteps).toEqual([]);
  });

  it('ignores a superseded exhausted sample when fresher usage shows headroom', () => {
    const usage = [
      usageWindow({ used: 100, sampledAt: '2026-12-14T10:00:00.000Z' }),
      usageWindow({ used: 5, sampledAt: '2026-12-14T11:59:00.000Z' }),
    ];
    const namedStep: LadderStep = { adapter: 'codex', model: 'gpt-codex', account: 'main' };

    expect(isLadderStepExhausted(namedStep, usage, NOW)).toBe(false);
    expect(resolveLadderStep([namedStep], usage, NOW).step).toEqual(namedStep);
  });

  it('matches a named account only to its own windows, and counts any account for an unnamed step', () => {
    const otherAccountExhausted = usageWindow({ account: 'backup' });
    const namedStep: LadderStep = { adapter: 'codex', model: 'gpt-codex', account: 'main' };
    const unnamedStep: LadderStep = { adapter: 'codex', model: 'gpt-codex' };

    expect(isLadderStepExhausted(namedStep, [otherAccountExhausted], NOW)).toBe(false);
    expect(isLadderStepExhausted(unnamedStep, [otherAccountExhausted], NOW)).toBe(true);
    // No window at all means nothing is known to be exhausted.
    expect(isLadderStepExhausted(namedStep, [], NOW)).toBe(false);
  });

  it('pauses with the first reset as ETA when every step is exhausted', () => {
    const usage = [
      usageWindow({
        provider: 'openai',
        account: 'default',
        resetsAt: '2026-12-14T18:00:00.000Z',
      }),
      usageWindow({ resetsAt: '2026-12-14T14:00:00.000Z' }),
    ];

    const resolution = resolveLadderStep(stationLadder, usage, NOW);

    expect(resolution.step).toBeUndefined();
    expect(resolution.reason).toBe('ladder-exhausted');
    expect(resolution.resumeAt).toBe('2026-12-14T14:00:00.000Z');
    expect(resolution.exhaustedSteps).toEqual(stationLadder);
  });

  it('reports no step and no ETA for a missing or empty ladder', () => {
    expect(resolveLadderStep(undefined, [], NOW)).toEqual({
      reason: 'ladder-exhausted',
      exhaustedSteps: [],
    });
    expect(resolveLadderStep([], [usageWindow()], NOW).step).toBeUndefined();
    expect(parseAgentLadders({ station: [] })).toEqual({ station: [] });
  });
});
