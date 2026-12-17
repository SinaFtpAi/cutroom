import { describe, expect, expectTypeOf, it } from 'vitest';

import type {
  AgentAdapter as CoreAgentAdapter,
  AgentJob as CoreAgentJob,
  AgentResult as CoreAgentResult,
} from '@cutwright/core';

import {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  USAGE_WINDOW_KINDS,
} from '../src/index.js';
import type {
  AgentAdapter,
  AgentBudgets,
  AgentJob,
  AgentLadders,
  AgentResult,
  LadderStep,
} from '../src/index.js';

/**
 * Contract-freeze tests for `src/adapter.ts` (`plan/architecture.md`
 * section 14). The adapter types are the extension point's own, so an
 * adapter written against `@cutwright/extension-api` fits the runner.
 */
describe('agent adapter contract (P12.01)', () => {
  it('is the same contract the agent extension point publishes', () => {
    expectTypeOf<AgentAdapter>().toEqualTypeOf<CoreAgentAdapter>();
    expectTypeOf<AgentJob>().toEqualTypeOf<CoreAgentJob>();
    expectTypeOf<AgentResult>().toEqualTypeOf<CoreAgentResult>();
  });

  it('re-exports the frozen names and the rejected-output code', () => {
    expect(AGENT_ADAPTER_NAMES).toContain('fake');
    expect(AGENT_ROLES).toEqual(['station', 'judge', 'learning', 'triage']);
    expect(USAGE_WINDOW_KINDS).toEqual(['5h', 'day', 'week']);
    expect(AGENT_OUTPUT_REJECTED_CODE).toBe('CR-E9301');
  });

  it('types the factory.yaml ladders and budgets of architecture section 17', () => {
    const station: LadderStep[] = [
      { adapter: 'opencode', model: 'provider/model' },
      { adapter: 'codex', model: 'model', account: 'main' },
    ];
    const ladders: AgentLadders = {
      station,
      judge: [{ adapter: 'claude', model: 'vision', account: 'main' }],
    };
    const budgets: AgentBudgets = { perEditRuns: 40, perDayRuns: 400 };
    expect(ladders.station?.map((step) => step.adapter)).toEqual(['opencode', 'codex']);
    expect(ladders.learning).toBeUndefined();
    expect(budgets.perEditRuns).toBeLessThan(budgets.perDayRuns);
    // @ts-expect-error only the built-in adapters may fill a ladder step
    const unknownAdapter: LadderStep = { adapter: 'gpt-cli', model: 'model' };
    expect(unknownAdapter.adapter).toBe('gpt-cli');
  });
});
