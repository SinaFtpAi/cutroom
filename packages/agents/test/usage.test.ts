import { CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { AgentAdapter, AgentLadders, AgentUsageStore, UsageWindow } from '../src/index.js';
import {
  createFakeAdapter,
  isUsageWindowExhausted,
  latestUsageWindows,
  sampleUsage,
  summarizeUsageByAccount,
  usageSourcesForLadders,
  validateUsageWindow,
} from '../src/index.js';

/** The instant summaries are judged at. */
const NOW = new Date('2026-12-14T12:00:00.000Z');

/**
 * Builds one usage window, partly used by default so cases opt into the
 * exhausted shape instead of repeating every field.
 *
 * @param overrides - Fields the case changes.
 * @returns The window.
 */
function usageWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    account: 'main',
    provider: 'codex',
    window: '5h',
    used: 50,
    limit: 100,
    resetsAt: '2026-12-14T17:00:00.000Z',
    sampledAt: '2026-12-14T11:00:00.000Z',
    ...overrides,
  };
}

/**
 * An in-memory `agent_usage` stand-in: one row per (account, provider,
 * window) key, exactly the table primary key the server store upserts.
 */
class MemoryUsageStore implements AgentUsageStore {
  /** Rows by their table key. */
  readonly rows = new Map<string, UsageWindow>();

  /**
   * Stores one window under its key, replacing any older sample.
   *
   * @param window - The sampled window to keep.
   */
  put(window: UsageWindow): Promise<void> {
    this.rows.set(`${window.account}|${window.provider}|${window.window}`, window);
    return Promise.resolve();
  }

  /**
   * Returns every stored row.
   */
  list(): Promise<UsageWindow[]> {
    return Promise.resolve([...this.rows.values()]);
  }
}

/**
 * Builds a stub adapter whose `usage` returns `windows` (or throws `error`)
 * and counts how often it was sampled.
 *
 * @param windows - Windows the stub reports.
 * @param error - Error the stub throws instead, when given.
 * @param name - Adapter name the stub reports, so distinct stubs stay distinct sources.
 * @returns The stub and a reader for its sample count.
 */
function stubAdapter(
  windows: UsageWindow[],
  error?: Error,
  name: AgentAdapter['name'] = 'fake',
): { adapter: AgentAdapter; calls: () => number } {
  let calls = 0;
  const adapter: AgentAdapter = {
    ...createFakeAdapter({ scenario: 'fix-caption' }),
    name,
    usage: () => {
      calls += 1;
      return error === undefined ? Promise.resolve(windows) : Promise.reject(error);
    },
  };
  return { adapter, calls: () => calls };
}

/**
 * Usage sampling, validation and the per-account summary the dashboard
 * reads (P12.04, dashboard data of P13.07).
 */
