import { METRIC_IDLE_GAP_MS } from './types.js';

/** One active time interval in epoch milliseconds. */
export interface ActiveInterval {
  /** Interval start (inclusive). */
  startMs: number;
  /** Interval end (exclusive). */
  endMs: number;
}

/**
 * Merges one person's hold intervals into active sessions: overlapping
 * and touching intervals count once, and a gap of at most `idleGapMs`
 * stays inside one active session while a longer gap splits it.
 *
 * @param intervals - Raw hold intervals for one person on one edit.
 * @param idleGapMs - Maximum gap still counted as active; defaults to two minutes.
 * @returns Sorted, non-overlapping active intervals.
 */
export function mergeActiveIntervals(
  intervals: readonly ActiveInterval[],
  idleGapMs: number = METRIC_IDLE_GAP_MS,
): ActiveInterval[] {
  const ordered = intervals
    .filter((interval) => interval.endMs > interval.startMs)
    .toSorted((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
  const merged: ActiveInterval[] = [];
  for (const interval of ordered) {
    const current = merged.at(-1);
    if (current !== undefined && interval.startMs - current.endMs <= idleGapMs) {
      // Extend the open session; an overlapping interval never shortens it.
      current.endMs = Math.max(current.endMs, interval.endMs);
      continue;
    }
    merged.push({ startMs: interval.startMs, endMs: interval.endMs });
  }
  return merged;
}
