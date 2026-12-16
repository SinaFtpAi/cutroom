import { describe, expect, it } from 'vitest';

import type { FetchLike } from '../src/api/client.js';
import { createIssuesApiClient } from '../src/issues/api.js';
import {
  applyIssueVerdict,
  issueAffectedEditIds,
  issueDuplicateCandidates,
  issueNearDuplicateTarget,
  issueStills,
} from '../src/issues/issues.js';
import type { IssueEventView, IssueView } from '../src/issues/types.js';

/**
 * Issues owner actions and narrow replies (task P13.09): the verdict
 * route request bodies match the frozen contract, a narrow verdict reply
 * keeps the detail the row already showed, and duplicate targets resolve
 * to loaded issues with a visible id.
 */

const SHA_A = 'a'.repeat(64);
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
 * Builds one rich issue row for tests.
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
    state: 'regressed',
    count: 14,
    firstSeen: '2026-12-01T10:00:00.000Z',
    lastSeen: '2026-12-03T10:00:00.000Z',
    verdictBy: null,
    verdictNote: null,
    fixCommit: null,
    fixTest: null,
    duplicateOf: null,
    events: [eventView()],
    nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.86 }],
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
 * A fake fetch recording calls and answering one scripted route.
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

describe('issue verdict requests', () => {
  it.each([
    [{ verdict: 'fix' as const, note: '' }, { verdict: 'fix' }],
    [
      { verdict: 'wontfix' as const, note: 'Out of scope.' },
      { verdict: 'wontfix', note: 'Out of scope.' },
    ],
    [
      { verdict: 'needs-info' as const, note: 'Need the footage.' },
      { verdict: 'needs-info', note: 'Need the footage.' },
    ],
    [
      { verdict: 'duplicate' as const, note: 'Same miss.', duplicateOf: 'iss-2' },
      { verdict: 'duplicate', note: 'Same miss.', duplicateOf: 'iss-2' },
    ],
  ])('posts the contract-shaped body for %o', async (draft, expectedBody) => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        id: 'iss-1',
        fingerprint: FINGERPRINT_A,
        title: 'Matte missed at night',
        state: draft.verdict,
        count: 14,
      }),
    );
    const client = createIssuesApiClient({ baseUrl: '', fetchFn });
    await client.recordVerdict('iss-1', draft);
    expect(calls[0]?.url).toBe('/api/issues/iss-1/verdict');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual(expectedBody);
  });
});

describe('issue verdict merging', () => {
  it('keeps events, stills, near duplicates and audit fields on a narrow reply', async () => {
    const { fetchFn, calls } = fakeFetch((call) =>
      call.method === 'GET'
        ? envelopeJson({ issues: [issueView()] })
        : envelopeJson({
            id: 'iss-1',
            fingerprint: FINGERPRINT_A,
            title: 'Matte missed at night',
            state: 'fix',
            count: 14,
          }),
    );
    const client = createIssuesApiClient({ baseUrl: '', fetchFn });
    const rows = await client.listIssues();
    const update = await client.recordVerdict('iss-1', { verdict: 'fix', note: '' });
    expect(calls[1]?.method).toBe('POST');
    expect(update.state).toBe('fix');
    expect(update.events).toBeUndefined();
    expect(update.code).toBeUndefined();

    const merged = applyIssueVerdict(rows, update);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: 'iss-1',
      state: 'fix',
      count: 14,
      code: 'CR-E9601',
      nodeKind: 'matte',
      presetFamily: 'demo/reel',
      firstSeen: '2026-12-01T10:00:00.000Z',
      lastSeen: '2026-12-03T10:00:00.000Z',
      events: [expect.objectContaining({ id: 'ev-1' })],
      nearDuplicates: [{ fingerprint: FINGERPRINT_B, ratio: 0.86 }],
    });
    expect(issueStills(merged[0] ?? issueView())).toEqual([SHA_A]);
    expect(issueAffectedEditIds(merged[0] ?? issueView())).toEqual(['edit-1']);
  });

  it('keeps an explicit null from the reply and appends an unknown issue with defaults', () => {
    const existing = issueView();
    const cleared = applyIssueVerdict([existing], {
      id: 'iss-1',
      state: 'wontfix',
      code: null,
      duplicateOf: null,
      verdictNote: 'Out of scope.',
    });
    expect(cleared[0]).toMatchObject({
      state: 'wontfix',
      code: null,
      verdictNote: 'Out of scope.',
      events: existing.events,
    });
    const appended = applyIssueVerdict([], {
      id: 'iss-new',
      fingerprint: FINGERPRINT_B,
      title: 'New issue',
      state: 'open',
      count: 1,
    });
    expect(appended[0]).toMatchObject({
      id: 'iss-new',
      state: 'open',
      count: 1,
      events: [],
      nearDuplicates: [],
    });
  });

  it('offers only other non-duplicate issues as duplicate targets', () => {
    const first = issueView();
    const target = issueView({
      id: 'iss-2',
      fingerprint: FINGERPRINT_B,
      title: 'Matte missed in daylight',
      state: 'open',
    });
    const duplicate = issueView({
      id: 'iss-3',
      fingerprint: 'e'.repeat(64),
      state: 'duplicate',
    });
    expect(
      issueDuplicateCandidates('iss-1', [first, target, duplicate]).map((issue) => issue.id),
    ).toEqual(['iss-2']);
    expect(issueNearDuplicateTarget(first, FINGERPRINT_B, [first, target])?.id).toBe('iss-2');
    expect(issueNearDuplicateTarget(first, FINGERPRINT_B, [first])).toBeUndefined();
  });
});
