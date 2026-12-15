import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Issues, proposals and dashboard journeys (task P13.09): a seeded fake
 * server answers the frozen routes, then an owner records an issue
 * verdict, flags a player frame, rejects a proposal with a reason, and
 * reads the dashboard cards and weekly groups. A non-owner reads the
 * proposal card without a decision form. The API is intercepted at the
 * network layer because the P13 server routes still answer the narrow
 * row shapes (open question in the task report).
 */

const ISSUE_FINGERPRINT = 'c'.repeat(64);
const NEAR_FINGERPRINT = 'd'.repeat(64);
const STILL_SHA = 'a'.repeat(64);
const NOW = '2026-12-15T12:00:00.000Z';

/**
 * One envelope body as the server returns it.
 *
 * @param result - The envelope result value.
 * @returns The JSON text.
 */
function envelope(result: unknown): string {
  return JSON.stringify({
    ok: true,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  });
}

/**
 * One seeded issue as the fake server stores it.
 */
interface FakeIssue {
  id: string;
  fingerprint: string;
  title: string;
  state: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  events: {
    id: string;
    source: string;
    kind: string;
    text: string;
    editId: string;
    frame: number;
    stillMedia: string;
    at: string;
  }[];
  nearDuplicates: { fingerprint: string; ratio: number }[];
}

/**
 * The state of the fake server across one journey.
 */
interface FakeBackend {
  issues: FakeIssue[];
  proposals: Record<string, unknown>[];
  issueVerdicts: Record<string, unknown>[];
  flagBodies: Record<string, unknown>[];
  proposalDecisions: Record<string, unknown>[];
}

/**
 * Installs the stateful fake API on one page.
 *
 * @param page - The page to intercept.
 * @returns The backend state.
 */
async function installFakeApi(page: Page): Promise<FakeBackend> {
  const backend: FakeBackend = {
    issues: [
      {
        id: 'iss-1',
        fingerprint: ISSUE_FINGERPRINT,
        title: 'Matte missed at night',
        state: 'regressed',
        count: 14,
        firstSeen: '2026-12-01T10:00:00.000Z',
        lastSeen: '2026-12-03T10:00:00.000Z',
        events: [
          {
            id: 'ev-1',
            source: 'person',
            kind: 'wrong',
            text: 'The matte missed the shoulder.',
            editId: 'edit-1',
            frame: 120,
            stillMedia: STILL_SHA,
            at: '2026-12-01T10:00:00.000Z',
          },
        ],
        nearDuplicates: [{ fingerprint: NEAR_FINGERPRINT, ratio: 0.86 }],
      },
    ],
    proposals: [
      {
        id: 'p-1',
        formatId: 'f-1',
        kind: 'playbook',
        title: 'Highlight numbers in red',
        change: { rule: 'Highlight numbers in red', station: 'captions' },
        evidenceEventIds: ['ev-1', 'ev-2', 'ev-3'],
        state: 'ready',
        decidedBy: null,
        decidedNote: null,
        formatVersionId: null,
        createdAt: '2026-12-01T10:00:00.000Z',
        evals: [
          {
            id: 'pe-1',
            proposalId: 'p-1',
            editId: 'edit-1',
            station: 'captions',
            metric: 'cut-frames-off',
            baseline: 12,
            candidate: 3,
            judgePreference: null,
          },
          {
            id: 'pe-2',
            proposalId: 'p-1',
            editId: 'edit-1',
            station: 'captions',
            metric: 'caption-edit-distance',
            baseline: 4,
            candidate: 1,
            judgePreference: null,
          },
          {
            id: 'pe-3',
            proposalId: 'p-1',
            editId: 'edit-1',
            station: 'captions',
            metric: 'take-agreement',
            baseline: 0.5,
            candidate: 0.8,
            judgePreference: null,
          },
          {
            id: 'pe-4',
            proposalId: 'p-1',
            editId: 'edit-1',
            station: 'captions',
            metric: 'judge-preference',
            baseline: null,
            candidate: null,
            judgePreference: 'candidate',
          },
        ],
      },
    ],
    issueVerdicts: [],
    flagBodies: [],
    proposalDecisions: [],
  };

  await page.route(/\/learning-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><html><body><div id="root"></div>' +
        '<script type="module" src="/test/issues-proposals-dashboard-harness.tsx"></script>' +
        '</body></html>',
    });
  });
  await page.route('**/api/issues/*/verdict', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    backend.issueVerdicts.push(body);
    const id = new URL(route.request().url()).pathname.split('/')[3] ?? '';
    const issue = backend.issues.find((candidate) => candidate.id === id);
    if (issue === undefined) {
      await route.fulfill({ contentType: 'application/json', body: envelope({ id }) });
      return;
    }
    issue.state = typeof body.verdict === 'string' ? body.verdict : issue.state;
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ issue }),
    });
  });
  await page.route('**/api/issues', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ issues: backend.issues }),
    });
  });
  await page.route('**/api/issue-events', async (route) => {
    backend.flagBodies.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ id: 'ev-flagged' }),
    });
  });
  await page.route('**/api/proposals/*/decide', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    backend.proposalDecisions.push(body);
    const proposal = backend.proposals[0] ?? {};
    const decision = typeof body.decision === 'string' ? body.decision : 'rejected';
    const updated = {
      ...proposal,
      state: decision === 'changes' ? 'changes' : decision,
      decidedNote: typeof body.note === 'string' ? body.note : null,
    };
    backend.proposals[0] = updated;
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ proposal: updated }),
    });
  });
  await page.route('**/api/proposals', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ proposals: backend.proposals }),
    });
  });
  await page.route('**/api/metrics', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        generatedAt: NOW,
        edits: [
          {
            editId: 'edit-1',
            projectId: 'p-1',
            formatId: 'f-1',
            createdAt: '2026-12-07T08:00:00.000Z',
            approverActiveSeconds: 120,
            approverActiveMinutes: 2,
            uploadToFinalSeconds: 3600,
            finalApprovedAt: '2026-12-07T09:30:00.000Z',
            agentUsage: { runs: 1, tokensIn: 10, tokensOut: 2, seconds: 4, byAccount: [] },
          },
          {
            editId: 'edit-2',
            projectId: 'p-1',
            formatId: 'f-1',
            createdAt: '2026-12-08T08:00:00.000Z',
            approverActiveSeconds: 240,
            approverActiveMinutes: 4,
            uploadToFinalSeconds: 3600,
            finalApprovedAt: '2026-12-08T09:30:00.000Z',
            agentUsage: { runs: 1, tokensIn: 10, tokensOut: 2, seconds: 4, byAccount: [] },
          },
        ],
        buckets: [
          {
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
          },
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
      }),
    });
  });
  return backend;
}

