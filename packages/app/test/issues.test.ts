import { describe, expect, it } from 'vitest';

import type { FetchLike } from '../src/api/client.js';
import { createIssuesApiClient } from '../src/issues/api.js';
import {
  applyIssueVerdict,
  canVerdictIssue,
  groupIssuesByFingerprint,
  issueAffectedEditIds,
  issueFingerprintShort,
  issueStateLabelKey,
  issueStillUrl,
  issueStills,
  sortIssues,
  validateIssueVerdict,
} from '../src/issues/issues.js';
import {
  findMissingIssuesKeys,
  issuesEnglishMessages,
  issuesPersianMessages,
  translateIssues,
} from '../src/issues/messages.js';
import type { IssueEventView, IssueView } from '../src/issues/types.js';

/**
 * Issues page data rules (task P13.09): the tolerant issues API client
 * for the frozen routes (narrow rows today, richer rows with events and
 * near duplicates), grouping by fingerprint, regressed-first ordering,
 * stills and affected edits, owner-only verdict rules and the frame flag
 * button's event body, plus both message catalogues.
 */

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const FINGERPRINT_A = 'c'.repeat(64);
const FINGERPRINT_B = 'd'.repeat(64);

/**
 * Builds one issue event view for tests.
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

/**
 * Builds one issue view for tests.
 *
 * @param overrides - Fields to change.
 * @returns The issue view.
 */
function issueView(overrides: Partial<IssueView> = {}): IssueView {
  return {
    id: 'iss-1',
    fingerprint: FINGERPRINT_A,
    title: 'Matte missed at night',
    code: 'CR-E9601',
    nodeKind: 'matte',
    presetFamily: 'demo/reel',
    state: 'open',
    count: 2,
    firstSeen: '2026-12-01T10:00:00.000Z',
    lastSeen: '2026-12-03T10:00:00.000Z',
    verdictBy: null,
    verdictNote: null,
    fixCommit: null,
    fixTest: null,
    duplicateOf: null,
    events: [eventView()],
    nearDuplicates: [],
    isIdea: false,
    needsOwnerVerdict: false,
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
    command: 'issues',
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

describe('issues API client', () => {
  it('reads rich issue rows with events and near duplicates and defaults a narrow row', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        issues: [
          {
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
            events: [
              {
                id: 'ev-1',
                source: 'person',
                kind: 'wrong',
                text: 'The matte missed the shoulder.',
                editId: 'edit-1',
                runId: null,
                frame: 120,
                stillMedia: SHA_A,
                at: '2026-12-01T10:00:00.000Z',
              },
            ],
            nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.86 }],
          },
          {
            id: 'iss-2',
            fingerprint: FINGERPRINT_B,
            title: 'A narrow server row',
            state: 'open',
            count: 2,
          },
        ],
      }),
    );
    const client = createIssuesApiClient({ baseUrl: '', fetchFn });
    const issues = await client.listIssues();
    expect(calls[0]?.url).toBe('/api/issues');
    expect(calls[0]?.method).toBe('GET');
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      id: 'iss-1',
      state: 'regressed',
      count: 14,
      code: 'CR-E9601',
      nodeKind: 'matte',
      presetFamily: 'demo/reel',
      nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.86 }],
    });
    expect(issues[0]?.events[0]).toMatchObject({
      source: 'person',
      kind: 'wrong',
      editId: 'edit-1',
      frame: 120,
      stillMedia: SHA_A,
    });
    expect(issues[1]).toMatchObject({
      id: 'iss-2',
      state: 'open',
      count: 2,
      code: null,
      firstSeen: null,
      lastSeen: null,
      events: [],
      nearDuplicates: [],
      isIdea: false,
      needsOwnerVerdict: false,
    });
  });

  it('posts a verdict with its required duplicate target and returns the updated issue', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        issue: {
          id: 'iss-1',
          fingerprint: FINGERPRINT_A,
          title: 'Matte missed at night',
          state: 'duplicate',
          count: 14,
          duplicateOf: 'iss-2',
        },
      }),
    );
    const client = createIssuesApiClient({ baseUrl: '', fetchFn });
    const updated = await client.recordVerdict('iss-1', {
      verdict: 'duplicate',
      note: 'Same matte miss.',
      duplicateOf: 'iss-2',
    });
    expect(calls[0]?.url).toBe('/api/issues/iss-1/verdict');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      verdict: 'duplicate',
      note: 'Same matte miss.',
      duplicateOf: 'iss-2',
    });
    expect(updated.state).toBe('duplicate');
    expect(updated.duplicateOf).toBe('iss-2');
  });

  it('posts a person flag with the frame context and keeps the still in event data', async () => {
    const { fetchFn, calls } = fakeFetch(() => envelopeJson({ id: 'ev-2' }));
    const client = createIssuesApiClient({ baseUrl: '', fetchFn });
    const result = await client.flagProblem({
      kind: 'wrong',
      text: 'Card over the face.',
      editId: 'edit-1',
      runId: 'run-1',
      frame: 240,
      stillMedia: SHA_B,
      page: 'captions',
    });
    expect(calls[0]?.url).toBe('/api/issue-events');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      source: 'person',
      kind: 'wrong',
      text: 'Card over the face.',
      edit: 'edit-1',
      run: 'run-1',
      frame: 240,
      data: { page: 'captions', stillMedia: SHA_B },
    });
    expect(result.id).toBe('ev-2');
  });
});

