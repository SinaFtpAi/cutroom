import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { FlagProblemButton } from '../src/issues/FlagProblemButton.js';
import { IssuesPage } from '../src/issues/IssuesPage.js';
import * as issuesModule from '../src/issues/index.js';
import type { IssuesApi } from '../src/issues/index.js';
import type { IssueEventView, IssueView } from '../src/issues/types.js';

/**
 * Server-rendered Issues page and frame flag button (task P13.09): rows
 * grouped by fingerprint with state, count, first and last seen, stills,
 * affected edits, near duplicates and owner-only verdict forms, in both
 * languages, plus the flag button any player can mount at its current
 * frame.
 */

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const FINGERPRINT_A = 'c'.repeat(64);
const FINGERPRINT_B = 'd'.repeat(64);

const UNUSED_API: IssuesApi = {
  listIssues: () => Promise.resolve([]),
  recordVerdict: () => Promise.reject(new Error('A static render must not record a verdict.')),
  flagProblem: () => Promise.reject(new Error('A static render must not flag a frame.')),
};

/**
 * Builds one issue event view for the render fixtures.
 *
 * @param overrides - Fields to change.
 * @returns The event view.
 */
function eventView(overrides: Partial<IssueEventView> = {}): IssueEventView {
  return {
    id: 'ev-1',
    source: 'person',
    kind: 'wrong',
    text: 'The matte missed the shoulder.',
    editId: 'edit-1',
    runId: null,
    frame: 120,
    stillMedia: SHA_A,
    at: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

const ISSUE: IssueView = {
  id: 'iss-1',
  fingerprint: FINGERPRINT_A,
  title: 'Matte missed at night',
  code: 'CR-E9601',
  nodeKind: 'matte',
  presetFamily: 'demo/reel',
  state: 'regressed',
  count: 14,
  firstSeen: '2026-12-01T10:00:00.000Z',
  lastSeen: '2026-12-03T10:00:00.000Z',
  verdictBy: null,
  verdictNote: null,
  fixCommit: null,
  fixTest: null,
  duplicateOf: null,
  events: [
    eventView(),
    eventView({
      id: 'ev-2',
      editId: 'edit-2',
      frame: 240,
      stillMedia: SHA_B,
      text: 'The matte missed again on a wide shot.',
    }),
  ],
  nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.86 }],
  isIdea: false,
  needsOwnerVerdict: false,
};

describe('issues barrel', () => {
  it('exports the pages and the pure helpers', () => {
    expect(issuesModule.IssuesPage).toBe(IssuesPage);
    expect(issuesModule.FlagProblemButton).toBe(FlagProblemButton);
    expect(typeof issuesModule.createIssuesApiClient).toBe('function');
    expect(typeof issuesModule.groupIssuesByFingerprint).toBe('function');
  });
});

