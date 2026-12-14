import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { formatDurationSeconds } from '../inbox/inbox.js';

import { translateProgress } from './messages.js';
import type { ProgressMessageKey } from './messages.js';
import { parseProgressStreamEvent, parseProgressStreamText } from './stream.js';
import type { ProgressStreamEventView } from './stream.js';
import type {
  ProgressSnapshot,
  ProgressSnapshotFilter,
  ProgressState,
  ProgressUnit,
} from './types.js';

/**
 * The pure progress fold and bar rules (task P10.11): stream
 * events become per-layer snapshots, snapshots become bar models
 * and aggregate bars, and every number is written through the
 * shared formatters so digits, durations and words stay the same
 * on every screen. Nothing here touches the DOM, so the rules
 * are pinned by unit tests and the components stay thin.
 */

/**
 * The draft layer order of `plan/factory.md` section 3.3: base,
 * matte, captions, graphics, composite, mix, encode, QA. Unknown
 * server layer names sort after these, in first-seen order.
 */
export const KNOWN_LAYER_ORDER: readonly string[] = [
  'base',
  'matte',
  'captions',
  'graphics',
  'composite',
  'mix',
  'encode',
  'qa',
];

/**
 * The states after which a snapshot never changes again: late
 * progress for a finished job must not resurrect its bar.
 */
const TERMINAL_STATES: ReadonlySet<ProgressState> = new Set(['done', 'failed', 'cancelled']);

/**
 * An empty snapshot store.
 *
 * @returns A new empty map keyed by {@link snapshotKey}.
 */
export function emptyProgressSnapshots(): Map<string, ProgressSnapshot> {
  return new Map();
}

/**
 * The store key of one snapshot: the job and its layer, or the
 * job and its node when the event names no layer.
 *
 * @param jobId - The job id.
 * @param layer - The layer name, or null for the whole node.
 * @param node - The node kind, the fallback key part.
 * @returns The snapshot key.
 */
export function snapshotKey(jobId: string, layer: string | null, node: string): string {
  return `${jobId}:${layer ?? node}`;
}

/**
 * Maps one job end state word onto a bar state. The frozen end
 * event freezes the shape, not the vocabulary, so the words the
 * scheduler states use (`done`, `failed`, `cancelled`) and their
 * running neighbours are accepted; anything else is unknown and
 * the event is ignored rather than guessed at.
 *
 * @param state - The end state word from the stream.
 * @returns The bar state, or null when the word is not recognised.
 */
export function progressStateForJobState(state: string): ProgressState | null {
  switch (state) {
    case 'done':
    case 'completed':
    case 'succeeded':
      return 'done';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'queued':
      return 'queued';
    case 'leased':
    case 'running':
      return 'running';
    default:
      return null;
  }
}

/**
 * Applies one parsed progress event to a snapshot store and
 * returns the next store; the input is never mutated. A progress
 * report starts or refreshes its layer snapshot as running
 * (keeping the first start time), a job end marks every snapshot
 * of that job, and a scheduler cancellation marks its job too,
 * creating a stub snapshot when no progress arrived yet so the
 * cancel is visible instead of silent. Progress for a job whose
 * snapshots are all terminal is ignored.
 *
 * @param snapshots - The current store.
 * @param event - The parsed stream event.
 * @param nowMs - The fold time in milliseconds, stamped as the
 * start of a new snapshot and the update of a refreshed one.
 * @returns The next store.
 */
