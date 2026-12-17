import { CutwrightError, finding } from '@cutwright/core';

import { AGENT_ROLES, USAGE_WINDOW_KINDS } from './adapter.js';
import type {
  AgentAdapter,
  AgentAdapterName,
  AgentLadders,
  UsageWindow,
  UsageWindowKind,
} from './adapter.js';

/**
 * Usage sampling into `agent_usage` (F-121): adapters report the windows
 * they meter, this module validates and stores them, and the newest
 * sample per (account, provider, window) feeds ladder decisions and the
 * dashboard summary (P13.07). The store is a port, like the job queue in
 * `job.ts`: the server implements it over the `agent_usage` table whose
 * primary key is that same triple, and tests keep rows in memory.
 */

/**
 * The server side of `agent_usage`, as sampling and ladder resolution
 * need it. `put` upserts one sampled window under the table key;
 * `list` returns the stored rows for resolution and the dashboard.
 */
export interface AgentUsageStore {
  /**
   * Stores one validated window, replacing the row with the same
   * (account, provider, window) key.
   *
   * @param window - The sampled window to keep.
   */
  put(window: UsageWindow): Promise<void>;
  /**
   * Returns every stored usage row.
   */
  list(): Promise<UsageWindow[]>;
}

/**
 * One adapter and account to sample. The account is `''` for a ladder
 * step that names none, which adapters read as their signed-in default.
 */
export interface UsageSampleSource {
  /** Adapter to sample. */
  adapter: AgentAdapter;
  /** Account name to sample; `''` is the adapter's default account. */
  account: string;
}

/**
 * One failed sample: which source failed and the one sentence why, so a
 * broken usage cache is visible instead of silently treated as unused.
 */
export interface UsageSampleFailure {
  /** Adapter name that failed. */
  adapter: string;
  /** Account that was being sampled. */
  account: string;
  /** One sentence naming the failure. */
  reason: string;
}

/**
 * What one sampling pass produced: the valid windows stored, and one
 * failure entry per source that could not be sampled or stored.
 */
export interface UsageSampleResult {
  /** Valid windows written to the store, in source order. */
  windows: UsageWindow[];
  /** Per-source failures; sampling continues past each one. */
  failures: UsageSampleFailure[];
}

/**
 * Validates one usage window at the store boundary. Adapters are trusted
 * inside the package, but a window crosses into a table here, and a
 * malformed one (negative counts, an unknown window kind, unparseable
 * times) would corrupt every later ladder decision silently.
 *
 * @param window - The window about to be stored.
 * @throws {CutwrightError} `CR-E1104` naming the offending field.
 */
export function validateUsageWindow(window: UsageWindow): void {
  const invalid = (message: string): CutwrightError =>
    new CutwrightError(
      finding('CR-E1104', {
        message,
        hint: 'Fix the adapter usage sample named in the finding.',
        location: { file: 'agent_usage' },
      }),
    );
  if (window.account.trim() === '') {
    throw invalid('Usage window account is empty.');
  }
  if (window.provider.trim() === '') {
    throw invalid('Usage window provider is empty.');
  }
  if (!(USAGE_WINDOW_KINDS as readonly string[]).includes(window.window)) {
    throw invalid(`Usage window kind ${window.window} is not one of 5h, day, week.`);
  }
  if (!Number.isFinite(window.used) || window.used < 0) {
    throw invalid('Usage window used must be a non-negative number.');
  }
  if (!Number.isFinite(window.limit) || window.limit <= 0) {
    throw invalid('Usage window limit must be a positive number.');
  }
  for (const [name, time] of [
    ['resetsAt', window.resetsAt],
    ['sampledAt', window.sampledAt],
  ] as const) {
    if (!Number.isFinite(Date.parse(time))) {
      throw invalid(`Usage window ${name} is not an ISO 8601 time.`);
    }
  }
}

/**
 * The table key of one window: the `agent_usage` primary key triple.
 *
 * @param window - The window to key.
 * @returns Account, provider and window joined for map use.
 */
function usageKeyOf(window: UsageWindow): string {
  return `${window.account}|${window.provider}|${window.window}`;
}

