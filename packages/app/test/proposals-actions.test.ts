import { describe, expect, it } from 'vitest';

import type { FetchLike } from '../src/api/client.js';
import { createProposalsApiClient } from '../src/proposals/api.js';
import {
  findMissingProposalsKeys,
  proposalsEnglishMessages,
  proposalsPersianMessages,
} from '../src/proposals/messages.js';
import { applyProposalDecision } from '../src/proposals/proposals.js';
import type { ProposalEvalView, ProposalView } from '../src/proposals/types.js';

/**
 * Proposal owner actions and narrow replies (task P13.09): the decision
 * route request bodies match the frozen contract and a decision reply
 * without evals, change, evidence or createdAt keeps the card's detail.
 */

const CREATED_AT = '2026-12-01T10:00:00.000Z';

/**
 * Builds one replay evaluation row for tests.
 *
 * @param overrides - Fields to change.
 * @returns The evaluation view.
 */
function evalView(overrides: Partial<ProposalEvalView> = {}): ProposalEvalView {
  return {
    id: 'pe-1',
    proposalId: 'p-1',
    editId: 'edit-1',
    station: 'captions',
    metric: 'cut-frames-off',
    baseline: 12,
    candidate: 3,
    judgePreference: null,
    ...overrides,
  };
}

/**
 * Builds one proposal view for tests.
 *
 * @param overrides - Fields to change.
 * @returns The proposal view.
 */
function proposalView(overrides: Partial<ProposalView> = {}): ProposalView {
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
    createdAt: CREATED_AT,
    evals: [evalView()],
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
    command: 'proposals',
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

describe('proposals message catalogues', () => {
  it('carry the same keys in English and Persian with no dash characters', () => {
    expect(findMissingProposalsKeys(proposalsEnglishMessages, proposalsPersianMessages)).toEqual(
      [],
    );
    for (const text of Object.values(proposalsPersianMessages)) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toContain('\u2013');
    }
  });
});

describe('proposal decision requests', () => {
  it.each([
    [{ decision: 'approved' as const, note: '' }, { decision: 'approved' }],
    [
      { decision: 'rejected' as const, note: 'Not this series.' },
      { decision: 'rejected', note: 'Not this series.' },
    ],
    [
      { decision: 'changes' as const, note: 'Tighten the rule.' },
      { decision: 'changes', note: 'Tighten the rule.' },
    ],
  ])('posts the contract-shaped body for %o', async (draft, expectedBody) => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        id: 'p-1',
        kind: 'playbook',
        title: 'Highlight numbers in red',
        state: draft.decision === 'changes' ? 'changes' : draft.decision,
        formatId: 'f-1',
      }),
    );
    const client = createProposalsApiClient({ baseUrl: '', fetchFn });
    await client.decide('p-1', draft);
    expect(calls[0]?.url).toBe('/api/proposals/p-1/decide');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual(expectedBody);
  });
});

describe('proposal decision merging', () => {
  it('keeps replay numbers, change, evidence and createdAt when the reply omits them', async () => {
    const { fetchFn } = fakeFetch((call) =>
      call.method === 'GET'
        ? envelopeJson({ proposals: [proposalView()] })
        : envelopeJson({
            id: 'p-1',
            kind: 'playbook',
            title: 'Highlight numbers in red',
            state: 'approved',
            formatId: 'f-1',
            decidedBy: 'user-1',
            decidedNote: null,
            formatVersionId: 'fv-2',
          }),
    );
    const client = createProposalsApiClient({ baseUrl: '', fetchFn });
    const proposals = await client.listProposals();
    const update = await client.decide('p-1', { decision: 'approved', note: '' });
    expect(update.state).toBe('approved');
    expect(update.evals).toBeUndefined();
    expect(update.change).toBeUndefined();
    expect(update.evidenceEventIds).toBeUndefined();
    expect(update.createdAt).toBeUndefined();

    const merged = applyProposalDecision(proposals, update);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: 'p-1',
      state: 'approved',
      decidedBy: 'user-1',
      formatVersionId: 'fv-2',
      createdAt: CREATED_AT,
      change: { rule: 'Highlight numbers in red', station: 'captions' },
      evidenceEventIds: ['ev-1', 'ev-2', 'ev-3'],
      evals: [expect.objectContaining({ id: 'pe-1', baseline: 12, candidate: 3 })],
    });
  });

  it('keeps an explicit decision note and appends an unknown proposal with defaults', () => {
    const existing = proposalView();
    const rejected = applyProposalDecision([existing], {
      id: 'p-1',
      kind: 'playbook',
      title: 'Highlight numbers in red',
      state: 'rejected',
      decidedBy: 'user-1',
      decidedNote: 'Not this series.',
    });
    expect(rejected[0]).toMatchObject({
      state: 'rejected',
      decidedNote: 'Not this series.',
      evals: existing.evals,
    });
    const appended = applyProposalDecision([], {
      id: 'p-new',
      kind: 'engine-issue',
      title: 'Engine issue',
      state: 'draft',
    });
    expect(appended[0]).toMatchObject({
      id: 'p-new',
      state: 'draft',
      change: {},
      evidenceEventIds: [],
      evals: [],
    });
  });
});