describe('issue grouping and ordering', () => {
  it('groups rows of one fingerprint without inflating the server count', () => {
    const first = issueView({
      id: 'iss-1',
      count: 2,
      state: 'open',
      firstSeen: '2026-12-02T10:00:00.000Z',
      lastSeen: '2026-12-03T10:00:00.000Z',
      events: [eventView({ id: 'ev-1', stillMedia: SHA_A })],
      nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.82 }],
    });
    const second = issueView({
      id: 'iss-9',
      count: 5,
      state: 'regressed',
      firstSeen: '2026-12-01T10:00:00.000Z',
      lastSeen: '2026-12-04T10:00:00.000Z',
      events: [
        eventView({ id: 'ev-2', stillMedia: SHA_B }),
        eventView({ id: 'ev-1', stillMedia: SHA_A }),
      ],
      nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.9 }],
    });
    const grouped = groupIssuesByFingerprint([first, second]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      id: 'iss-1',
      state: 'regressed',
      count: 5,
      firstSeen: '2026-12-01T10:00:00.000Z',
      lastSeen: '2026-12-04T10:00:00.000Z',
      nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.9 }],
    });
    expect(grouped[0]?.events.map((event) => event.id)).toEqual(['ev-1', 'ev-2']);
  });

  it('sorts regressed first, then count, then last seen, then fingerprint', () => {
    const sorted = sortIssues([
      issueView({ id: 'open-small', state: 'open', count: 1, fingerprint: FINGERPRINT_A }),
      issueView({
        id: 'open-big-old',
        state: 'open',
        count: 5,
        fingerprint: FINGERPRINT_B,
        lastSeen: '2026-12-02T10:00:00.000Z',
      }),
      issueView({
        id: 'open-big-new',
        state: 'open',
        count: 5,
        fingerprint: FINGERPRINT_A,
        lastSeen: '2026-12-03T10:00:00.000Z',
      }),
      issueView({ id: 'regressed', state: 'regressed', count: 1, fingerprint: FINGERPRINT_B }),
    ]);
    expect(sorted.map((issue) => issue.id)).toEqual([
      'regressed',
      'open-big-new',
      'open-big-old',
      'open-small',
    ]);
  });
});

describe('issue actions and display helpers', () => {
  it('lets only the owner record a verdict and only on an open issue', () => {
    expect(canVerdictIssue('owner', 'open')).toBe(true);
    expect(canVerdictIssue('owner', 'regressed')).toBe(true);
    expect(canVerdictIssue('approver', 'open')).toBe(false);
    expect(canVerdictIssue('operator', 'open')).toBe(false);
    expect(canVerdictIssue('owner', 'fixed')).toBe(false);
  });

  it('requires a reason for wontfix and a different primary for duplicate', () => {
    expect(validateIssueVerdict('iss-1', { verdict: 'wontfix', note: '  ' })).toBe(
      'issues.reasonRequired',
    );
    expect(validateIssueVerdict('iss-1', { verdict: 'duplicate', note: '' })).toBe(
      'issues.duplicateRequired',
    );
    expect(
      validateIssueVerdict('iss-1', { verdict: 'duplicate', note: '', duplicateOf: 'iss-1' }),
    ).toBe('issues.duplicateRequired');
    expect(
      validateIssueVerdict('iss-1', { verdict: 'duplicate', note: '', duplicateOf: 'iss-2' }),
    ).toBe(null);
    expect(validateIssueVerdict('iss-1', { verdict: 'fix', note: '' })).toBe(null);
  });

  it('collects distinct stills and affected edits in event order', () => {
    const issue = issueView({
      events: [
        eventView({ id: 'ev-1', editId: 'edit-1', stillMedia: SHA_A }),
        eventView({ id: 'ev-2', editId: 'edit-2', stillMedia: SHA_B }),
        eventView({ id: 'ev-3', editId: 'edit-1', stillMedia: SHA_A }),
        eventView({ id: 'ev-4', editId: null, stillMedia: null }),
      ],
    });
    expect(issueStills(issue)).toEqual([SHA_A, SHA_B]);
    expect(issueAffectedEditIds(issue)).toEqual(['edit-1', 'edit-2']);
    expect(issueStillUrl(SHA_A)).toBe(`/api/media/${SHA_A}`);
    expect(issueFingerprintShort(FINGERPRINT_A)).toBe(FINGERPRINT_A.slice(0, 12));
  });

  it('replaces one issue by id and leaves the others untouched', () => {
    const first = issueView({ id: 'iss-1' });
    const second = issueView({ id: 'iss-2', fingerprint: FINGERPRINT_B });
    const updated = issueView({ id: 'iss-1', state: 'fix', count: 3 });
    expect(applyIssueVerdict([first, second], updated)).toEqual([updated, second]);
  });

  it('names each issue state', () => {
    expect(issueStateLabelKey('regressed')).toBe('issues.stateRegressed');
    expect(issueStateLabelKey('needs-info')).toBe('issues.stateNeedsInfo');
    expect(translateIssues('en', 'issues.stateRegressed')).toBe('Regressed');
  });
});

describe('issues message catalogues', () => {
  it('carry the same keys in English and Persian with no dash characters', () => {
    expect(findMissingIssuesKeys(issuesEnglishMessages, issuesPersianMessages)).toEqual([]);
    for (const text of Object.values(issuesPersianMessages)) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toContain('\u2013');
    }
  });
});
