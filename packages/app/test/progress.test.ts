import { describe, expect, it } from 'vitest';

import {
  aggregateProgress,
  applyProgressStreamEvent,
  applyProgressStreamEvents,
  barModelFor,
  doneOfTotalText,
  editAggregate,
  elapsedSeconds,
  elapsedText,
  emptyProgressFoldState,
  emptyProgressSnapshots,
  etaText,
  foldNewProgressPayloads,
  layerLabelKey,
  orderedSnapshots,
  parseProgressStreamEvent,
  parseProgressStreamText,
  progressPercent,
  progressStateForJobState,
  snapshotKey,
  stationAggregate,
} from '../src/progress/index.js';
import type { ProgressSnapshot } from '../src/progress/index.js';
import {
  findMissingProgressKeys,
  progressCatalogues,
  progressEnglishMessages,
  progressPersianMessages,
} from '../src/progress/messages.js';

/**
 * Progress stream parsing and snapshot rules (task P10.11): the
 * frozen progress event shape of `plan/architecture.md` section 12
 * plus the scheduler cancellation event, folded into per-layer
 * snapshots that the bars render. Malformed events drop whole;
 * unknown server fields never silence a valid event.
 */

const PROGRESS_EVENT = {
  type: 'progress',
  job: 'job-1',
  edit: 'edit-1',
  station: 'station-captions',
  node: 'render-layer',
  stage: 'rendering',
  layer: 'captions',
  done: 120,
  total: 480,
  unit: 'frames',
  rate: 30,
  etaSeconds: 12,
};

describe('progress stream parsing', () => {
  it('parses the frozen progress event shape', () => {
    expect(parseProgressStreamEvent(PROGRESS_EVENT)).toEqual(
      expect.objectContaining({
        type: 'progress',
        job: 'job-1',
        edit: 'edit-1',
        station: 'station-captions',
        node: 'render-layer',
        stage: 'rendering',
        layer: 'captions',
        done: 120,
        total: 480,
        unit: 'frames',
        rate: 30,
        etaSeconds: 12,
      }),
    );
  });

  it('parses the JSON text form and drops non-JSON and other families', () => {
    expect(parseProgressStreamText(JSON.stringify(PROGRESS_EVENT))?.type).toBe('progress');
    expect(parseProgressStreamText('not json')).toBeUndefined();
    expect(parseProgressStreamText('{"type":"station.changed"}')).toBeUndefined();
  });

  it('tolerates unknown fields a newer server adds', () => {
    const parsed = parseProgressStreamEvent({ ...PROGRESS_EVENT, futureField: true });
    expect(parsed?.type).toBe('progress');
  });

  it('drops a malformed progress event whole instead of half applying it', () => {
    expect(parseProgressStreamEvent({ ...PROGRESS_EVENT, done: '120' })).toBeUndefined();
    expect(parseProgressStreamEvent({ ...PROGRESS_EVENT, unit: 'widgets' })).toBeUndefined();
    expect(parseProgressStreamEvent({ type: 'progress', job: 'job-1' })).toBeUndefined();
    expect(parseProgressStreamEvent(null)).toBeUndefined();
    expect(parseProgressStreamEvent(undefined)).toBeUndefined();
  });

  it('drops progress events missing the frozen edit or unit fields whole', () => {
    const withoutEdit: Record<string, unknown> = { ...PROGRESS_EVENT };
    delete withoutEdit.edit;
    const withoutUnit: Record<string, unknown> = { ...PROGRESS_EVENT };
    delete withoutUnit.unit;
    expect(parseProgressStreamEvent(withoutEdit)).toBeUndefined();
    expect(parseProgressStreamEvent(withoutUnit)).toBeUndefined();
    expect(parseProgressStreamEvent({ ...PROGRESS_EVENT, edit: undefined })).toBeUndefined();
    expect(parseProgressStreamEvent({ ...PROGRESS_EVENT, unit: undefined })).toBeUndefined();
  });

  it('restricts job end states to the scheduler vocabulary', () => {
    expect(
      parseProgressStreamEvent({ type: 'job', job: 'job-1', state: 'completed' }),
    ).toBeUndefined();
    expect(
      parseProgressStreamEvent({ type: 'job', job: 'job-1', state: 'succeeded' }),
    ).toBeUndefined();
    expect(parseProgressStreamEvent({ type: 'job', job: 'job-1', state: 'error' })).toBeUndefined();
    expect(
      parseProgressStreamEvent({ type: 'job', job: 'job-1', state: 'running' }),
    ).toBeUndefined();
    expect(parseProgressStreamEvent({ type: 'job', job: 'job-1', state: 'leased' })).toEqual({
      type: 'job',
      job: 'job-1',
      state: 'leased',
    });
    expect(progressStateForJobState('completed')).toBeNull();
    expect(progressStateForJobState('running')).toBeNull();
    expect(progressStateForJobState('leased')).toBe('running');
    expect(progressStateForJobState('queued')).toBe('queued');
  });

  it('parses a job end event and the scheduler cancellation event', () => {
    expect(parseProgressStreamEvent({ type: 'job', job: 'job-1', state: 'done' })).toEqual({
      type: 'job',
      job: 'job-1',
      state: 'done',
    });
    expect(
      parseProgressStreamEvent({
        type: 'job.cancelled',
        jobId: 'job-1',
        pool: 'render',
        kind: 'render-layer',
      }),
    ).toEqual({ type: 'job.cancelled', jobId: 'job-1', pool: 'render', kind: 'render-layer' });
  });
});

