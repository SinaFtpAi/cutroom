import type { ActiveInterval } from './active-time.js';
import { mergeActiveIntervals } from './active-time.js';
import { bucketFor } from './context.js';
import type { MetricsContext } from './context.js';
import type { MetricEditRow, MetricsDataset } from './types.js';
import { nextWeekStart, weekStartMs, weekStartOf } from './week.js';

/**
 * Adds one merged active interval to the weekly buckets it overlaps,
 * splitting at Monday UTC boundaries so a session never inflates one week.
 *
 * @param context - Shared metrics context.
 * @param edit - Edit the session belongs to.
 * @param interval - Merged active interval in epoch milliseconds.
 */
function addIntervalToWeeks(
  context: MetricsContext,
  edit: MetricEditRow,
  interval: ActiveInterval,
): void {
  let weekStart = weekStartOf(new Date(interval.startMs).toISOString());
  while (weekStartMs(weekStart) < interval.endMs) {
    const startMs = weekStartMs(weekStart);
    const endMs = weekStartMs(nextWeekStart(weekStart));
    const overlap = Math.min(interval.endMs, endMs) - Math.max(interval.startMs, startMs);
    if (overlap > 0) {
      bucketFor(context, weekStart, edit.projectId, edit.formatId).activeMs += overlap;
    }
    weekStart = nextWeekStart(weekStart);
  }
}

/**
 * Computes approved active time per edit and week: holds group by edit
 * and approver, merge into sessions with idle gaps over two minutes cut,
 * and count together across approvers as person-minutes.
 *
 * @param context - Shared metrics context.
 * @param dataset - Metrics rows.
 */
export function computeActiveTime(context: MetricsContext, dataset: MetricsDataset): void {
  const intervalsByEditUser = new Map<string, Map<string, ActiveInterval[]>>();
  for (const hold of dataset.holds) {
    const station = context.stationsById.get(hold.stationId);
    if (station === undefined) {
      continue;
    }
    const byUser = intervalsByEditUser.get(station.editId) ?? new Map<string, ActiveInterval[]>();
    const intervals = byUser.get(hold.userId) ?? [];
    intervals.push({ startMs: Date.parse(hold.acquiredAt), endMs: Date.parse(hold.endedAt) });
    byUser.set(hold.userId, intervals);
    intervalsByEditUser.set(station.editId, byUser);
  }
  for (const [editId, byUser] of intervalsByEditUser) {
    const edit = context.editsById.get(editId);
    const accumulator = context.editMetrics.get(editId);
    if (edit === undefined || accumulator === undefined) {
      continue;
    }
    for (const intervals of byUser.values()) {
      for (const interval of mergeActiveIntervals(intervals)) {
        accumulator.activeMs += interval.endMs - interval.startMs;
        addIntervalToWeeks(context, edit, interval);
      }
    }
  }
}