describe('IssuesPage render', () => {
  it('shows grouped rows with stills, edits, near duplicates and owner verdict actions', () => {
    const html = renderToStaticMarkup(
      createElement(IssuesPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'owner',
        initialIssues: [ISSUE],
      }),
    );
    expect(html).toContain('data-testid="issues-page"');
    expect(html).toContain('Issues');
    expect(html).toContain('data-testid="issue-row"');
    expect(html).toContain('Matte missed at night');
    expect(html).toContain(FINGERPRINT_A.slice(0, 12));
    expect(html).toContain('Regressed');
    expect(html).toContain('14 events');
    expect(html).toContain('First seen');
    expect(html).toContain('Last seen');
    expect(html).toContain(`src="/api/media/${SHA_A}"`);
    expect(html).toContain(`src="/api/media/${SHA_B}"`);
    expect(html).toContain('data-testid="issue-near-duplicate"');
    expect(html).toContain(FINGERPRINT_B.slice(0, 12));
    expect(html).toContain('86%');
    expect(html).toContain('href="/edits/edit-1"');
    expect(html).toContain('href="/edits/edit-2"');
    expect(html).toContain('data-testid="issue-verdict-form-iss-1"');
    expect(html).toContain('data-testid="issue-verdict-select-iss-1"');
    expect(html).toContain('data-testid="issue-note-iss-1"');
    expect(html).toContain('data-testid="issue-duplicate-iss-1"');
    expect(html).toContain('data-testid="issue-verdict-submit-iss-1"');
    expect(html).toContain('Record verdict');
  });

  it('shows issue ids, near-duplicate targets and a primary picker for a duplicate verdict', () => {
    const nearTarget: IssueView = {
      ...ISSUE,
      id: 'iss-2',
      fingerprint: FINGERPRINT_B,
      title: 'Matte missed in daylight',
      state: 'open',
      count: 3,
      nearDuplicates: [],
      events: [],
    };
    const html = renderToStaticMarkup(
      createElement(IssuesPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'owner',
        initialIssues: [ISSUE, nearTarget],
      }),
    );
    expect(html).toContain('data-testid="issue-id"');
    expect(html).toContain('iss-1');
    expect(html).toContain('data-testid="issue-near-duplicate-id"');
    expect(html).toContain('iss-2');
    expect(html).toContain('Matte missed in daylight');
    expect(html).toContain('data-testid="issue-near-duplicate-select"');
    expect(html).toContain('Select as primary');
    expect(html).toContain('data-testid="issue-duplicate-iss-1"');
    expect(html).toContain('<option value="iss-2">iss-2: Matte missed in daylight</option>');
  });

  it('renders read-only rows with the owner hint for a non-owner', () => {
    const html = renderToStaticMarkup(
      createElement(IssuesPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'approver',
        initialIssues: [ISSUE],
      }),
    );
    expect(html).toContain('data-testid="issues-owner-hint"');
    expect(html).toContain('Only an owner can record a verdict.');
    expect(html).not.toContain('data-testid="issue-verdict-form-iss-1"');
  });

  it('renders the empty state and Persian labels without dash characters', () => {
    const empty = renderToStaticMarkup(
      createElement(IssuesPage, { api: UNUSED_API, language: 'en', initialIssues: [] }),
    );
    expect(empty).toContain('data-testid="issues-empty"');
    expect(empty).toContain('There are no issues yet.');

    const html = renderToStaticMarkup(
      createElement(IssuesPage, {
        api: UNUSED_API,
        language: 'fa',
        role: 'owner',
        initialIssues: [ISSUE],
      }),
    );
    expect(html).toContain('مسئله‌ها');
    expect(html).toContain('بازگشته');
    expect(html).toContain('۱۴ رخداد');
    expect(html).toContain('ضبط حکم');
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
  });
});

describe('FlagProblemButton render', () => {
  it('shows a flag form bound to the current frame', () => {
    const html = renderToStaticMarkup(
      createElement(FlagProblemButton, {
        api: UNUSED_API,
        language: 'en',
        editId: 'edit-1',
        frame: 120,
      }),
    );
    expect(html).toContain('data-testid="flag-problem"');
    expect(html).toContain('data-frame="120"');
    expect(html).toContain('data-testid="flag-problem-open"');
    expect(html).toContain('Flag a problem');
    expect(html).toContain('data-testid="flag-problem-kind"');
    expect(html).toContain('data-testid="flag-problem-text"');
    expect(html).toContain('data-testid="flag-problem-submit"');
  });

  it('keeps the flag button renderable with its findings region ready', () => {
    const html = renderToStaticMarkup(
      createElement(FlagProblemButton, {
        api: UNUSED_API,
        language: 'en',
        editId: 'edit-1',
        frame: 120,
      }),
    );
    expect(html).not.toContain('data-testid="flag-problem-error"');
    expect(html).not.toContain('data-testid="findings"');
  });

  it('renders its labels in Persian without dash characters', () => {
    const html = renderToStaticMarkup(
      createElement(FlagProblemButton, {
        api: UNUSED_API,
        language: 'fa',
        editId: 'edit-1',
        frame: 120,
      }),
    );
    expect(html).toContain('گزارش مسئله');
    expect(html).toContain('چه اتفاقی افتاد');
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
  });
});
