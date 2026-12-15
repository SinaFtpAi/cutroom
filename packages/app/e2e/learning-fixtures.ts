import type { Page } from '@playwright/test';

import { metricsReport } from './learning-metrics-fixture.js';

/**
 * Shared fake API for the learning page journeys (task P13.09): a
 * stateful seeded issues, proposals and metrics backend whose replies
 * match the frozen narrow server rows, plus the harness loader. Each
 * spec imports this so the journey files stay small and share one seed.
 */

export const ISSUE_FINGERPRINT = 'c'.repeat(64);
export const NEAR_FINGERPRINT = 'd'.repeat(64);
export const STILL_SHA = 'a'.repeat(64);

/**
 * One seeded issue as the fake server stores it.
 */
export interface FakeIssue {
  id: string;
  fingerprint: string;
  title: string;
  code?: string;
  nodeKind?: string;
  state: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  duplicateOf?: string;
  verdictNote?: string;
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
export interface FakeBackend {
  issues: FakeIssue[];
  proposals: Record<string, unknown>[];
  issueVerdicts: Record<string, unknown>[];
  flagBodies: Record<string, unknown>[];
  proposalDecisions: Record<string, unknown>[];
}

/**
 * Options that change the seeded fake server for one journey.
 */
export interface FakeApiOptions {
  /** Seed the near-duplicate target issue so the owner can select it. */
  nearDuplicateTarget?: boolean | undefined;
  /** Seed the proposal as a draft with no evidence or replay rows. */
  draftProposal?: boolean | undefined;
  /** Refuse the frame flag with one server finding. */
  flagFailure?: { code: string; message: string; hint: string } | undefined;
}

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
 * One refused envelope body carrying one finding.
 *
 * @param finding - Finding code, message and hint.
 * @returns The JSON text.
 */
function refusalEnvelope(finding: { code: string; message: string; hint: string }): string {
  return JSON.stringify({
    ok: false,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    findings: [{ severity: 'error', ...finding }],
  });
}

/**
 * Seeds the proposal row for one journey.
 *
 * @param draft - True for a draft proposal with no evidence or evals.
 * @returns The proposal row.
 */
function seedProposal(draft: boolean): Record<string, unknown> {
  if (draft) {
    return {
      id: 'p-1',
      formatId: 'f-1',
      kind: 'playbook',
      title: 'Highlight numbers in red',
      change: { rule: 'Highlight numbers in red', station: 'captions' },
      evidenceEventIds: [],
      state: 'draft',
      decidedBy: null,
      decidedNote: null,
      formatVersionId: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      evals: [],
    };
  }
  return {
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
  };
}

/**
 * Seeds the issue rows for one journey.
 *
 * @param withNearTarget - Whether the near-duplicate target row is seeded.
 * @returns The issue rows.
 */
function seedIssues(withNearTarget: boolean): FakeIssue[] {
  const issues: FakeIssue[] = [
    {
      id: 'iss-1',
      fingerprint: ISSUE_FINGERPRINT,
      title: 'Matte missed at night',
      code: 'CR-E9601',
      nodeKind: 'matte',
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
  ];
  if (withNearTarget) {
    issues.push({
      id: 'iss-2',
      fingerprint: NEAR_FINGERPRINT,
      title: 'Matte missed in daylight',
      code: 'CR-E9602',
      nodeKind: 'matte',
      state: 'open',
      count: 3,
      firstSeen: '2026-12-02T10:00:00.000Z',
      lastSeen: '2026-12-04T10:00:00.000Z',
      events: [],
      nearDuplicates: [],
    });
  }
  return issues;
}

/**
 * Installs the stateful fake API on one page.
 *
 * @param page - The page to intercept.
 * @param options - Seed variations for this journey.
 * @returns The backend state.
 */
export async function installFakeApi(
  page: Page,
  options: FakeApiOptions = {},
): Promise<FakeBackend> {
  const backend: FakeBackend = {
    issues: seedIssues(options.nearDuplicateTarget === true),
    proposals: [seedProposal(options.draftProposal === true)],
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
    if (typeof body.duplicateOf === 'string') {
      issue.duplicateOf = body.duplicateOf;
    }
    if (typeof body.note === 'string') {
      issue.verdictNote = body.note;
    }
    // The frozen verdict route answers only the narrow row; the page
    // must merge it into the rich row it already shows.
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        id: issue.id,
        fingerprint: issue.fingerprint,
        title: issue.title,
        state: issue.state,
        count: issue.count,
      }),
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
    if (options.flagFailure !== undefined) {
      await route.fulfill({
        contentType: 'application/json',
        status: 403,
        body: refusalEnvelope(options.flagFailure),
      });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ id: 'ev-flagged' }),
    });
  });
  await page.route('**/api/proposals/*/decide', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    backend.proposalDecisions.push(body);
    const proposal = backend.proposals[0] ?? seedProposal(false);
    const decision = typeof body.decision === 'string' ? body.decision : 'rejected';
    const updated: Record<string, unknown> = {
      ...proposal,
      state: decision === 'changes' ? 'changes' : decision,
      decidedBy: 'owner-1',
      decidedNote: typeof body.note === 'string' ? body.note : null,
      formatVersionId: decision === 'approved' ? 'fv-2' : null,
    };
    backend.proposals[0] = updated;
    // A P13.08 style reply omits evals, change, evidence and createdAt.
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        proposal: {
          id: updated.id,
          formatId: updated.formatId,
          kind: updated.kind,
          title: updated.title,
          state: updated.state,
          decidedBy: updated.decidedBy,
          decidedNote: updated.decidedNote,
          formatVersionId: updated.formatVersionId,
        },
      }),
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
      body: envelope(metricsReport()),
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
export async function openHarness(page: Page, search: string): Promise<void> {
  await page.goto(`/learning-harness?${search}`);
}