describe('agent usage (P12.04)', () => {
  it('accepts a well-formed window and rejects malformed fields with CR-E1104', () => {
    expect(() => {
      validateUsageWindow(usageWindow());
    }).not.toThrow();

    const malformed: UsageWindow[] = [
      usageWindow({ used: -1 }),
      usageWindow({ limit: Number.NaN }),
      usageWindow({ account: '' }),
      usageWindow({ provider: ' ' }),
      usageWindow({ resetsAt: 'not-a-date' }),
      usageWindow({ sampledAt: '' }),
      { ...usageWindow(), window: 'month' } as unknown as UsageWindow,
    ];
    for (const window of malformed) {
      let code = '';
      try {
        validateUsageWindow(window);
      } catch (error) {
        code = error instanceof CutwrightError ? error.finding.code : 'other';
      }
      expect(code).toBe('CR-E1104');
    }
  });

  it('treats a zero limit as no meter everywhere: 0%, not exhausted, rejected at the store', () => {
    const zeroLimit = usageWindow({ used: 0, limit: 0 });

    // The three sites must agree: a window that meters nothing never blocks.
    expect(isUsageWindowExhausted(zeroLimit, NOW)).toBe(false);
    const summary = summarizeUsageByAccount([zeroLimit], NOW)[0];
    expect(summary?.exhausted).toBe(false);
    expect(summary?.highestPercentUsed).toBe(0);

    let code = '';
    try {
      validateUsageWindow(zeroLimit);
    } catch (error) {
      code = error instanceof CutwrightError ? error.finding.code : 'other';
    }
    expect(code).toBe('CR-E1104');
  });

  it('keeps only the newest sample per account, provider and window', () => {
    const older = usageWindow({ used: 100 });
    const newer = usageWindow({ used: 20, sampledAt: '2026-12-14T11:59:00.000Z' });
    const otherWindow = usageWindow({ window: 'day', used: 90 });

    // First-key order: the 5h key was seen first, so its newest sample leads.
    expect(latestUsageWindows([older, otherWindow, newer])).toEqual([newer, otherWindow]);
  });

  it('summarizes usage per account for the dashboard, newest sample wins', () => {
    const summary = summarizeUsageByAccount(
      [
        usageWindow({ used: 100, sampledAt: '2026-12-14T10:00:00.000Z' }),
        usageWindow({ used: 25, sampledAt: '2026-12-14T11:59:00.000Z' }),
        usageWindow({
          account: 'backup',
          provider: 'claude',
          window: 'week',
          used: 80,
          limit: 100,
          resetsAt: '2026-12-20T00:00:00.000Z',
        }),
        usageWindow({
          account: 'backup',
          provider: 'claude',
          window: 'day',
          used: 100,
          limit: 100,
          resetsAt: '2026-12-15T00:00:00.000Z',
        }),
      ],
      NOW,
    );

    expect(summary.map((entry) => entry.account)).toEqual(['backup', 'main']);
    const main = summary.find((entry) => entry.account === 'main');
    const backup = summary.find((entry) => entry.account === 'backup');
    if (main === undefined || backup === undefined) {
      throw new Error('Expected one summary per account.');
    }
    // The older exhausted sample was superseded, so main is not exhausted.
    expect(main.exhausted).toBe(false);
    expect(main.highestPercentUsed).toBe(25);
    expect(backup.exhausted).toBe(true);
    expect(backup.earliestResetAt).toBe('2026-12-15T00:00:00.000Z');
    expect(backup.highestPercentUsed).toBe(100);
    expect(backup.windows).toHaveLength(2);
  });

  it('samples each distinct ladder account once into the store', async () => {
    const ladders: AgentLadders = {
      station: [
        { adapter: 'codex', model: 'gpt-codex', account: 'main' },
        { adapter: 'claude', model: 'vision-model', account: 'main' },
      ],
      judge: [{ adapter: 'codex', model: 'gpt-codex', account: 'main' }],
    };
    const codex = stubAdapter([usageWindow()], undefined, 'codex');
    const claude = stubAdapter(
      [usageWindow({ provider: 'claude', account: 'main', used: 10 })],
      undefined,
      'claude',
    );
    const store = new MemoryUsageStore();

    const sources = usageSourcesForLadders(ladders, {
      codex: codex.adapter,
      claude: claude.adapter,
    });
    const result = await sampleUsage(sources, store);

    // The shared codex account is sampled once although two roles use it.
    expect(codex.calls()).toBe(1);
    expect(claude.calls()).toBe(1);
    expect(result.failures).toEqual([]);
    expect(result.windows).toHaveLength(2);
    expect(await store.list()).toHaveLength(2);
  });

  it('records a sampling failure per source and still stores the healthy accounts', async () => {
    const broken = stubAdapter([], new Error('usage cache unreadable'), 'codex');
    const healthy = stubAdapter([usageWindow({ used: 10 })], undefined, 'claude');
    const store = new MemoryUsageStore();

    const result = await sampleUsage(
      [
        { adapter: broken.adapter, account: 'main' },
        { adapter: healthy.adapter, account: 'main' },
      ],
      store,
    );

    expect(result.windows).toHaveLength(1);
    expect(result.failures).toEqual([
      { adapter: 'codex', account: 'main', reason: 'usage cache unreadable' },
    ]);
    expect(await store.list()).toHaveLength(1);
  });

  it('refuses malformed windows from an adapter instead of storing them', async () => {
    const bad = stubAdapter([usageWindow({ used: -5 })]);
    const store = new MemoryUsageStore();

    const result = await sampleUsage([{ adapter: bad.adapter, account: 'main' }], store);

    expect(result.windows).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(await store.list()).toEqual([]);
  });

  it('samples nothing once the caller signal has aborted', async () => {
    const stub = stubAdapter([usageWindow()]);
    const controller = new AbortController();
    controller.abort();

    const result = await sampleUsage(
      [{ adapter: stub.adapter, account: 'main' }],
      new MemoryUsageStore(),
      controller.signal,
    );

    expect(stub.calls()).toBe(0);
    expect(result).toEqual({ windows: [], failures: [] });
  });

  it('skips ladder steps whose adapter was not supplied to the sampler', () => {
    const codex = stubAdapter([]);
    const sources = usageSourcesForLadders(
      {
        station: [
          { adapter: 'codex', model: 'gpt-codex' },
          { adapter: 'agy', model: 'agy-model', account: 'main' },
        ],
      },
      { codex: codex.adapter },
    );

    expect(sources).toEqual([{ adapter: codex.adapter, account: '' }]);
  });
});
