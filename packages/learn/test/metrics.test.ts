import { describe, expect, it } from 'vitest';

import {
  METRIC_IDLE_GAP_MS,
  MetricsService,
  InMemoryMetricsSource,
  computeMetrics,
  emptyMetricsDataset,
  mergeActiveIntervals,
  weekStartOf,
} from '../src/metrics/index.js';
import type { MetricsDataset } from '../src/metrics/index.js';

/** Fixed report clock so generatedAt stays deterministic. */
const NOW = new Date('2026-12-15T12:00:00.000Z');

/**
 * Builds the seeded dataset the hand counts in this file are taken from:
 * two projects, two formats, three edits across two weeks, holds with
 * bridged and cut idle gaps, station revision rounds, runs, issues,
 * judge scores and agent runs.
 *
 * @returns The complete seeded dataset.
 */
function seededDataset(): MetricsDataset {
  return {
    edits: [
      { id: 'e1', projectId: 'p1', formatId: 'f1', createdAt: '2026-12-07T08:00:00.000Z' },
      { id: 'e2', projectId: 'p1', formatId: 'f2', createdAt: '2026-12-14T08:00:00.000Z' },
      { id: 'e3', projectId: 'p2', formatId: 'f1', createdAt: '2026-12-07T12:00:00.000Z' },
    ],
    stations: [
      { id: 's1-look', editId: 'e1', name: 'look', ordinal: 0, state: 'approved' },
      { id: 's1-captions', editId: 'e1', name: 'captions', ordinal: 1, state: 'approved' },
      { id: 's1-final', editId: 'e1', name: 'final', ordinal: 2, state: 'approved' },
      { id: 's2-captions', editId: 'e2', name: 'captions', ordinal: 0, state: 'approved' },
      { id: 's2-final', editId: 'e2', name: 'final', ordinal: 1, state: 'approved' },
      { id: 's3-final', editId: 'e3', name: 'final', ordinal: 0, state: 'awaiting-approval' },
    ],
    stationEvents: [
      { stationId: 's1-look', event: 'approve', at: '2026-12-07T09:47:00.000Z' },
      { stationId: 's1-captions', event: 'request-changes', at: '2026-12-07T09:49:00.000Z' },
      { stationId: 's1-captions', event: 'approve', at: '2026-12-07T09:52:00.000Z' },
      { stationId: 's1-final', event: 'direct-change', at: '2026-12-07T09:59:00.000Z' },
      { stationId: 's1-final', event: 'redo', at: '2026-12-07T10:05:00.000Z' },
      { stationId: 's1-final', event: 'approve', at: '2026-12-07T10:29:00.000Z' },
      { stationId: 's2-captions', event: 'approve', at: '2026-12-14T09:20:00.000Z' },
      { stationId: 's2-final', event: 'approve', at: '2026-12-14T09:50:00.000Z' },
    ],
    holds: [
      // u1 on e1: two holds bridged over a 60 s gap, one overlapping hold
      // inside the merge, then a 2.5 min gap cut into a separate span.
      {
        stationId: 's1-look',
        userId: 'u1',
        acquiredAt: '2026-12-07T10:00:00.000Z',
        endedAt: '2026-12-07T10:02:00.000Z',
      },
      {
        stationId: 's1-captions',
        userId: 'u1',
        acquiredAt: '2026-12-07T10:03:00.000Z',
        endedAt: '2026-12-07T10:04:00.000Z',
      },
      {
        stationId: 's1-captions',
        userId: 'u1',
        acquiredAt: '2026-12-07T10:03:30.000Z',
        endedAt: '2026-12-07T10:03:45.000Z',
      },
      {
        stationId: 's1-final',
        userId: 'u1',
        acquiredAt: '2026-12-07T10:06:30.000Z',
        endedAt: '2026-12-07T10:07:30.000Z',
      },
      // A second approver on the same edit counts separately (person minutes).
      {
        stationId: 's1-final',
        userId: 'u2',
        acquiredAt: '2026-12-07T10:00:00.000Z',
        endedAt: '2026-12-07T10:01:00.000Z',
      },
      {
        stationId: 's2-captions',
        userId: 'u1',
        acquiredAt: '2026-12-14T09:00:00.000Z',
        endedAt: '2026-12-14T09:01:30.000Z',
      },
      // Spans the Sunday-to-Monday week boundary: one minute in each week.
      {
        stationId: 's3-final',
        userId: 'u1',
        acquiredAt: '2026-12-13T23:59:00.000Z',
        endedAt: '2026-12-14T00:01:00.000Z',
      },
    ],
    uploads: [
      { editId: 'e1', state: 'complete', createdAt: '2026-12-07T08:05:00.000Z' },
      { editId: 'e1', state: 'complete', createdAt: '2026-12-07T08:10:00.000Z' },
      // A failed upload must not start the clock for e2.
      { editId: 'e2', state: 'failed', createdAt: '2026-12-14T07:00:00.000Z' },
      { editId: 'e2', state: 'complete', createdAt: '2026-12-14T08:30:00.000Z' },
    ],
    issues: [
      { id: 'i-open', state: 'open', lastSeen: '2026-12-08T10:00:00.000Z' },
      { id: 'i-fix', state: 'fix', lastSeen: '2026-12-09T10:00:00.000Z' },
      { id: 'i-needs', state: 'needs-info', lastSeen: '2026-12-15T10:00:00.000Z' },
      { id: 'i-reg', state: 'regressed', lastSeen: '2026-12-10T10:00:00.000Z' },
      { id: 'i-fixed', state: 'fixed', lastSeen: '2026-12-10T10:00:00.000Z' },
      { id: 'i-wont', state: 'wontfix', lastSeen: '2026-12-10T10:00:00.000Z' },
      { id: 'i-dup', state: 'duplicate', lastSeen: '2026-12-10T10:00:00.000Z' },
      { id: 'i-unlinked', state: 'open', lastSeen: '2026-12-10T10:00:00.000Z' },
    ],
    issueEvents: [
      { issueId: 'i-open', editId: 'e1', at: '2026-12-08T09:00:00.000Z' },
      { issueId: 'i-fix', editId: 'e1', at: '2026-12-09T09:00:00.000Z' },
      { issueId: 'i-needs', editId: 'e2', at: '2026-12-15T09:00:00.000Z' },
      { issueId: 'i-reg', editId: 'e1', at: '2026-12-10T09:00:00.000Z' },
      { issueId: 'i-fixed', editId: 'e1', at: '2026-12-10T09:00:00.000Z' },
      { issueId: 'i-wont', editId: 'e1', at: '2026-12-10T09:00:00.000Z' },
      { issueId: 'i-dup', editId: 'e1', at: '2026-12-10T09:00:00.000Z' },
      // The latest event linking i-open moves it to e2's week and format? No:
      // keep one event so the bucket attribution is unambiguous.
    ],
    judgeScores: [
      {
        stationId: 's1-look',
        agreedWithApprover: true,
        createdAt: '2026-12-07T09:47:00.000Z',
      },
      {
        stationId: 's1-captions',
        agreedWithApprover: false,
        createdAt: '2026-12-07T09:52:00.000Z',
      },
      {
        stationId: 's1-final',
        agreedWithApprover: null,
        createdAt: '2026-12-07T10:29:00.000Z',
      },
      {
        stationId: 's2-captions',
        agreedWithApprover: true,
        createdAt: '2026-12-14T09:20:00.000Z',
      },
    ],
    agentRuns: [
      {
        jobId: 'j1',
        stationId: 's1-look',
        account: 'acc-a',
        tokensIn: 100,
        tokensOut: 20,
        seconds: 5,
        createdAt: '2026-12-07T09:30:00.000Z',
      },
      {
        jobId: 'j2',
        stationId: 's1-captions',
        account: 'acc-a',
        tokensIn: 50,
        tokensOut: 10,
        seconds: 3,
        createdAt: '2026-12-07T09:40:00.000Z',
      },
      {
        jobId: 'j3',
        stationId: 's2-final',
        account: 'acc-b',
        tokensIn: 200,
        tokensOut: null,
        seconds: null,
        createdAt: '2026-12-14T09:40:00.000Z',
      },
      // Job-linked fallback edit lookup.
      {
        jobId: 'j1',
        stationId: null,
        account: 'acc-b',
        tokensIn: 10,
        tokensOut: 5,
        seconds: 1,
        createdAt: '2026-12-07T10:00:00.000Z',
      },
      // Unresolved edit: counts globally, never in an edit or bucket.
      {
        jobId: 'j-orphan',
        stationId: null,
        account: 'acc-c',
        tokensIn: 7,
        tokensOut: 3,
        seconds: 2,
        createdAt: '2026-12-07T10:05:00.000Z',
      },
    ],
    jobs: [
      { id: 'j1', editId: 'e1', state: 'failed' },
      { id: 'j2', editId: 'e1', state: 'done' },
      { id: 'j3', editId: 'e2', state: 'done' },
      { id: 'j4', editId: 'e2', state: 'cancelled' },
    ],
    runs: [
      { id: 'r1', editId: 'e1', jobId: 'j1', startedAt: '2026-12-07T11:00:00.000Z' },
      { id: 'r2', editId: 'e1', jobId: 'j2', startedAt: '2026-12-07T11:10:00.000Z' },
      { id: 'r3', editId: 'e1', jobId: 'j2', startedAt: '2026-12-07T11:20:00.000Z' },
      { id: 'r4', editId: 'e2', jobId: 'j3', startedAt: '2026-12-14T10:00:00.000Z' },
      { id: 'r5', editId: 'e2', jobId: 'j4', startedAt: '2026-12-14T10:10:00.000Z' },
    ],
    runNodes: [{ runId: 'r3', status: 'failed' }],
  };
}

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

