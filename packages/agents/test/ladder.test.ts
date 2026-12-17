import { CutwrightError, type Finding } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { AgentLadders, LadderStep, UsageWindow } from '../src/index.js';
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
 * Runs `action` and returns the finding it threw, so a parse case can pin
 * the exact code, hint and suggestions instead of only that something
 * failed.
 *
 * @param action - The call expected to throw a CutwrightError.
 * @returns The thrown finding.
 */
function findingOf(action: () => unknown): Finding {
  try {
    action();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding;
    }
    throw error;
  }
  throw new Error('Expected the call to throw a CutwrightError.');
}

/**
 * Runs `action` and returns the finding code it threw, for code-only cases.
 *
 * @param action - The call expected to throw a CutwrightError.
 * @returns The thrown finding code.
 */
function findingCodeOf(action: () => unknown): string {
  return findingOf(action).code;
}

/**
 * Ladder parsing and step selection (`plan/factory.md`: provider ladder).
 * `stationLadder` mirrors `factory.yaml` section 17: an opencode step with
 * the provider prefix in the model id, then a named codex account.
 * `stampedLadder` uses the windows adapters really emit, so descent can be
 * judged against real stamps: named codex, default agy, named claude.
 */
describe('agent ladders (P12.04)', () => {
  const stationLadder: LadderStep[] = [
    { adapter: 'opencode', model: 'openai/gpt-opencode' },
    { adapter: 'codex', model: 'gpt-codex', account: 'main' },
  ];
  const stampedLadder: LadderStep[] = [
    { adapter: 'codex', model: 'gpt-codex', account: 'main' },
    { adapter: 'agy', model: 'agy-model' },
    { adapter: 'claude', model: 'vision-model', account: 'backup' },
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

  it('hints the exact fix and suggests the nearest role, adapter and step key', () => {
    const roleFinding = findingOf(() => parseAgentLadders({ staton: [] }));
    expect(roleFinding.hint).toBe("Rename 'staton' to 'station' at agents.ladders.staton.");
    expect(roleFinding.data).toMatchObject({ suggestions: ['station'] });

    const adapterFinding = findingOf(() =>
      parseAgentLadders({ station: [{ adapter: 'claud', model: 'model' }] }),
    );
    expect(adapterFinding.hint).toBe(
      "Rename 'claud' to 'claude' at agents.ladders.station[0].adapter.",
    );
    expect(adapterFinding.data).toMatchObject({ suggestions: ['claude'] });

    const keyFinding = findingOf(() =>
      parseAgentLadders({ station: [{ adapter: 'codex', model: 'model', acount: 'main' }] }),
    );
    expect(keyFinding.hint).toBe(
      "Rename 'acount' to 'account' at agents.ladders.station[0].acount.",
    );
    expect(keyFinding.data).toMatchObject({ suggestions: ['account'] });

    const missingModel = findingOf(() => parseAgentLadders({ station: [{ adapter: 'codex' }] }));
    expect(missingModel.hint).toBe('Add agents.ladders.station[0].model to the ladder step.');

    // No close match still names every allowed role, never a vague hint.
    const unknownRole = findingOf(() => parseAgentLadders({ pilot: [] }));
    expect(unknownRole.hint).toBe(
      "Rename 'pilot' at agents.ladders.pilot to one of: station, judge, learning, triage.",
    );
  });

  it('moves down the ladder when the first account is exhausted', () => {
    // Adapter-stamped windows, as codex, agy and claude emit them (P12.02):
    // the provider is the adapter name, never the model-id prefix.
    const usage = [
      usageWindow({ provider: 'codex', account: 'main', resetsAt: '2026-12-14T15:00:00.000Z' }),
      usageWindow({ provider: 'agy', account: 'main', used: 10 }),
    ];

    const resolution = resolveLadderStep(stampedLadder, usage, NOW);

    expect(resolution.step).toEqual(stampedLadder[1]);
    expect(resolution.exhaustedSteps).toEqual([stampedLadder[0]]);
    expect(resolution.reason).toBeUndefined();
    expect(resolution.resumeAt).toBeUndefined();
    const firstStep = stampedLadder[0];
    if (firstStep === undefined) {
      throw new Error('Expected the stamped ladder to have a first step.');
    }
    expect(isLadderStepExhausted(firstStep, usage, NOW)).toBe(true);
    expect(ladderStepResetAt(firstStep, usage, NOW)).toBe('2026-12-14T15:00:00.000Z');
  });

  it('keeps an opencode step available: its model prefix is not a provider stamp', () => {
    const firstStep = stationLadder[0];
    if (firstStep === undefined) {
      throw new Error('Expected the station ladder to have a first step.');
    }
    // No adapter stamps `openai`; the real codex exhaustion below must only
    // affect the codex step, while opencode reports no windows at all.
    const usage = [
      usageWindow({ provider: 'openai', account: 'default' }),
      usageWindow({ provider: 'codex', account: 'main' }),
    ];

    expect(isLadderStepExhausted(firstStep, usage, NOW)).toBe(false);
    expect(resolveLadderStep(stationLadder, usage, NOW).step).toEqual(firstStep);
  });

  it('treats a reset that already passed as available again', () => {
    const usage = [
      usageWindow({ provider: 'codex', account: 'main', resetsAt: '2026-12-14T11:30:00.000Z' }),
    ];

    const resolution = resolveLadderStep(stampedLadder, usage, NOW);

    expect(resolution.step).toEqual(stampedLadder[0]);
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

  it('matches a named account only to its own windows, and an unnamed step only to default stamps', () => {
    const namedStep: LadderStep = { adapter: 'codex', model: 'gpt-codex', account: 'main' };
    const unnamedStep: LadderStep = { adapter: 'codex', model: 'gpt-codex' };
    const otherAccountExhausted = usageWindow({ provider: 'codex', account: 'backup' });
    const defaultStampExhausted = usageWindow({ provider: 'codex', account: 'default' });
    const agyDefaultExhausted = usageWindow({ provider: 'agy', account: 'main' });

    expect(isLadderStepExhausted(namedStep, [otherAccountExhausted], NOW)).toBe(false);
    expect(isLadderStepExhausted(unnamedStep, [otherAccountExhausted], NOW)).toBe(false);
    expect(isLadderStepExhausted(unnamedStep, [defaultStampExhausted], NOW)).toBe(true);
    expect(
      isLadderStepExhausted({ adapter: 'agy', model: 'agy-model' }, [agyDefaultExhausted], NOW),
    ).toBe(true);
    // No window at all means nothing is known to be exhausted.
    expect(isLadderStepExhausted(namedStep, [], NOW)).toBe(false);
  });

  it('does not exhaust a default-account step from a named account sampled for another role', () => {
    const roleLadders: AgentLadders = {
      station: [{ adapter: 'codex', model: 'gpt-codex', account: 'backup' }],
      judge: [{ adapter: 'codex', model: 'gpt-codex' }],
    };
    const usage = [usageWindow({ provider: 'codex', account: 'backup' })];

    const station = resolveLadderStep(roleLadders.station, usage, NOW);
    const judge = resolveLadderStep(roleLadders.judge, usage, NOW);

    expect(station.step).toBeUndefined();
    expect(station.reason).toBe('ladder-exhausted');
    expect(judge.step).toEqual(roleLadders.judge?.[0]);
    expect(judge.reason).toBeUndefined();
  });

  it('does not skip an unnamed step after a named step of the same adapter is exhausted', () => {
    const ladder: LadderStep[] = [
      { adapter: 'codex', model: 'gpt-codex', account: 'backup' },
      { adapter: 'codex', model: 'gpt-codex' },
    ];
    const usage = [usageWindow({ provider: 'codex', account: 'backup' })];

    const resolution = resolveLadderStep(ladder, usage, NOW);

    expect(resolution.step).toEqual(ladder[1]);
    expect(resolution.exhaustedSteps).toEqual([ladder[0]]);
  });

  it('pauses with the first reset as ETA when every step is exhausted', () => {
    const usage = [
      usageWindow({ provider: 'codex', account: 'main', resetsAt: '2026-12-14T18:00:00.000Z' }),
      usageWindow({ provider: 'agy', account: 'main', resetsAt: '2026-12-14T14:00:00.000Z' }),
      usageWindow({ provider: 'claude', account: 'backup', resetsAt: '2026-12-14T16:00:00.000Z' }),
    ];

    const resolution = resolveLadderStep(stampedLadder, usage, NOW);

    expect(resolution.step).toBeUndefined();
    expect(resolution.reason).toBe('ladder-exhausted');
    expect(resolution.resumeAt).toBe('2026-12-14T14:00:00.000Z');
    expect(resolution.exhaustedSteps).toEqual(stampedLadder);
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