/**
 * Opens the harness page for one journey.
 *
 * @param page - The Playwright page.
 * @param search - Query values such as `page=issues&role=owner`.
 */
async function openHarness(page: Page, search: string): Promise<void> {
  await page.goto(`/learning-harness?${search}`);
}

test('an owner records an issue verdict and flags a player frame against seeded data', async ({
  page,
}) => {
  const backend = await installFakeApi(page);
  await openHarness(page, 'page=issues&role=owner');
  await expect(page.getByTestId('issue-row')).toHaveCount(1);
  await expect(page.getByTestId('issue-state')).toHaveText('Regressed');
  await expect(page.getByTestId('issue-near-duplicate')).toContainText('86%');
  await page.getByTestId('issue-verdict-select-iss-1').selectOption('fix');
  await page.getByTestId('issue-note-iss-1').fill('Matte fix is in.');
  await page.getByTestId('issue-verdict-submit-iss-1').click();
  await expect(page.getByTestId('issue-saved-iss-1')).toHaveText('Verdict recorded.');
  await expect(page.getByTestId('issue-state')).toHaveText('Fix');
  expect(backend.issueVerdicts).toEqual([{ verdict: 'fix', note: 'Matte fix is in.' }]);

  await openHarness(page, 'page=flag&role=owner');
  await page.getByTestId('flag-problem-open').click();
  await page.getByTestId('flag-problem-kind').selectOption('missing');
  await page.getByTestId('flag-problem-text').fill('The card is missing.');
  await page.getByTestId('flag-problem-submit').click();
  await expect(page.getByTestId('flag-problem-saved')).toHaveText(
    'Flag saved. The issue loop has it.',
  );
  expect(backend.flagBodies).toEqual([
    {
      source: 'person',
      kind: 'missing',
      text: 'The card is missing.',
      edit: 'edit-1',
      frame: 120,
      data: { page: 'captions', stillMedia: STILL_SHA },
    },
  ]);
});

test('an owner rejects a proposal with a reason while a non-owner reads it read-only', async ({
  page,
}) => {
  const backend = await installFakeApi(page);
  await openHarness(page, 'page=proposals&role=approver');
  await expect(page.getByTestId('proposal-card')).toHaveCount(1);
  await expect(page.getByTestId('proposals-owner-hint')).toBeVisible();
  await expect(page.getByTestId('proposal-decision-form-p-1')).toHaveCount(0);

  await openHarness(page, 'page=proposals&role=owner');
  await expect(page.getByTestId('proposal-replay')).toBeVisible();
  await page.getByTestId('proposal-note-p-1').fill('Not this series.');
  await page.getByTestId('proposal-reject-p-1').click();
  await expect(page.getByTestId('proposal-status-p-1')).toHaveText('Proposal rejected.');
  expect(backend.proposalDecisions).toEqual([{ decision: 'rejected', note: 'Not this series.' }]);
});

test('the dashboard shows the seeded cards, weekly group and station rows', async ({ page }) => {
  await installFakeApi(page);
  await openHarness(page, 'page=dashboard&role=owner');
  await expect(page.getByTestId('metric-card')).toHaveCount(10);
  await expect(
    page.getByTestId('metric-card').filter({ hasText: 'Approver minutes per edit' }),
  ).toContainText('3 min');
  await expect(page.getByTestId('metric-group')).toContainText('Launch series / Demo reel');
  await expect(page.getByTestId('metric-bucket')).toHaveAttribute('data-week', '2026-12-07');
  await expect(page.getByTestId('metric-station')).toContainText('Captions');
  await expect(page.getByTestId('metric-agent-account')).toHaveText('main: 12 runs, 120 tokens');
});