describe('progress snapshots', () => {
  it('keys one snapshot per job and layer, falling back to the node', () => {
    expect(snapshotKey('job-1', 'captions', 'render-layer')).toBe('job-1:captions');
    expect(snapshotKey('job-1', null, 'render-layer')).toBe('job-1:render-layer');
  });

  it('folds progress events into a running layer snapshot stamped by the fold time', () => {
    const event = parseProgressStreamEvent(PROGRESS_EVENT);
    expect(event).toBeDefined();
    if (event === undefined) {
      return;
    }
    const snapshots = applyProgressStreamEvent(emptyProgressSnapshots(), event, 1_000);
    const snapshot = snapshots.get('job-1:captions');
    expect(snapshot).toMatchObject({
      jobId: 'job-1',
      editId: 'edit-1',
      stationId: 'station-captions',
      node: 'render-layer',
      stage: 'rendering',
      layer: 'captions',
      state: 'running',
      done: 120,
      total: 480,
      unit: 'frames',
      etaSeconds: 12,
      startedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
  });

  it('keeps the first start time across later progress events', () => {
    const first = parseProgressStreamEvent(PROGRESS_EVENT);
    const second = parseProgressStreamEvent({ ...PROGRESS_EVENT, done: 240 });
    if (first === undefined || second === undefined) {
      return;
    }
    const started = applyProgressStreamEvent(emptyProgressSnapshots(), first, 1_000);
    const snapshots = applyProgressStreamEvent(started, second, 5_000);
    expect(snapshots.get('job-1:captions')?.startedAtMs).toBe(1_000);
    expect(snapshots.get('job-1:captions')?.updatedAtMs).toBe(5_000);
    expect(snapshots.get('job-1:captions')?.done).toBe(240);
  });

  it('marks every snapshot of a job at its end event and ignores later progress', () => {
    const snapshots = applyProgressStreamEvents(
      emptyProgressSnapshots(),
      [PROGRESS_EVENT, { ...PROGRESS_EVENT, layer: 'base', node: 'base' }],
      1_000,
    );
    const ended = applyProgressStreamEvent(
      snapshots,
      { type: 'job', job: 'job-1', state: 'done' },
      2_000,
    );
    expect(ended.get('job-1:captions')?.state).toBe('done');
    expect(ended.get('job-1:base')?.state).toBe('done');
    const lateEvent = parseProgressStreamEvent(PROGRESS_EVENT);
    expect(lateEvent).toBeDefined();
    if (lateEvent === undefined) {
      return;
    }
    const late = applyProgressStreamEvent(ended, lateEvent, 3_000);
    expect(late.get('job-1:captions')?.state).toBe('done');
    expect(late.get('job-1:captions')?.done).toBe(120);
  });

  it('ignores late progress for a new layer of a finished job', () => {
    const snapshots = applyProgressStreamEvents(emptyProgressSnapshots(), [PROGRESS_EVENT], 1_000);
    const ended = applyProgressStreamEvent(
      snapshots,
      { type: 'job', job: 'job-1', state: 'done' },
      2_000,
    );
    const lateLayer = parseProgressStreamEvent({
      ...PROGRESS_EVENT,
      layer: 'graphics',
      node: 'graphics',
      done: 10,
    });
    expect(lateLayer).toBeDefined();
    if (lateLayer === undefined) {
      return;
    }
    const late = applyProgressStreamEvent(ended, lateLayer, 3_000);
    expect(late.has('job-1:graphics')).toBe(false);
    expect(late.size).toBe(ended.size);
    expect(late.get('job-1:captions')?.state).toBe('done');
  });

  it('does not flip a finished job back when a later job event is non-terminal', () => {
    const snapshots = applyProgressStreamEvents(emptyProgressSnapshots(), [PROGRESS_EVENT], 1_000);
    const ended = applyProgressStreamEvent(
      snapshots,
      { type: 'job', job: 'job-1', state: 'done' },
      2_000,
    );
    const leased = applyProgressStreamEvent(
      ended,
      { type: 'job', job: 'job-1', state: 'leased' },
      3_000,
    );
    expect(leased.get('job-1:captions')?.state).toBe('done');
    const queued = applyProgressStreamEvent(
      ended,
      { type: 'job', job: 'job-1', state: 'queued' },
      3_000,
    );
    expect(queued.get('job-1:captions')?.state).toBe('done');
  });

  it('stubs a terminal end for an unknown job and ignores its later progress', () => {
    const ended = applyProgressStreamEvent(
      emptyProgressSnapshots(),
      { type: 'job', job: 'job-9', state: 'done' },
      1_000,
    );
    expect(ended.get('job-9:job')).toMatchObject({ jobId: 'job-9', state: 'done' });
    const lateEvent = parseProgressStreamEvent({ ...PROGRESS_EVENT, job: 'job-9' });
    expect(lateEvent).toBeDefined();
    if (lateEvent === undefined) {
      return;
    }
    const late = applyProgressStreamEvent(ended, lateEvent, 2_000);
    expect(late.has('job-9:captions')).toBe(false);
    const leased = applyProgressStreamEvent(
      ended,
      { type: 'job', job: 'job-9', state: 'leased' },
      3_000,
    );
    expect(leased.get('job-9:job')?.state).toBe('done');
    // A non-terminal end for a job never seen stubs nothing.
    const unseen = applyProgressStreamEvent(
      emptyProgressSnapshots(),
      { type: 'job', job: 'job-10', state: 'leased' },
      1_000,
    );
    expect(unseen.size).toBe(0);
  });

  it('reads a cancelled job as cancelled even before any progress arrived', () => {
    const snapshots = applyProgressStreamEvent(
      emptyProgressSnapshots(),
      { type: 'job.cancelled', jobId: 'job-9', pool: 'heavy', kind: 'matte' },
      1_000,
    );
    expect(snapshots.get('job-9:matte')).toMatchObject({
      jobId: 'job-9',
      node: 'matte',
      state: 'cancelled',
    });
  });

  it('applies raw stream payloads in order through the text parser', () => {
    const snapshots = applyProgressStreamEvents(
      emptyProgressSnapshots(),
      [JSON.stringify(PROGRESS_EVENT), { type: 'job', job: 'job-1', state: 'failed' }],
      1_000,
    );
    expect(snapshots.get('job-1:captions')?.state).toBe('failed');
  });

  it('folds each payload once so elapsed advances between renders', () => {
    // First render sees the payload and stamps its arrival.
    const first = foldNewProgressPayloads(emptyProgressFoldState(), [PROGRESS_EVENT], 1_000);
    const firstSnapshot = first.snapshots.get('job-1:captions');
    expect(firstSnapshot?.startedAtMs).toBe(1_000);
    expect(firstSnapshot && elapsedSeconds(firstSnapshot, 1_000)).toBe(0);
    // A later tick render with the same payloads folds nothing,
    // so the start stamp stands and elapsed has advanced.
    const ticked = foldNewProgressPayloads(first, [PROGRESS_EVENT], 61_000);
    expect(ticked).toBe(first);
    const tickedSnapshot = ticked.snapshots.get('job-1:captions');
    expect(tickedSnapshot?.startedAtMs).toBe(1_000);
    expect(tickedSnapshot && elapsedSeconds(tickedSnapshot, 61_000)).toBe(60);
    // A payload appended later folds once with its own stamp and
    // keeps the first start.
    const appended = foldNewProgressPayloads(
      ticked,
      [PROGRESS_EVENT, { ...PROGRESS_EVENT, done: 240 }],
      11_000,
    );
    expect(appended.appliedCount).toBe(2);
    expect(appended.snapshots.get('job-1:captions')).toMatchObject({
      done: 240,
      startedAtMs: 1_000,
      updatedAtMs: 11_000,
    });
  });

  it('never mutates the input map', () => {
    const before = emptyProgressSnapshots();
    const event = parseProgressStreamEvent(PROGRESS_EVENT);
    if (event === undefined) {
      return;
    }
    applyProgressStreamEvent(before, event, 1_000);
    expect(before.size).toBe(0);
  });
});

describe('bar model and percent', () => {
  it('computes a clamped percent and null when the total is unknown', () => {
    expect(progressPercent(120, 480)).toBe(25);
    expect(progressPercent(600, 480)).toBe(100);
    expect(progressPercent(-5, 480)).toBe(0);
    expect(progressPercent(10, null)).toBeNull();
    expect(progressPercent(null, 480)).toBeNull();
    expect(progressPercent(10, 0)).toBeNull();
  });

  it('shows a determinate bar while running with a known total', () => {
    const snapshot: ProgressSnapshot = {
      key: 'job-1:captions',
      jobId: 'job-1',
      editId: 'edit-1',
      stationId: 'station-captions',
      node: 'render-layer',
      stage: 'rendering',
      layer: 'captions',
      state: 'running',
      done: 120,
      total: 480,
      unit: 'frames',
      rate: 30,
      etaSeconds: 12,
      startedAtMs: 1_000,
      updatedAtMs: 4_000,
    };
    expect(barModelFor(snapshot, 9_000)).toEqual({
      mode: 'determinate',
      percent: 25,
      elapsedSeconds: 8,
    });
    expect(elapsedSeconds(snapshot, 9_000)).toBe(8);
    expect(elapsedSeconds(snapshot, 500)).toBe(0);
  });

  it('shows an indeterminate bar with elapsed time while the total is unknown', () => {
    const model = barModelFor(
      {
        key: 'job-2:matte',
        jobId: 'job-2',
        editId: null,
        stationId: null,
        node: 'matte',
        stage: 'loading-model',
        layer: 'matte',
        state: 'running',
        done: null,
        total: null,
        unit: null,
        rate: null,
        etaSeconds: null,
        startedAtMs: 2_000,
        updatedAtMs: 2_000,
      },
      8_000,
    );
    expect(model).toEqual({ mode: 'indeterminate', percent: null, elapsedSeconds: 6 });
  });

  it('shows a finished job as a full determinate bar', () => {
    const model = barModelFor(
      {
        key: 'job-3:base',
        jobId: 'job-3',
        editId: null,
        stationId: null,
        node: 'base',
        stage: 'done',
        layer: 'base',
        state: 'done',
        done: null,
        total: null,
        unit: null,
        rate: null,
        etaSeconds: null,
        startedAtMs: 1_000,
        updatedAtMs: 3_000,
      },
      9_000,
    );
    expect(model.mode).toBe('determinate');
    expect(model.percent).toBe(100);
  });
});

describe('ordering and aggregation', () => {
  it('orders layers by the draft layer order, then first seen', () => {
    const snapshots = applyProgressStreamEvents(
      emptyProgressSnapshots(),
      [
        { ...PROGRESS_EVENT, layer: 'qa', node: 'qa' },
        { ...PROGRESS_EVENT, layer: 'captions' },
        { ...PROGRESS_EVENT, layer: 'base', node: 'base' },
        { ...PROGRESS_EVENT, layer: 'matte', node: 'matte' },
      ],
      1_000,
    );
    expect(orderedSnapshots(snapshots).map((snapshot) => snapshot.layer)).toEqual([
      'base',
      'matte',
      'captions',
      'qa',
    ]);
  });

  it('filters snapshots by job, edit and station', () => {
    const snapshots = applyProgressStreamEvents(
      emptyProgressSnapshots(),
      [
        PROGRESS_EVENT,
        { ...PROGRESS_EVENT, job: 'job-2', edit: 'edit-2', station: 'station-look' },
      ],
      1_000,
    );
    expect(orderedSnapshots(snapshots, { jobId: 'job-2' })).toHaveLength(1);
    expect(orderedSnapshots(snapshots, { editId: 'edit-1' })).toHaveLength(1);
    expect(orderedSnapshots(snapshots, { stationId: 'station-look' })).toHaveLength(1);
    expect(orderedSnapshots(snapshots, { stationId: 'missing' })).toHaveLength(0);
  });

  it('sums same-unit counts instead of averaging percents', () => {
    const snapshots = applyProgressStreamEvents(
      emptyProgressSnapshots(),
      [
        { ...PROGRESS_EVENT, done: 90, total: 100 },
        { ...PROGRESS_EVENT, layer: 'base', node: 'base', done: 10, total: 900 },
      ],
      1_000,
    );
    // Weighted sum is 100 of 1000 (10%); the mean of 90% and
    // about 1% would be about 45.6%, so this fails if the
    // weighted-sum rule is removed.
    expect(stationAggregate(snapshots, 'station-captions')).toMatchObject({
      state: 'running',
      percent: 10,
      done: 100,
      total: 1000,
      unit: 'frames',
    });
  });

  it('gives no aggregate percent while a snapshot runs without a total', () => {
    const finished: ProgressSnapshot = {
      key: 'job-1:captions',
      jobId: 'job-1',
      editId: 'edit-1',
      stationId: 'station-captions',
      node: 'render-layer',
      stage: 'rendering',
      layer: 'captions',
      state: 'done',
      done: 480,
      total: 480,
      unit: 'frames',
      rate: null,
      etaSeconds: null,
      startedAtMs: 1_000,
      updatedAtMs: 2_000,
    };
    const running: ProgressSnapshot = {
      ...finished,
      key: 'job-1:base',
      layer: 'base',
      node: 'base',
      state: 'running',
      done: null,
      total: null,
    };
    // One 100% snapshot plus one running indeterminate snapshot
    // must not render as a full (or mean) bar.
    expect(aggregateProgress([finished, running])).toMatchObject({
      state: 'running',
      percent: null,
      done: null,
      total: null,
    });
    // Mixed units with every snapshot determinate still average.
    const mixedUnits: ProgressSnapshot[] = [
      { ...finished, state: 'running', done: 50, total: 100, unit: 'frames' },
      { ...finished, key: 'job-2:base', jobId: 'job-2', done: 100, total: 200, unit: 'seconds' },
    ];
    expect(aggregateProgress(mixedUnits)).toMatchObject({
      percent: 50,
      done: null,
      total: null,
      unit: null,
    });
  });

  it('aggregates a station and an edit with state precedence and summed percent', () => {
    const snapshots = applyProgressStreamEvents(
      emptyProgressSnapshots(),
      [
        PROGRESS_EVENT,
        { ...PROGRESS_EVENT, layer: 'base', node: 'base', done: 480 },
        { ...PROGRESS_EVENT, job: 'job-2', edit: 'edit-2', station: 'station-look', done: 240 },
      ],
      1_000,
    );
    expect(stationAggregate(snapshots, 'station-captions')).toMatchObject({
      state: 'running',
      percent: 62.5,
      done: 600,
      total: 960,
      unit: 'frames',
      finishedCount: 1,
      totalCount: 2,
    });
    expect(editAggregate(snapshots, 'edit-2')).toMatchObject({ state: 'running', percent: 50 });
    expect(stationAggregate(snapshots, 'missing')).toBeNull();
    expect(aggregateProgress([])).toBeNull();
  });

  it('reports failed over running and done only when every snapshot finished', () => {
    const running = applyProgressStreamEvents(emptyProgressSnapshots(), [PROGRESS_EVENT], 1_000);
    const failed = applyProgressStreamEvent(
      running,
      { type: 'job', job: 'job-1', state: 'failed' },
      2_000,
    );
    expect(aggregateProgress(failed.values())?.state).toBe('failed');
    const done = applyProgressStreamEvent(
      running,
      { type: 'job', job: 'job-1', state: 'done' },
      2_000,
    );
    expect(aggregateProgress(done.values())).toMatchObject({ state: 'done', percent: 25 });
  });
});

describe('progress text', () => {
  const SNAPSHOT: ProgressSnapshot = {
    key: 'job-1:captions',
    jobId: 'job-1',
    editId: 'edit-1',
    stationId: 'station-captions',
    node: 'render-layer',
    stage: 'rendering',
    layer: 'captions',
    state: 'running',
    done: 120,
    total: 480,
    unit: 'frames',
    rate: 30,
    etaSeconds: 120,
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
  };

  it('writes done of total with its unit in both languages', () => {
    expect(doneOfTotalText(SNAPSHOT, 'en')).toBe('120 of 480 frames');
    expect(doneOfTotalText(SNAPSHOT, 'fa')).toBe('۱۲۰ از ۴۸۰ فریم');
    expect(doneOfTotalText({ ...SNAPSHOT, total: null }, 'en')).toBeNull();
  });

  it('writes ETA and elapsed through the shared duration words', () => {
    expect(etaText(SNAPSHOT, 'en')).toBe('about 2 minutes left');
    expect(elapsedText(SNAPSHOT, 'en', 61_000)).toBe('1 minute elapsed');
    expect(etaText({ ...SNAPSHOT, etaSeconds: null }, 'en')).toBeNull();
  });

  it('names known layers and leaves unknown server layers to the caller', () => {
    expect(layerLabelKey('captions')).toBe('progress.layer.captions');
    expect(layerLabelKey('sparks')).toBeNull();
    expect(layerLabelKey(null)).toBeNull();
  });
});

describe('progress catalogues', () => {
  it('carry the same keys in English and Persian with no dash characters', () => {
    expect(findMissingProgressKeys(progressEnglishMessages, progressPersianMessages)).toEqual([]);
    expect(findMissingProgressKeys(progressPersianMessages, progressEnglishMessages)).toEqual([]);
    expect(Object.keys(progressCatalogues.en).sort()).toEqual(
      Object.keys(progressEnglishMessages).sort(),
    );
    for (const text of Object.values(progressPersianMessages)) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
  });
});