describe('factory metrics (P13.07)', () => {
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
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f1',
    );
    expect(p1f1w1?.approverActiveSeconds).toBe(360);
    expect(p1f1w1?.approverActiveMinutes).toBe(6);
    const p2f1w1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p2' &&
        bucket.formatId === 'f1',
    );
    const p2f1w2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' &&
        bucket.projectId === 'p2' &&
        bucket.formatId === 'f1',
    );
    expect(p2f1w1?.approverActiveSeconds).toBe(60);
    expect(p2f1w2?.approverActiveSeconds).toBe(60);
  });

  it('matches hand counts for first-pass approval and revision rounds per station and format', () => {
    const report = computeMetrics(seededDataset(), { now: NOW });
    const week1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f1',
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
        bucket.weekStart === '2026-12-14' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f2',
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
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f1',
    );
    const week2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f2',
    );
    const p2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p2' &&
        bucket.formatId === 'f1',
    );
    expect(week1).toMatchObject({ editsCompleted: 1, averageUploadToFinalSeconds: 8640 });
    expect(week2).toMatchObject({ editsCompleted: 1, averageUploadToFinalSeconds: 4800 });
    expect(p2).toMatchObject({ editsCompleted: 0, averageUploadToFinalSeconds: null });
  });

  it('matches hand counts for engine health globally and per bucket', () => {
    const report = computeMetrics(seededDataset(), { now: NOW });
    expect(report.engineHealth).toEqual({
      openIssues: 5,
      regressions: 1,
      runs: 5,
      failedRuns: 2,
      failedRunsPer100Runs: 40,
    });
    const week1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f1',
    );
    expect(week1?.engineHealth).toMatchObject({
      openIssues: 3,
      regressions: 1,
      runs: 3,
      failedRuns: 2,
    });
    expect(week1?.engineHealth.failedRunsPer100Runs).toBeCloseTo(66.6667, 3);

    const week2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f2',
    );
    expect(week2?.engineHealth).toEqual({
      openIssues: 1,
      regressions: 0,
      runs: 2,
      failedRuns: 0,
      failedRunsPer100Runs: 0,
    });

    const p2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p2' &&
        bucket.formatId === 'f1',
    );
    expect(p2?.engineHealth.failedRunsPer100Runs).toBeNull();
  });

  it('matches hand counts for judge agreement globally and per bucket', () => {
    const report = computeMetrics(seededDataset(), { now: NOW });
    expect(report.judgeAgreement).toEqual({
      total: 3,
      agreed: 2,
      disagreed: 1,
      rate: 2 / 3,
    });
    const week1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f1',
    );
    const week2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f2',
    );
    expect(week1?.judgeAgreement).toEqual({
      total: 2,
      agreed: 1,
      disagreed: 1,
      rate: 0.5,
    });
    expect(week2?.judgeAgreement).toEqual({
      total: 1,
      agreed: 1,
      disagreed: 0,
      rate: 1,
    });
  });

  it('matches hand counts for agent usage per edit, account, bucket and global', () => {
    const report = computeMetrics(seededDataset(), { now: NOW });
    const e1 = report.edits.find((edit) => edit.editId === 'e1');
    const e2 = report.edits.find((edit) => edit.editId === 'e2');
    expect(e1?.agentUsage).toEqual({
      runs: 3,
      tokensIn: 160,
      tokensOut: 35,
      seconds: 9,
      byAccount: [
        { account: 'acc-a', runs: 2, tokensIn: 150, tokensOut: 30, seconds: 8 },
        { account: 'acc-b', runs: 1, tokensIn: 10, tokensOut: 5, seconds: 1 },
      ],
    });
    // Null token and second fields count as zero, never NaN.
    expect(e2?.agentUsage).toEqual({
      runs: 1,
      tokensIn: 200,
      tokensOut: 0,
      seconds: 0,
      byAccount: [{ account: 'acc-b', runs: 1, tokensIn: 200, tokensOut: 0, seconds: 0 }],
    });
    // Unresolved runs count globally, not on an edit or a bucket.
    expect(report.agentUsage).toEqual({
      runs: 5,
      tokensIn: 367,
      tokensOut: 38,
      seconds: 11,
      byAccount: [
        { account: 'acc-a', runs: 2, tokensIn: 150, tokensOut: 30, seconds: 8 },
        { account: 'acc-b', runs: 2, tokensIn: 210, tokensOut: 5, seconds: 1 },
        { account: 'acc-c', runs: 1, tokensIn: 7, tokensOut: 3, seconds: 2 },
      ],
    });
    const week1 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-07' &&
        bucket.projectId === 'p1' &&
        bucket.formatId === 'f1',
    );
    expect(week1?.agentUsage).toEqual({
      runs: 3,
      tokensIn: 160,
      tokensOut: 35,
      seconds: 9,
      byAccount: [
        { account: 'acc-a', runs: 2, tokensIn: 150, tokensOut: 30, seconds: 8 },
        { account: 'acc-b', runs: 1, tokensIn: 10, tokensOut: 5, seconds: 1 },
      ],
    });
  });

  it('returns a deterministic empty report for an empty dataset', () => {
    const report = computeMetrics(emptyMetricsDataset(), { now: NOW });
    expect(report).toEqual({
      generatedAt: NOW.toISOString(),
      edits: [],
      buckets: [],
      engineHealth: {
        openIssues: 0,
        regressions: 0,
        runs: 0,
        failedRuns: 0,
        failedRunsPer100Runs: null,
      },
      judgeAgreement: { total: 0, agreed: 0, disagreed: 0, rate: null },
      agentUsage: { runs: 0, tokensIn: 0, tokensOut: 0, seconds: 0, byAccount: [] },
    });
  });

  it('serves the report from an injected source and copies its dataset', async () => {
    const source = new InMemoryMetricsSource(seededDataset());
    const loaded = await source.load();
    loaded.edits.push({
      id: 'mutated',
      projectId: 'p1',
      formatId: 'f1',
      createdAt: '2026-12-07T08:00:00.000Z',
    });
    const service = new MetricsService({ source, now: () => NOW });
    const report = await service.report();
    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.edits.map((edit) => edit.editId)).toEqual(['e1', 'e2', 'e3']);
  });
});