/**
 * Whether one sampled window is exhausted at `now`: usage reached a
 * positive limit and the reset is still ahead. A sample whose reset has
 * passed proves nothing about the new window, so it never blocks a step;
 * the next sample replaces it. A zero limit meters nothing and would
 * otherwise read as exhausted at zero use while the summary reports 0%,
 * so it never blocks a step; validation rejects it at the store boundary.
 * This is the one exhaustion rule the ladder and the dashboard summary
 * both judge by.
 *
 * @param window - The sampled window.
 * @param now - The instant being judged.
 * @returns True when the window is exhausted at `now`.
 */
export function isUsageWindowExhausted(window: UsageWindow, now: Date): boolean {
  const resetsAt = Date.parse(window.resetsAt);
  return (
    window.limit > 0 &&
    window.used >= window.limit &&
    Number.isFinite(resetsAt) &&
    resetsAt > now.getTime()
  );
}

/**
 * Keeps only the newest sample per (account, provider, window) key.
 * Sampling appends fresh rows over old ones in callers' lists, and only
 * the newest sample may judge exhaustion: an older exhausted row must
 * not keep pausing a role after a newer sample shows headroom. Ties keep
 * the later entry, so a re-sample at the same instant still wins.
 *
 * @param windows - Sampled windows, oldest to newest or any order.
 * @returns One window per key, in first-key order.
 */
export function latestUsageWindows(windows: readonly UsageWindow[]): UsageWindow[] {
  const latestByKey = new Map<string, UsageWindow>();
  for (const window of windows) {
    const key = usageKeyOf(window);
    const current = latestByKey.get(key);
    if (current === undefined || window.sampledAt >= current.sampledAt) {
      latestByKey.set(key, window);
    }
  }
  return [...latestByKey.values()];
}

/**
 * One account and provider's latest usage, shaped for the dashboard
 * (P13.07): the windows, whether any is exhausted now, the earliest
 * reset among exhausted windows, and the highest percentage used.
 */
export interface AccountUsageSummary {
  /** Account name; never a credential. */
  account: string;
  /** Provider the windows were sampled from. */
  provider: string;
  /** Latest window per kind, in `5h`, `day`, `week` order. */
  windows: UsageWindow[];
  /** True when any latest window is exhausted at the judged instant. */
  exhausted: boolean;
  /** Earliest reset among exhausted windows; set only when exhausted. */
  earliestResetAt?: string;
  /** Highest `used / limit` percentage across the latest windows. */
  highestPercentUsed: number;
}

/**
 * Summarizes usage per account for the dashboard. Only the newest sample
 * per key counts (see {@link latestUsageWindows}); summaries sort by
 * account then provider so the dashboard order is stable between polls.
 *
 * @param windows - Every sampled window, including superseded samples.
 * @param now - The instant exhaustion is judged at.
 * @returns One summary per (account, provider), sorted.
 */
export function summarizeUsageByAccount(
  windows: readonly UsageWindow[],
  now: Date,
): AccountUsageSummary[] {
  const windowOrder = new Map<UsageWindowKind, number>(
    USAGE_WINDOW_KINDS.map((kind, index) => [kind, index]),
  );
  const byAccountProvider = new Map<string, UsageWindow[]>();
  for (const window of latestUsageWindows(windows)) {
    const key = `${window.account}|${window.provider}`;
    const group = byAccountProvider.get(key);
    if (group === undefined) {
      byAccountProvider.set(key, [window]);
    } else {
      group.push(window);
    }
  }
  const summaries: AccountUsageSummary[] = [];
  for (const group of byAccountProvider.values()) {
    const sortedWindows = group.toSorted(
      (left, right) => (windowOrder.get(left.window) ?? 0) - (windowOrder.get(right.window) ?? 0),
    );
    const firstWindow = sortedWindows[0];
    if (firstWindow === undefined) {
      // A group only exists once a window created it, so this cannot happen.
      continue;
    }
    let exhausted = false;
    let earliestResetAt: string | undefined;
    let highestPercentUsed = 0;
    for (const window of sortedWindows) {
      const percentUsed =
        window.limit > 0 ? (window.used / window.limit) * 100 : window.used > 0 ? 100 : 0;
      highestPercentUsed = Math.max(highestPercentUsed, percentUsed);
      if (isUsageWindowExhausted(window, now)) {
        exhausted = true;
        if (earliestResetAt === undefined || window.resetsAt < earliestResetAt) {
          earliestResetAt = window.resetsAt;
        }
      }
    }
    summaries.push({
      account: firstWindow.account,
      provider: firstWindow.provider,
      windows: sortedWindows,
      exhausted,
      ...(earliestResetAt === undefined ? {} : { earliestResetAt }),
      highestPercentUsed,
    });
  }
  return summaries.toSorted((left, right) => {
    if (left.account !== right.account) {
      return left.account < right.account ? -1 : 1;
    }
    return left.provider < right.provider ? -1 : left.provider > right.provider ? 1 : 0;
  });
}

