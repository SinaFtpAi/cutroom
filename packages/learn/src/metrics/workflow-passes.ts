import type { MutableStationApproval } from './accumulators.js';
import { bucketFor } from './context.js';
import type { MetricsContext } from './context.js';
import type { MetricStationRow, MetricsDataset } from './types.js';
import { METRIC_REVISION_EVENTS } from './types.js';
import { weekStartOf } from './week.js';

/** Station event kinds that send a draft back for revision. */
const REVISION_EVENT_SET = new Set<string>(METRIC_REVISION_EVENTS);

/**
 * Counts revision events before each station's first approval and
 * records first-pass approval and rounds in the approval's week bucket.
 *
 * @param context - Shared metrics context.
 */
export function computeStationApprovals(context: MetricsContext): void {
  for (const station of context.stationsById.values()) {
    const events = context.eventsByStation.get(station.id) ?? [];
    const approvalIndex = events.findIndex((event) => event.event === 'approve');
    const approvalEvent = approvalIndex === -1 ? undefined : events[approvalIndex];
    const edit = context.editsById.get(station.editId);
    if (approvalEvent === undefined || edit === undefined) {
      continue;
    }
    let revisionRounds = 0;
    for (const event of events.slice(0, approvalIndex)) {
      if (event.event !== null && REVISION_EVENT_SET.has(event.event)) {
        revisionRounds += 1;
      }
    }
    const bucket = bucketFor(context, weekStartOf(approvalEvent.at), edit.projectId, edit.formatId);
    const counts: MutableStationApproval = bucket.stations.get(station.name) ?? {
      approvals: 0,
      firstPassApprovals: 0,
      revisionRounds: 0,
    };
    counts.approvals += 1;
    if (revisionRounds === 0) {
      counts.firstPassApprovals += 1;
    }
    counts.revisionRounds += revisionRounds;
    bucket.stations.set(station.name, counts);
  }
}

/**
 * Finds the station that closes an edit: the `final` station when the
 * format has one, otherwise the highest-ordinal station.
 *
 * @param context - Shared metrics context.
 * @param editId - Edit to inspect.
 * @returns The final station, or undefined when the edit has none.
 */
function finalStationOf(context: MetricsContext, editId: string): MetricStationRow | undefined {
  const stations = context.stationsByEdit.get(editId) ?? [];
  const named = stations.find((station) => station.name === 'final');
  if (named !== undefined) {
    return named;
  }
  let highest: MetricStationRow | undefined;
  for (const station of stations) {
    if (highest === undefined || station.ordinal > highest.ordinal) {
      highest = station;
    }
  }
  return highest;
}

/**
 * Computes throughput and upload-to-final time from the first usable
 * upload (or edit creation) to the latest approval of the final station.
 *
 * @param context - Shared metrics context.
 * @param dataset - Metrics rows.
 */
export function computeCompletions(context: MetricsContext, dataset: MetricsDataset): void {
  const earliestUpload = new Map<string, string>();
  for (const upload of dataset.uploads) {
    if (upload.state === 'failed' || upload.state === 'cancelled') {
      continue;
    }
    const current = earliestUpload.get(upload.editId);
    if (current === undefined || Date.parse(upload.createdAt) < Date.parse(current)) {
      earliestUpload.set(upload.editId, upload.createdAt);
    }
  }
  for (const edit of dataset.edits) {
    const accumulator = context.editMetrics.get(edit.id);
    const finalStation = finalStationOf(context, edit.id);
    if (accumulator === undefined || finalStation?.state !== 'approved') {
      continue;
    }
    const approvals = (context.eventsByStation.get(finalStation.id) ?? []).filter(
      (event) => event.event === 'approve',
    );
    const approvalEvent = approvals.at(-1);
    if (approvalEvent === undefined) {
      continue;
    }
    const startAt = earliestUpload.get(edit.id) ?? edit.createdAt;
    const seconds = Math.max(0, (Date.parse(approvalEvent.at) - Date.parse(startAt)) / 1000);
    accumulator.uploadToFinalSeconds = seconds;
    accumulator.finalApprovedAt = approvalEvent.at;
    const bucket = bucketFor(context, weekStartOf(approvalEvent.at), edit.projectId, edit.formatId);
    bucket.editsCompleted += 1;
    bucket.uploadToFinalSecondsTotal += seconds;
  }
}
