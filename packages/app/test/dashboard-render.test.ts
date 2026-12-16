import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DashboardPage } from '../src/dashboard/DashboardPage.js';
import * as dashboardModule from '../src/dashboard/index.js';
import type { DashboardApi } from '../src/dashboard/index.js';
import type { DashboardReport, EditMetric, MetricBucket } from '../src/dashboard/types.js';

/**
 * Server-rendered Dashboard page (task P13.09): the factory section 10
 * cards with honest empty values, weekly buckets per project and format,
 * per-station approval rows, agent usage per account, and Persian labels.
 */

const NOW = '2026-12-15T12:00:00.000Z';

const UNUSED_API: DashboardApi = {
  listMetrics: () => Promise.resolve(report()),
};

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
      runs: 2,
      tokensIn: 20,
      tokensOut: 4,
      seconds: 8,
      byAccount: [{ account: 'main', runs: 2, tokensIn: 20, tokensOut: 4, seconds: 8 }],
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
      byAccount: [{ account: 'main', runs: 12, tokensIn: 100, tokensOut: 20, seconds: 30 }],
    },
    ...overrides,
  };
}

/**
 * Builds one dashboard report for the render fixtures.
 *
 * @param overrides - Fields to change.
 * @returns The report.
 */
function report(overrides: Partial<DashboardReport> = {}): DashboardReport {
  return {
    generatedAt: NOW,
    edits: [
      editMetric({ approverActiveMinutes: 2 }),
      editMetric({
        editId: 'edit-2',
        approverActiveMinutes: 4,
        agentUsage: {
          runs: 3,
          tokensIn: 25,
          tokensOut: 5,
          seconds: 9,
          byAccount: [
            { account: 'main', runs: 2, tokensIn: 20, tokensOut: 4, seconds: 6 },
            { account: 'backup', runs: 1, tokensIn: 5, tokensOut: 1, seconds: 3 },
          ],
        },
      }),
    ],
    buckets: [
      metricBucket({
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
        editsCompleted: 2,
        averageUploadToFinalSeconds: 600,
      }),
      metricBucket({
        weekStart: '2026-12-14',
        editsCompleted: 4,
        averageUploadToFinalSeconds: 1200,
      }),
    ],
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
      byAccount: [{ account: 'main', runs: 12, tokensIn: 100, tokensOut: 20, seconds: 30 }],
    },
    legacyMetrics: {},
    ...overrides,
  };
}

describe('dashboard barrel', () => {
  it('exports the page and the pure helpers', () => {
    expect(dashboardModule.DashboardPage).toBe(DashboardPage);
    expect(typeof dashboardModule.createDashboardApiClient).toBe('function');
    expect(typeof dashboardModule.groupMetricBuckets).toBe('function');
  });
});

describe('DashboardPage render', () => {
  it('shows the factory section 10 cards, buckets per project and format, stations and accounts', () => {
    const html = renderToStaticMarkup(
      createElement(DashboardPage, {
        api: UNUSED_API,
        language: 'en',
        initialMetrics: report(),
        projectNames: { 'p-1': 'Launch series' },
        formatNames: { 'f-1': 'Demo reel' },
      }),
    );
    expect(html).toContain('data-testid="dashboard-page"');
    expect(html).toContain('Dashboard');
    expect(html).toContain('data-metric="approverMinutes"');
    expect(html).toContain('3 min');
    expect(html).toContain('data-metric="firstPass"');
    expect(html).toContain('67%');
    expect(html).toContain('data-metric="revisionRounds"');
    expect(html).toContain('0.7 rounds');
    expect(html).toContain('data-metric="reelsPerWeek"');
    expect(html).toContain('3 per week');
    expect(html).toContain('data-metric="uploadToFinal"');
    expect(html).toContain('17 minutes');
    expect(html).toContain('data-metric="openIssues"');
    expect(html).toContain('2');
    expect(html).toContain('data-metric="regressions"');
    expect(html).toContain('data-metric="failedRuns"');
    expect(html).toContain('5 per 100 runs');
    expect(html).toContain('data-metric="judgeAgreement"');
    expect(html).toContain('80%');
    expect(html).toContain('data-metric="agentUsage"');
    expect(html).toContain('12 runs, 120 tokens');
    expect(html).toContain('Launch series / Demo reel');
    expect(html).toContain('data-testid="metric-bucket"');
    expect(html).toContain('data-week="2026-12-07"');
    expect(html).toContain('data-testid="metric-station"');
    expect(html).toContain('Captions');
    expect(html).toContain('50%');
    expect(html).toContain('data-testid="metric-agent-account"');
    expect(html).toContain('main: 12 runs, 120 tokens');
    expect(html).toContain('data-testid="metric-edit-agent-usage"');
    expect(html).toContain('Agent usage per reel');
    expect(html).toContain('data-testid="metric-edit-agent-account"');
    expect(html).toContain('main: 2 runs, 24 tokens');
    expect(html).toContain('backup: 1 runs, 6 tokens');
    expect(html).toContain('data-testid="metric-bucket-agent-account"');
  });

  it('shows the empty value for a metric the API does not carry', () => {
    const html = renderToStaticMarkup(
      createElement(DashboardPage, {
        api: UNUSED_API,
        language: 'en',
        initialMetrics: report({ buckets: [], engineHealth: null, judgeAgreement: null }),
      }),
    );
    expect(html).toContain('data-metric="openIssues"');
    expect(html).toContain('Not reported');
  });

  it('renders the empty state when the report carries no edits and no buckets', () => {
    const html = renderToStaticMarkup(
      createElement(DashboardPage, {
        api: UNUSED_API,
        language: 'en',
        initialMetrics: report({ edits: [], buckets: [] }),
      }),
    );
    expect(html).toContain('data-testid="dashboard-empty"');
    expect(html).toContain('No metrics yet.');
  });

  it('renders Persian labels and localized values in the UI direction without dash characters', () => {
    const html = renderToStaticMarkup(
      createElement(DashboardPage, {
        api: UNUSED_API,
        language: 'fa',
        initialMetrics: report({
          edits: [
            editMetric({
              approverActiveMinutes: 12,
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
          ],
          buckets: [metricBucket()],
        }),
      }),
    );
    expect(html).toContain('داشبورد');
    expect(html).toContain('دقیقه');
    expect(html).toContain('نرخ تأیید در گذر اول');
    expect(html).toContain('<p class="dashboard-value">۱۲ دقیقه</p>');
    expect(html).toContain('<p class="dashboard-value">۱۲ اجرا، ۱۲۰ نشانه</p>');
    expect(html).not.toContain('dir="ltr"');
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
  });
});