/**
 * Derives the distinct (adapter, account) sources a set of ladders needs
 * sampled, in role then ladder order. A step naming no account samples
 * the adapter's default (`''`); a step whose adapter the caller did not
 * supply is skipped, because sampling it is impossible here and the
 * caller owns which adapters exist.
 *
 * @param ladders - Every role's configured ladder.
 * @param adapters - Adapters by name, for the steps that name them.
 * @returns Distinct sources, shared accounts sampled once.
 */
export function usageSourcesForLadders(
  ladders: AgentLadders,
  adapters: Partial<Record<AgentAdapterName, AgentAdapter>>,
): UsageSampleSource[] {
  const sources: UsageSampleSource[] = [];
  const seen = new Set<string>();
  for (const role of AGENT_ROLES) {
    for (const step of ladders[role] ?? []) {
      const adapter = adapters[step.adapter];
      if (adapter === undefined) {
        continue;
      }
      const account = step.account ?? '';
      const key = `${step.adapter}|${account}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      sources.push({ adapter, account });
    }
  }
  return sources;
}

/**
 * Describes one sampling failure in one sentence: an adapter's own
 * message, or a finding code with its message for a CutwrightError, so the
 * stored failure entry is actionable either way.
 *
 * @param error - The error the adapter or store threw.
 * @returns One-sentence failure reason.
 */
function failureReasonOf(error: unknown): string {
  if (error instanceof CutwrightError) {
    return `${error.finding.code}: ${error.finding.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Usage sampling failed without a message.';
}

/**
 * Samples every distinct source into the store. Sampling is a
 * convenience read, never a gate: a broken adapter or a malformed window
 * records one failure entry and the remaining sources still sample, so
 * one unreadable usage cache cannot stop the factory or hide the other
 * accounts' exhaustion. Duplicate sources (same adapter name and
 * account) sample once. An aborted signal stops before the next source
 * and returns what was collected.
 *
 * @param sources - Adapter and account pairs to sample.
 * @param store - The `agent_usage` store to write validated windows to.
 * @param signal - Caller cancellation; stops between sources.
 * @returns The stored windows and the per-source failures.
 */
export async function sampleUsage(
  sources: readonly UsageSampleSource[],
  store: AgentUsageStore,
  signal?: AbortSignal,
): Promise<UsageSampleResult> {
  const windows: UsageWindow[] = [];
  const failures: UsageSampleFailure[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    if (signal?.aborted === true) {
      break;
    }
    const key = `${source.adapter.name}|${source.account}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    let sampled: UsageWindow[];
    try {
      sampled = await source.adapter.usage(source.account);
    } catch (error) {
      failures.push({
        adapter: source.adapter.name,
        account: source.account,
        reason: failureReasonOf(error),
      });
      continue;
    }
    for (const window of sampled) {
      try {
        validateUsageWindow(window);
        await store.put(window);
      } catch (error) {
        // One malformed window must not discard the source's valid ones.
        failures.push({
          adapter: source.adapter.name,
          account: source.account,
          reason: failureReasonOf(error),
        });
        continue;
      }
      windows.push(window);
    }
  }
  return { windows, failures };
}
