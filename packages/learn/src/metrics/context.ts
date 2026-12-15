import {
  createAgentUsage,
  createBucket,
  createEngineHealth,
  createJudgeAgreement,
} from './accumulators.js';
import type {
  MutableAgentUsage,
  MutableBucket,
  MutableEditMetrics,
  MutableEngineHealth,
  MutableJudgeAgreement,
} from './accumulators.js';
import type {
  MetricEditRow,
  MetricStationEventRow,
  MetricStationRow,
  MetricsDataset,
} from './types.js';

/** Lookup indexes and accumulators shared by the metrics passes. */
export interface MetricsContext {
  /** Edits by id. */
  editsById: Map<string, MetricEditRow>;
  /** Stations by id. */
  stationsById: Map<string, MetricStationRow>;
  /** Stations grouped by edit. */
  stationsByEdit: Map<string, MetricStationRow[]>;
  /** Jobs by id, narrowed to the columns metrics read. */
  jobsById: Map<string, { editId: string | null; state: string }>;
  /** Station events by station id, stably sorted by time. */
  eventsByStation: Map<string, MetricStationEventRow[]>;
  /** Per-edit accumulators keyed by edit id. */
  editMetrics: Map<string, MutableEditMetrics>;
  /** Weekly buckets keyed by week, project and format. */
  buckets: Map<string, MutableBucket>;
  /** Instance-wide engine health counter. */
  globalHealth: MutableEngineHealth;
  /** Instance-wide judge agreement counter. */
  globalJudge: MutableJudgeAgreement;
  /** Instance-wide agent usage accumulator. */
  globalAgent: MutableAgentUsage;
}

/** Character separating bucket map key parts. */
const BUCKET_KEY_SEPARATOR = '\u0000';

/**
 * Builds the stable event order of one station: timestamp first, then
 * input order, so same-instant events keep their recorded sequence.
 *
 * @param events - Raw station events.
 * @returns Events sorted for the approval pass.
 */
function sortStationEvents(events: readonly MetricStationEventRow[]): MetricStationEventRow[] {
  return events
    .map((event, index) => ({ event, index, atMs: Date.parse(event.at) }))
    .toSorted((left, right) => left.atMs - right.atMs || left.index - right.index)
    .map((entry) => entry.event);
}

/**
 * Builds all lookup maps and initializes one accumulator per edit.
 *
 * @param dataset - Metrics rows to index.
 * @returns The shared metrics context.
 */
export function buildContext(dataset: MetricsDataset): MetricsContext {
  const editsById = new Map(dataset.edits.map((edit) => [edit.id, edit] as const));
  const stationsById = new Map(dataset.stations.map((station) => [station.id, station] as const));
  const stationsByEdit = new Map<string, MetricStationRow[]>();
  for (const station of dataset.stations) {
    const list = stationsByEdit.get(station.editId) ?? [];
    list.push(station);
    stationsByEdit.set(station.editId, list);
  }
  const jobsById = new Map(
    dataset.jobs.map((job) => [job.id, { editId: job.editId, state: job.state }] as const),
  );
  const eventsByStation = new Map<string, MetricStationEventRow[]>();
  for (const event of dataset.stationEvents) {
    const list = eventsByStation.get(event.stationId) ?? [];
    list.push(event);
    eventsByStation.set(event.stationId, list);
  }
  const editMetrics = new Map<string, MutableEditMetrics>();
  for (const edit of dataset.edits) {
    editMetrics.set(edit.id, {
      editId: edit.id,
      projectId: edit.projectId,
      formatId: edit.formatId,
      createdAt: edit.createdAt,
      activeMs: 0,
      uploadToFinalSeconds: null,
      finalApprovedAt: null,
      agentUsage: createAgentUsage(),
    });
  }
  return {
    editsById,
    stationsById,
    stationsByEdit,
    jobsById,
    eventsByStation: new Map(
      [...eventsByStation.entries()].map(([stationId, events]) => [
        stationId,
        sortStationEvents(events),
      ]),
    ),
    editMetrics,
    buckets: new Map(),
    globalHealth: createEngineHealth(),
    globalJudge: createJudgeAgreement(),
    globalAgent: createAgentUsage(),
  };
}

/**
 * Finds or creates the weekly bucket for one project, format and week.
 *
 * @param context - Shared metrics context.
 * @param weekStart - Monday UTC date.
 * @param projectId - Project id.
 * @param formatId - Format id.
 * @returns The bucket accumulator.
 */
export function bucketFor(
  context: MetricsContext,
  weekStart: string,
  projectId: string,
  formatId: string,
): MutableBucket {
  const key = `${weekStart}${BUCKET_KEY_SEPARATOR}${projectId}${BUCKET_KEY_SEPARATOR}${formatId}`;
  const existing = context.buckets.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const created = createBucket(weekStart, projectId, formatId);
  context.buckets.set(key, created);
  return created;
}
