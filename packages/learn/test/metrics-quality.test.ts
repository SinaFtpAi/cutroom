import { describe, expect, it } from 'vitest';

import {
  InMemoryMetricsSource,
  MetricsService,
  computeMetrics,
  emptyMetricsDataset,
} from '../src/metrics/index.js';
import { seededDataset } from './metrics-fixtures.js';

/** Fixed report clock so generatedAt stays deterministic. */
const NOW = new Date('2026-12-15T12:00:00.000Z');

describe('factory quality metrics hand counts (P13.07)', () => {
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
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p1' && bucket.formatId === 'f1',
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
        bucket.weekStart === '2026-12-14' && bucket.projectId === 'p1' && bucket.formatId === 'f2',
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
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p2' && bucket.formatId === 'f1',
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
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p1' && bucket.formatId === 'f1',
    );
    const week2 = report.buckets.find(
      (bucket) =>
        bucket.weekStart === '2026-12-14' && bucket.projectId === 'p1' && bucket.formatId === 'f2',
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
        bucket.weekStart === '2026-12-07' && bucket.projectId === 'p1' && bucket.formatId === 'f1',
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
