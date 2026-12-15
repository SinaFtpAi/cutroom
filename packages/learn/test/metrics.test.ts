import { describe, expect, it } from 'vitest';

import {
  METRIC_IDLE_GAP_MS,
  computeMetrics,
  mergeActiveIntervals,
  weekStartOf,
} from '../src/metrics/index.js';
import { seededDataset } from './metrics-fixtures.js';

/** Fixed report clock so generatedAt stays deterministic. */
const NOW = new Date('2026-12-15T12:00:00.000Z');

describe('metric time helpers (P13.07)', () => {
  it('cuts idle gaps over two minutes and bridges gaps at or under it', () => {
    expect(METRIC_IDLE_GAP_MS).toBe(120_000);
    const bridged = mergeActiveIntervals([
      { startMs: 0, endMs: 60_000 },
      { startMs: 180_000, endMs: 240_000 },
    ]);
    expect(bridged).toEqual([{ startMs: 0, endMs: 240_000 }]);

    const cut = mergeActiveIntervals([
      { startMs: 0, endMs: 60_000 },
      { startMs: 180_001, endMs: 240_000 },
    ]);
    expect(cut).toEqual([
      { startMs: 0, endMs: 60_000 },
      { startMs: 180_001, endMs: 240_000 },
    ]);
  });

  it('merges overlapping intervals once and drops empty or reversed ones', () => {
    expect(
      mergeActiveIntervals([
        { startMs: 100, endMs: 200 },
        { startMs: 150, endMs: 300 },
        { startMs: 250, endMs: 260 },
        { startMs: 500, endMs: 500 },
        { startMs: 700, endMs: 600 },
      ]),
    ).toEqual([{ startMs: 100, endMs: 300 }]);
  });

  it('buckets by the Monday UTC start of the ISO week', () => {
    expect(weekStartOf('2026-12-07T09:00:00.000Z')).toBe('2026-12-07');
    expect(weekStartOf('2026-12-13T23:59:59.000Z')).toBe('2026-12-07');
    expect(weekStartOf('2026-12-14T00:00:00.000Z')).toBe('2026-12-14');
    expect(weekStartOf('2027-01-01T00:00:00.000Z')).toBe('2026-12-28');
  });
});

describe('factory metrics hand counts (P13.07)', () => {
  it('matches hand counts for approver active minutes per edit and week', () => {
    const report = computeMetrics(seededDataset(), { now: NOW });
    const e1 = report.edits.find((edit) => edit.editId === 'e1');
    const e2 = report.edits.find((edit) => edit.editId === 'e2');
    const e3 = report.edits.find((edit) => edit.editId === 'e3');
    // e1: u1 (4 min merged + 1 min after a 2.5 min gap) + u2 (1 min) = 6 min.
    expect(e1).toMatchObject({ approverActiveSeconds: 360, approverActiveMinutes: 6 });
    expect(e2).toMatchObject({ approverActiveSeconds: 90, approverActiveMinutes: 1.5 });
    // e3: two-minute hold split across the Sunday/Monday boundary.
    expect(e3).toMatchObject({ approverActiveSeconds: 120, approverActiveMinutes: 2 });

    const p1f1w1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p1' && bucket.formatId === 'f1',
    );
    expect(p1f1w1?.approverActiveSeconds).toBe(360);
    expect(p1f1w1?.approverActiveMinutes).toBe(6);
    const p2f1w1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p2' && bucket.formatId === 'f1',
    );
    const p2f1w2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' && bucket.projectId === 'p2' && bucket.formatId === 'f1',
    );
    expect(p2f1w1?.approverActiveSeconds).toBe(60);
    expect(p2f1w2?.approverActiveSeconds).toBe(60);
  });

  it('matches hand counts for first-pass approval and revision rounds per station and format', () => {
    const report = computeMetrics(seededDataset(), { now: NOW });
    const week1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p1' && bucket.formatId === 'f1',
    );
    expect(week1?.stations).toEqual([
      {
        station: 'captions',
        approvals: 1,
        firstPassApprovals: 0,
        firstPassApprovalRate: 0,
        revisionRounds: 1,
        averageRevisionRounds: 1,
      },
      {
        station: 'final',
        approvals: 1,
        firstPassApprovals: 0,
        firstPassApprovalRate: 0,
        revisionRounds: 2,
        averageRevisionRounds: 2,
      },
      {
        station: 'look',
        approvals: 1,
        firstPassApprovals: 1,
        firstPassApprovalRate: 1,
        revisionRounds: 0,
        averageRevisionRounds: 0,
      },
    ]);

    const week2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' && bucket.projectId === 'p1' && bucket.formatId === 'f2',
    );
    expect(week2?.stations).toEqual([
      {
        station: 'captions',
        approvals: 1,
        firstPassApprovals: 1,
        firstPassApprovalRate: 1,
        revisionRounds: 0,
        averageRevisionRounds: 0,
      },
      {
        station: 'final',
        approvals: 1,
        firstPassApprovals: 1,
        firstPassApprovalRate: 1,
        revisionRounds: 0,
        averageRevisionRounds: 0,
      },
    ]);
  });

  it('matches hand counts for throughput and upload-to-final time', () => {
    const report = computeMetrics(seededDataset(), { now: NOW });
    const e1 = report.edits.find((edit) => edit.editId === 'e1');
    const e2 = report.edits.find((edit) => edit.editId === 'e2');
    const e3 = report.edits.find((edit) => edit.editId === 'e3');
    expect(e1).toMatchObject({
      uploadToFinalSeconds: 8640,
      finalApprovedAt: '2026-12-07T10:29:00.000Z',
    });
    // e2 starts at its first non-failed upload (08:30) not the failed 07:00 one.
    expect(e2).toMatchObject({
      uploadToFinalSeconds: 4800,
      finalApprovedAt: '2026-12-14T09:50:00.000Z',
    });
    expect(e3).toMatchObject({ uploadToFinalSeconds: null, finalApprovedAt: null });

    const week1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p1' && bucket.formatId === 'f1',
    );
    const week2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' && bucket.projectId === 'p1' && bucket.formatId === 'f2',
    );
    const p2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p2' && bucket.formatId === 'f1',
    );
    expect(week1).toMatchObject({ editsCompleted: 1, averageUploadToFinalSeconds: 8640 });
    expect(week2).toMatchObject({ editsCompleted: 1, averageUploadToFinalSeconds: 4800 });
    expect(p2).toMatchObject({ editsCompleted: 0, averageUploadToFinalSeconds: null });
  });
});