export function applyProgressStreamEvent(
  snapshots: ReadonlyMap<string, ProgressSnapshot>,
  event: ProgressStreamEventView,
  nowMs: number,
): Map<string, ProgressSnapshot> {
  const next = new Map(snapshots);
  if (event.type === 'progress') {
    const key = snapshotKey(event.job, event.layer ?? null, event.node);
    const previous = next.get(key);
    if (previous !== undefined && TERMINAL_STATES.has(previous.state)) {
      return next;
    }
    next.set(key, {
      key,
      jobId: event.job,
      editId: event.edit ?? previous?.editId ?? null,
      stationId: event.station ?? previous?.stationId ?? null,
      node: event.node,
      stage: event.stage,
      layer: event.layer ?? previous?.layer ?? null,
      state: 'running',
      done: event.done ?? previous?.done ?? null,
      total: event.total ?? previous?.total ?? null,
      unit: event.unit ?? previous?.unit ?? null,
      rate: event.rate ?? previous?.rate ?? null,
      etaSeconds: event.etaSeconds ?? previous?.etaSeconds ?? null,
      startedAtMs: previous?.startedAtMs ?? nowMs,
      updatedAtMs: nowMs,
    });
    return next;
  }
  if (event.type === 'job') {
    const state = progressStateForJobState(event.state);
    if (state === null) {
      return next;
    }
    for (const [key, snapshot] of next) {
      if (snapshot.jobId === event.job) {
        next.set(key, { ...snapshot, state, updatedAtMs: nowMs });
      }
    }
    return next;
  }
  // The scheduler cancellation event: mark the job cancelled,
  // stubbing a snapshot from its kind when none exists yet.
  const key = snapshotKey(event.jobId, null, event.kind ?? 'job');
  const existing = [...next.values()].filter((snapshot) => snapshot.jobId === event.jobId);
  if (existing.length === 0) {
    next.set(key, {
      key,
      jobId: event.jobId,
      editId: null,
      stationId: null,
      node: event.kind ?? 'job',
      stage: 'cancelled',
      layer: null,
      state: 'cancelled',
      done: null,
      total: null,
      unit: null,
      rate: null,
      etaSeconds: null,
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    return next;
  }
  for (const snapshot of existing) {
    next.set(snapshot.key, { ...snapshot, state: 'cancelled', updatedAtMs: nowMs });
  }
  return next;
}

/**
 * Applies raw stream payloads in order and returns the next
 * store. Payloads are SSE `data:` text or already-decoded JSON;
 * anything that does not parse as a progress event is skipped,
 * so one store can consume the shell stream whole.
 *
 * @param snapshots - The current store.
 * @param values - The payloads in arrival order.
 * @param nowMs - The fold time stamped on every application.
 * @returns The next store.
 */
export function applyProgressStreamEvents(
  snapshots: ReadonlyMap<string, ProgressSnapshot>,
  values: readonly unknown[],
  nowMs: number,
): Map<string, ProgressSnapshot> {
  let next = new Map(snapshots);
  for (const value of values) {
    const event =
      typeof value === 'string' ? parseProgressStreamText(value) : parseProgressStreamEvent(value);
    if (event !== undefined) {
      next = applyProgressStreamEvent(next, event, nowMs);
    }
  }
  return next;
}

/**
 * The sent share of a determinate bar as a percent, clamped to
 * 0 to 100, or null when either end is unknown: an unknown total
 * means the bar is indeterminate, never an invented percent.
 *
 * @param done - Units finished, or null.
 * @param total - Units in all, or null.
 * @returns The percent, or null.
 */
export function progressPercent(done: number | null, total: number | null): number | null {
  if (done === null || total === null || total <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, (done / total) * 100));
}

/**
 * How long a snapshot has been running, in seconds, from its
 * first event to `nowMs`. A start in the future (clock skew)
 * reads as zero.
 *
 * @param snapshot - The snapshot to measure.
 * @param nowMs - The current time in milliseconds.
 * @returns The elapsed seconds, never negative.
 */
export function elapsedSeconds(snapshot: ProgressSnapshot, nowMs: number): number {
  if (snapshot.startedAtMs === null) {
    return 0;
  }
  return Math.max(0, (nowMs - snapshot.startedAtMs) / 1000);
}

/**
 * What one bar renders: a determinate percent, or an
 * indeterminate bar whose only honest facts are its state and
 * its elapsed time (`plan/factory.md` section 3.3).
 */
export interface BarModel {
  mode: 'determinate' | 'indeterminate';
  percent: number | null;
  elapsedSeconds: number;
}

/**
 * The bar model of one snapshot at one moment. A finished job
 * with no known total still reads as a full bar: it is done,
 * and showing it empty would lie.
 *
 * @param snapshot - The snapshot to render.
 * @param nowMs - The current time in milliseconds.
 * @returns The bar model.
 */
export function barModelFor(snapshot: ProgressSnapshot, nowMs: number): BarModel {
  const percent = progressPercent(snapshot.done, snapshot.total);
  const elapsed = elapsedSeconds(snapshot, nowMs);
  if (percent !== null) {
    return { mode: 'determinate', percent, elapsedSeconds: elapsed };
  }
  if (snapshot.state === 'done') {
    return { mode: 'determinate', percent: 100, elapsedSeconds: elapsed };
  }
  return { mode: 'indeterminate', percent: null, elapsedSeconds: elapsed };
}

/**
 * Whether a snapshot passes a filter.
 *
 * @param snapshot - The snapshot to test.
 * @param filter - The job, edit and station to keep, each optional.
 * @returns True when every given filter matches.
 */
function matchesFilter(snapshot: ProgressSnapshot, filter: ProgressSnapshotFilter): boolean {
  if (filter.jobId !== undefined && snapshot.jobId !== filter.jobId) {
    return false;
  }
  if (filter.editId !== undefined && snapshot.editId !== filter.editId) {
    return false;
  }
  if (filter.stationId !== undefined && snapshot.stationId !== filter.stationId) {
    return false;
  }
  return true;
}

/**
 * The layer rank of one snapshot: known draft layers first in
 * their frozen order, then node-only snapshots, then unknown
 * layer names. Equal ranks keep first-seen order.
 *
 * @param snapshot - The snapshot to rank.
 * @returns Its rank; lower shows earlier.
 */
function layerRank(snapshot: ProgressSnapshot): number {
  if (snapshot.layer === null) {
    return KNOWN_LAYER_ORDER.length;
  }
  const index = KNOWN_LAYER_ORDER.indexOf(snapshot.layer);
  return index === -1 ? KNOWN_LAYER_ORDER.length + 1 : index;
}

/**
 * The snapshots one panel shows, in draft layer order. First
 * seen order breaks ties, comparing start then update times, so
 * a stable store renders in a stable order.
 *
 * @param snapshots - The store to read.
 * @param filter - Which job, edit or station to keep.
 * @returns The ordered snapshots; the input is not mutated.
 */
export function orderedSnapshots(
  snapshots: ReadonlyMap<string, ProgressSnapshot>,
  filter: ProgressSnapshotFilter = {},
): ProgressSnapshot[] {
  return [...snapshots.values()]
    .filter((snapshot) => matchesFilter(snapshot, filter))
    .sort((first, second) => {
      const byLayer = layerRank(first) - layerRank(second);
      if (byLayer !== 0) {
        return byLayer;
      }
      const byStart = (first.startedAtMs ?? 0) - (second.startedAtMs ?? 0);
      if (byStart !== 0) {
        return byStart;
      }
      const byUpdate = (first.updatedAtMs ?? 0) - (second.updatedAtMs ?? 0);
      if (byUpdate !== 0) {
        return byUpdate;
      }
      return first.key.localeCompare(second.key);
    });
}

/**
 * One aggregate bar over many snapshots: the station strip and
 * the edit card. When every snapshot counts in the same unit
 * with a known total, the aggregate sums done and total, so the
 * bar can show real counts; across mixed units the percent is
 * the mean of the determinate percents, the only honest single
 * number there.
 */
export interface ProgressAggregate {
  state: ProgressState;
  percent: number | null;
  done: number | null;
  total: number | null;
  unit: ProgressUnit | null;
  /** Snapshots complete: marked done, or reported at 100%. */
  finishedCount: number;
  totalCount: number;
}

/**
 * The aggregate of one set of snapshots, or null when there are
 * none: a strip with nothing running shows no bar at all. State
 * precedence is failed, then running, then queued, then
 * cancelled, then done, so the most urgent fact wins.
 *
 * @param snapshots - The snapshots to aggregate.
 * @returns The aggregate, or null.
 */
export function aggregateProgress(snapshots: Iterable<ProgressSnapshot>): ProgressAggregate | null {
  const list = [...snapshots];
  if (list.length === 0) {
    return null;
  }
  const percents = list
    .map((snapshot) => progressPercent(snapshot.done, snapshot.total))
    .filter((percent): percent is number => percent !== null);
  // Same-unit sums give the bar real counts to show; mixed units
  // fall back to the mean percent with no counts at all.
  const sharedUnit = list.every((snapshot) => snapshot.unit === list[0]?.unit)
    ? (list[0]?.unit ?? null)
    : undefined;
  const summed =
    sharedUnit !== undefined &&
    list.every(
      (snapshot) => snapshot.done !== null && snapshot.total !== null && snapshot.total > 0,
    )
      ? {
          done: list.reduce((sum, snapshot) => sum + (snapshot.done ?? 0), 0),
          total: list.reduce((sum, snapshot) => sum + (snapshot.total ?? 0), 0),
          unit: sharedUnit,
        }
      : null;
  const finished = list.filter(
    (snapshot) =>
      snapshot.state === 'done' || progressPercent(snapshot.done, snapshot.total) === 100,
  );
  const any = (state: ProgressState): boolean => list.some((snapshot) => snapshot.state === state);
  const state: ProgressState = any('failed')
    ? 'failed'
    : any('running')
      ? 'running'
      : any('queued')
        ? 'queued'
        : any('cancelled')
          ? 'cancelled'
          : 'done';
  return {
    state,
    percent:
      summed !== null
        ? progressPercent(summed.done, summed.total)
        : percents.length === 0
          ? state === 'done'
            ? 100
            : null
          : percents.reduce((sum, percent) => sum + percent, 0) / percents.length,
    done: summed?.done ?? null,
    total: summed?.total ?? null,
    unit: summed?.unit ?? null,
    finishedCount: finished.length,
    totalCount: list.length,
  };
}

/**
 * The aggregate of one station's snapshots.
 *
 * @param snapshots - The store to read.
 * @param stationId - The station to aggregate.
 * @returns The aggregate, or null when the station has none.
 */
export function stationAggregate(
  snapshots: ReadonlyMap<string, ProgressSnapshot>,
  stationId: string,
): ProgressAggregate | null {
  return aggregateProgress(orderedSnapshots(snapshots, { stationId }));
}

/**
 * The aggregate of one edit's snapshots, across its stations.
 *
 * @param snapshots - The store to read.
 * @param editId - The edit to aggregate.
 * @returns The aggregate, or null when the edit has none.
 */
export function editAggregate(
  snapshots: ReadonlyMap<string, ProgressSnapshot>,
  editId: string,
): ProgressAggregate | null {
  return aggregateProgress(orderedSnapshots(snapshots, { editId }));
}

/**
 * The message key naming one progress state.
 *
 * @param state - The bar state.
 * @returns Its catalogue key.
 */
export function stateLabelKey(state: ProgressState): ProgressMessageKey {
  switch (state) {
    case 'queued':
      return 'progress.state.queued';
    case 'running':
      return 'progress.state.running';
    case 'done':
      return 'progress.state.done';
    case 'failed':
      return 'progress.state.failed';
    case 'cancelled':
      return 'progress.state.cancelled';
  }
}

/**
 * The message key naming one known draft layer, or null for an
 * unknown server layer name, which the panel then shows as the
 * server sent it.
 *
 * @param layer - The layer name, or null for a node snapshot.
 * @returns Its catalogue key, or null.
 */
export function layerLabelKey(layer: string | null): ProgressMessageKey | null {
  if (layer === null || !KNOWN_LAYER_ORDER.includes(layer)) {
    return null;
  }
  return `progress.layer.${layer}` as ProgressMessageKey;
}

/**
 * The message key naming one progress unit.
 *
 * @param unit - The unit.
 * @returns Its catalogue key.
 */
export function unitLabelKey(unit: ProgressUnit): ProgressMessageKey {
  switch (unit) {
    case 'frames':
      return 'progress.unit.frames';
    case 'seconds':
      return 'progress.unit.seconds';
    case 'bytes':
      return 'progress.unit.bytes';
    case 'steps':
      return 'progress.unit.steps';
  }
}

/**
 * The done-of-total words of one snapshot with its unit, or
 * null when either end is unknown (the bar is then
 * indeterminate and shows elapsed time instead).
 *
 * @param snapshot - The snapshot to describe.
 * @param language - The language to write in.
 * @returns The words, for example `120 of 480 frames`.
 */
export function doneOfTotalText(snapshot: ProgressSnapshot, language: AppLanguage): string | null {
  if (snapshot.done === null || snapshot.total === null) {
    return null;
  }
  const slots = {
    done: formatNumber(snapshot.done, language),
    total: formatNumber(snapshot.total, language),
  };
  if (snapshot.unit === null) {
    return translateProgress(language, 'progress.doneOfTotal', slots);
  }
  return translateProgress(language, 'progress.doneOfTotalUnit', {
    ...slots,
    unit: translateProgress(language, unitLabelKey(snapshot.unit)),
  });
}

/**
 * The ETA words of one snapshot, or null when the server sent
 * no estimate.
 *
 * @param snapshot - The snapshot to describe.
 * @param language - The language to write in.
 * @returns The words, for example `about 2 minutes left`.
 */
export function etaText(snapshot: ProgressSnapshot, language: AppLanguage): string | null {
  if (snapshot.etaSeconds === null) {
    return null;
  }
  return translateProgress(language, 'progress.eta', {
    duration: formatDurationSeconds(snapshot.etaSeconds, language),
  });
}

/**
 * The elapsed words of one snapshot at one moment.
 *
 * @param snapshot - The snapshot to describe.
 * @param language - The language to write in.
 * @param nowMs - The current time in milliseconds.
 * @returns The words, for example `1 minute elapsed`.
 */
export function elapsedText(
  snapshot: ProgressSnapshot,
  language: AppLanguage,
  nowMs: number,
): string | null {
  return translateProgress(language, 'progress.elapsed', {
    duration: formatDurationSeconds(elapsedSeconds(snapshot, nowMs), language),
  });
}
