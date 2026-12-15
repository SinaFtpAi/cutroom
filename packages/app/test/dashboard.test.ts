import { describe, expect, it } from 'vitest';

import type { FetchLike } from '../src/api/client.js';
import { createDashboardApiClient } from '../src/dashboard/api.js';
import {
  averageApproverMinutes,
  averageRevisionRounds,
  averageUploadToFinalSeconds,
  firstPassRate,
  groupMetricBuckets,
  reelsPerWeek,
} from '../src/dashboard/dashboard.js';
import {
  dashboardEnglishMessages,
  dashboardPersianMessages,
  findMissingDashboardKeys,
} from '../src/dashboard/messages.js';
import type { DashboardReport, EditMetric, MetricBucket } from '../src/dashboard/types.js';

/**
 * Dashboard data rules (task P13.09): the tolerant metrics API client
 * for the rich `GET /api/metrics` report and the older named-number
 * reply, the per-edit and per-week aggregates the cards show, grouping
 * by project and format, and both message catalogues.
 */

const NOW = '2026-12-15T12:00:00.000Z';

/**
 * Builds one per-edit metric row.
 *
 * @param overrides - Fields to change.
 * @returns The edit metric.
 */
function editMetric(overrides: Partial<EditMetric> = {}): EditMetric {
  return {
    editId: 'edit-1',
    projectId: 'p-1',
    formatId: 'f-1',
    createdAt: '2026-12-07T08:00:00.000Z',
    approverActiveSeconds: 120,
    approverActiveMinutes: 2,
    uploadToFinalSeconds: 3600,
    finalApprovedAt: '2026-12-07T09:30:00.000Z',
    agentUsage: {
      runs: 1,
      tokensIn: 10,
      tokensOut: 2,
      seconds: 4,
      byAccount: [],
    },
    ...overrides,
  };
}

/**
 * Builds one weekly metric bucket.
 *
 * @param overrides - Fields to change.
 * @returns The bucket.
 */
function metricBucket(overrides: Partial<MetricBucket> = {}): MetricBucket {
  return {
    weekStart: '2026-12-07',
    projectId: 'p-1',
    formatId: 'f-1',
    approverActiveSeconds: 240,
    approverActiveMinutes: 4,
    stations: [
      {
        station: 'captions',
        approvals: 2,
        firstPassApprovals: 1,
        firstPassApprovalRate: 0.5,
        revisionRounds: 1,
        averageRevisionRounds: 0.5,
      },
    ],
    editsCompleted: 2,
    averageUploadToFinalSeconds: 600,
    engineHealth: {
      openIssues: 2,
      regressions: 1,
      runs: 20,
      failedRuns: 1,
      failedRunsPer100Runs: 5,
    },
    judgeAgreement: { total: 5, agreed: 4, disagreed: 1, rate: 0.8 },
    agentUsage: {
      runs: 12,
      tokensIn: 100,
      tokensOut: 20,
      seconds: 30,
      byAccount: [
        { account: 'main', runs: 12, tokensIn: 100, tokensOut: 20, seconds: 30 },
      ],
    },
    ...overrides,
  };
}

/**
 * Builds one dashboard report.
 *
 * @param overrides - Fields to change.
 * @returns The report.
 */
function dashboardReport(overrides: Partial<DashboardReport> = {}): DashboardReport {
  return {
    generatedAt: NOW,
    edits: [editMetric()],
    buckets: [metricBucket()],
    engineHealth: {
      openIssues: 2,
      regressions: 1,
      runs: 20,
      failedRuns: 1,
      failedRunsPer100Runs: 5,
    },
    judgeAgreement: { total: 5, agreed: 4, disagreed: 1, rate: 0.8 },
    agentUsage: {
      runs: 12,
      tokensIn: 100,
      tokensOut: 20,
      seconds: 30,
      byAccount: [
        { account: 'main', runs: 12, tokensIn: 100, tokensOut: 20, seconds: 30 },
      ],
    },
    legacyMetrics: {},
    ...overrides,
  };
}

/**
 * One envelope JSON body as the server returns it.
 *
 * @param result - The result value.
 * @returns The JSON text.
 */
function envelopeJson(result: unknown): string {
  return JSON.stringify({
    ok: true,
    command: 'metrics',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  });
}

/**
 * A fake fetch recording calls and answering one JSON body.
 *
 * @param bodyFor - Builds the reply JSON for a call.
 * @returns The fake fetch and the recorded calls.
 */
function fakeFetch(
  bodyFor: (call: { url: string; method: string; body: string | undefined }) => string,
): {
  fetchFn: FetchLike;
  calls: { url: string; method: string; body: string | undefined }[];
} {
  const calls: { url: string; method: string; body: string | undefined }[] = [];
  const fetchFn: FetchLike = (url, init) => {
    const call = { url, method: init?.method ?? 'GET', body: init?.body };
    calls.push(call);
    const body = bodyFor(call);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(JSON.parse(body) as unknown),
      text: () => Promise.resolve(body),
    });
  };
  return { fetchFn, calls };
}

describe('dashboard API client', () => {
  it('reads the rich metrics report from the frozen route', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        generatedAt: NOW,
        edits: [editMetric()],
        buckets: [metricBucket()],
        engineHealth: {
          openIssues: 2,
          regressions: 1,
          runs: 20,
          failedRuns: 1,
          failedRunsPer100Runs: 5,
        },
        judgeAgreement: { total: 5, agreed: 4, disagreed: 1, rate: 0.8 },
        agentUsage: {
          runs: 12,
          tokensIn: 100,
          tokensOut: 20,
          seconds: 30,
          byAccount: [
            { account: 'main', runs: 12, tokensIn: 100, tokensOut: 20, seconds: 30 },
          ],
        },
      }),
    );
    const client = createDashboardApiClient({ baseUrl: '', fetchFn });
    const report = await client.listMetrics();
    expect(calls[0]?.url).toBe('/api/metrics');
    expect(calls[0]?.method).toBe('GET');
    expect(report.edits).toHaveLength(1);
    expect(report.buckets).toHaveLength(1);
    expect(report.buckets[0]?.stations[0]).toMatchObject({
      station: 'captions',
      firstPassApprovals: 1,
      revisionRounds: 1,
    });
    expect(report.engineHealth?.regressions).toBe(1);
    expect(report.judgeAgreement?.rate).toBe(0.8);
    expect(report.agentUsage?.byAccount[0]?.account).toBe('main');
  });

  it('keeps the older named-number reply as legacy metrics with empty report arrays', async () => {
    const { fetchFn } = fakeFetch(() => envelopeJson({ metrics: { editsPerWeek: 3 } }));
    const client = createDashboardApiClient({ baseUrl: '', fetchFn });
    const report = await client.listMetrics();
    expect(report).toMatchObject({
      generatedAt: null,
      edits: [],
      buckets: [],
      engineHealth: null,
      judgeAgreement: null,
      agentUsage: null,
      legacyMetrics: { editsPerWeek: 3 },
    });
  });
});

describe('dashboard aggregates', () => {
  it('averages approver minutes over edits and leaves an empty report null', () => {
    expect(
      averageApproverMinutes(
        dashboardReport({
          edits: [
            editMetric({ approverActiveMinutes: 2 }),
            editMetric({ id: 'edit-2', approverActiveMinutes: 4 }),
          ],
        }),
      ),
    ).toBe(3);
    expect(averageApproverMinutes(dashboardReport({ edits: [] }))).toBe(null);
  });

  it('computes first-pass rate, revision rounds and upload-to-final from every bucket', () => {
    const report = dashboardReport({
      buckets: [
        metricBucket({
          weekStart: '2026-12-01',
          editsCompleted: 2,
          averageUploadToFinalSeconds: 600,
          stations: [
            {
              station: 'captions',
              approvals: 2,
              firstPassApprovals: 1,
              firstPassApprovalRate: 0.5,
              revisionRounds: 2,
              averageRevisionRounds: 1,
            },
            {
              station: 'takes',
              approvals: 1,
              firstPassApprovals: 1,
              firstPassApprovalRate: 1,
              revisionRounds: 0,
              averageRevisionRounds: 0,
            },
          ],
        }),
        metricBucket({
          weekStart: '2026-12-08',
          editsCompleted: 4,
          averageUploadToFinalSeconds: 1200,
        }),
      ],
    });
    expect(firstPassRate(report)).toBeCloseTo(2 / 3);
    expect(averageRevisionRounds(report)).toBeCloseTo(2 / 3);
    expect(reelsPerWeek(report)).toBe(3);
    expect(averageUploadToFinalSeconds(report)).toBe(1000);
  });

  it('groups buckets by project and format with newest weeks first', () => {
    const report = dashboardReport({
      buckets: [
        metricBucket({ formatId: 'f-2', weekStart: '2026-12-01' }),
        metricBucket({ formatId: 'f-1', weekStart: '2026-12-01' }),
        metricBucket({ formatId: 'f-1', weekStart: '2026-12-08' }),
      ],
    });
    const groups = groupMetricBuckets(report);
    expect(groups.map((group) => `${group.projectId}/${group.formatId}`)).toEqual([
      'p-1/f-1',
      'p-1/f-2',
    ]);
    expect(groups[0]?.buckets.map((bucket) => bucket.weekStart)).toEqual([
      '2026-12-08',
      '2026-12-01',
    ]);
  });
});

describe('dashboard message catalogues', () => {
  it('carry the same keys in English and Persian with no dash characters', () => {
    expect(findMissingDashboardKeys(dashboardEnglishMessages, dashboardPersianMessages)).toEqual(
      [],
    );
    for (const text of Object.values(dashboardPersianMessages)) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toContain('\u2013');
    }
  });
});
