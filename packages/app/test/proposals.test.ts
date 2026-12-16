import { describe, expect, it } from 'vitest';

import type { FetchLike } from '../src/api/client.js';
import { createProposalsApiClient } from '../src/proposals/api.js';
import {
  applyProposalDecision,
  canDecideProposal,
  proposalChangeLines,
  proposalDecisionBlockers,
  proposalEvidenceCountText,
  proposalNeedsReplay,
  proposalStateLabelKey,
  sortProposals,
  summariseReplayEvals,
  validateProposalDecision,
} from '../src/proposals/proposals.js';
import type { ProposalEvalView, ProposalView } from '../src/proposals/types.js';

/**
 * Proposals page data rules (task P13.09): the tolerant proposals API
 * client, owner-only decisions, the evidence and replay rules that make
 * a proposal decidable, replay aggregation for display, change diff
 * lines and both message catalogues.
 */

const CREATED_AT = '2026-12-01T10:00:00.000Z';

/**
 * Builds one proposal evaluation row for tests.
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

describe('proposals API client', () => {
  it('reads rich proposals with evidence and evaluations and defaults a narrow row', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        proposals: [
          {
            id: 'p-1',
            formatId: 'f-1',
            kind: 'playbook',
            title: 'Highlight numbers in red',
            change: { rule: 'Highlight numbers in red', station: 'captions' },
            evidenceEventIds: ['ev-1', 'ev-2'],
            state: 'ready',
            createdAt: CREATED_AT,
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
            ],
          },
          {
            id: 'p-2',
            formatId: null,
            kind: 'engine-issue',
            title: 'A narrow server row',
            state: 'draft',
          },
        ],
      }),
    );
    const client = createProposalsApiClient({ baseUrl: '', fetchFn });
    const proposals = await client.listProposals();
    expect(calls[0]?.url).toBe('/api/proposals');
    expect(calls[0]?.method).toBe('GET');
    expect(proposals[0]).toMatchObject({
      id: 'p-1',
      kind: 'playbook',
      state: 'ready',
      evidenceEventIds: ['ev-1', 'ev-2'],
    });
    expect(proposals[0]?.evals[0]).toMatchObject({
      metric: 'cut-frames-off',
      baseline: 12,
      candidate: 3,
    });
    expect(proposals[1]).toMatchObject({
      id: 'p-2',
      formatId: null,
      change: {},
      evidenceEventIds: [],
      evals: [],
      decidedBy: null,
      createdAt: '',
    });
  });

  it('posts the owner decision and returns the updated proposal', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      envelopeJson({
        proposal: {
          id: 'p-1',
          formatId: 'f-1',
          kind: 'playbook',
          title: 'Highlight numbers in red',
          state: 'rejected',
          decidedNote: 'Not this series.',
        },
      }),
    );
    const client = createProposalsApiClient({ baseUrl: '', fetchFn });
    const updated = await client.decide('p-1', {
      decision: 'rejected',
      note: 'Not this series.',
    });
    expect(calls[0]?.url).toBe('/api/proposals/p-1/decide');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      decision: 'rejected',
      note: 'Not this series.',
    });
    expect(updated.state).toBe('rejected');
    expect(updated.decidedNote).toBe('Not this series.');
  });
});

describe('proposal ordering and decidability', () => {
  it('lists proposals ready first and keeps the server order inside one state', () => {
    const sorted = sortProposals([
      proposalView({ id: 'rejected', state: 'rejected' }),
      proposalView({ id: 'ready-new', state: 'ready', createdAt: '2026-12-03T10:00:00.000Z' }),
      proposalView({ id: 'draft', state: 'draft' }),
      proposalView({ id: 'ready-old', state: 'ready', createdAt: '2026-12-02T10:00:00.000Z' }),
      proposalView({ id: 'evaluating', state: 'evaluating' }),
    ]);
    expect(sorted.map((proposal) => proposal.id)).toEqual([
      'ready-new',
      'ready-old',
      'evaluating',
      'draft',
      'rejected',
    ]);
  });

  it('requires replay numbers only for kinds a replay test can measure', () => {
    expect(proposalNeedsReplay('preset')).toBe(true);
    expect(proposalNeedsReplay('playbook')).toBe(true);
    expect(proposalNeedsReplay('skill')).toBe(true);
    expect(proposalNeedsReplay('judge-rubric')).toBe(true);
    expect(proposalNeedsReplay('golden')).toBe(false);
    expect(proposalNeedsReplay('engine-issue')).toBe(false);
  });

  it('names only approval blockers and lets reject and ask-for-changes pass on undecided rows', () => {
    const ready = proposalView();
    expect(proposalDecisionBlockers(ready, 'approved')).toEqual([]);
    expect(proposalDecisionBlockers(proposalView({ evidenceEventIds: [] }), 'approved')).toEqual([
      'proposals.evidenceMissing',
    ]);
    expect(proposalDecisionBlockers(proposalView({ evals: [] }), 'approved')).toEqual([
      'proposals.replayMissing',
    ]);
    expect(
      proposalDecisionBlockers(proposalView({ kind: 'golden', evals: [] }), 'approved'),
    ).toEqual([]);
    expect(proposalDecisionBlockers(proposalView({ state: 'draft' }), 'approved')).toEqual([
      'proposals.notReady',
    ]);
    expect(proposalDecisionBlockers(proposalView({ state: 'draft' }), 'rejected')).toEqual([]);
    expect(proposalDecisionBlockers(proposalView({ state: 'evaluating' }), 'changes')).toEqual([]);
  });

  it('lets only an owner approve a ready proposal and reject or ask on any undecided one', () => {
    expect(canDecideProposal('owner', proposalView(), 'approved')).toBe(true);
    expect(canDecideProposal('approver', proposalView(), 'approved')).toBe(false);
    expect(canDecideProposal('owner', proposalView({ evals: [] }), 'approved')).toBe(false);
    expect(canDecideProposal('owner', proposalView({ state: 'draft' }), 'approved')).toBe(false);
    expect(canDecideProposal('owner', proposalView({ evals: [] }), 'rejected')).toBe(true);
    expect(canDecideProposal('owner', proposalView({ state: 'draft' }), 'rejected')).toBe(true);
    expect(canDecideProposal('owner', proposalView({ state: 'evaluating' }), 'changes')).toBe(true);
    expect(canDecideProposal('owner', proposalView({ state: 'rejected' }), 'rejected')).toBe(false);
  });

  it('requires a note for reject and ask-for-changes but not for approve', () => {
    const ready = proposalView();
    expect(validateProposalDecision(ready, { decision: 'approved', note: '' })).toBe(null);
    expect(validateProposalDecision(ready, { decision: 'rejected', note: '  ' })).toBe(
      'proposals.reasonRequired',
    );
    expect(validateProposalDecision(ready, { decision: 'changes', note: '' })).toBe(
      'proposals.reasonRequired',
    );
    expect(
      validateProposalDecision(proposalView({ evals: [] }), {
        decision: 'approved',
        note: '',
      }),
    ).toBe('proposals.notDecidable');
    expect(
      validateProposalDecision(proposalView({ state: 'draft' }), {
        decision: 'rejected',
        note: 'Not this series.',
      }),
    ).toBe(null);
    expect(
      validateProposalDecision(proposalView({ state: 'evaluating' }), {
        decision: 'changes',
        note: 'Tighten the rule.',
      }),
    ).toBe(null);
  });

  it('replaces one proposal after a decision', () => {
    const first = proposalView({ id: 'p-1' });
    const second = proposalView({ id: 'p-2' });
    const updated = proposalView({ id: 'p-1', state: 'approved' });
    expect(applyProposalDecision([first, second], updated)).toEqual([updated, second]);
  });
});

describe('proposal display helpers', () => {
  it('summarises numeric replay metrics and judge preference counts', () => {
    const summary = summariseReplayEvals([
      evalView({ id: 'a', metric: 'cut-frames-off', baseline: 12, candidate: 3 }),
      evalView({ id: 'b', metric: 'cut-frames-off', baseline: 8, candidate: 5 }),
      evalView({ id: 'c', metric: 'caption-edit-distance', baseline: 4, candidate: 1 }),
      evalView({ id: 'd', metric: 'caption-edit-distance', baseline: 2, candidate: 3 }),
      evalView({ id: 'e', metric: 'take-agreement', baseline: 0.5, candidate: 0.8 }),
      evalView({ id: 'f', metric: 'take-agreement', baseline: 0.7, candidate: 0.9 }),
      evalView({
        id: 'g',
        metric: 'judge-preference',
        baseline: null,
        candidate: null,
        judgePreference: 'candidate',
      }),
      evalView({
        id: 'h',
        metric: 'judge-preference',
        baseline: null,
        candidate: null,
        judgePreference: 'candidate',
      }),
      evalView({
        id: 'i',
        metric: 'judge-preference',
        baseline: null,
        candidate: null,
        judgePreference: 'baseline',
      }),
      evalView({
        id: 'j',
        metric: 'judge-preference',
        baseline: null,
        candidate: null,
        judgePreference: 'tie',
      }),
    ]);
    expect(summary).toHaveLength(4);
    expect(summary[0]).toMatchObject({
      metric: 'cut-frames-off',
      direction: 'lower-is-better',
      baseline: 10,
      candidate: 4,
      verdict: 'better',
    });
    expect(summary[1]).toMatchObject({
      metric: 'caption-edit-distance',
      baseline: 3,
      candidate: 2,
      verdict: 'better',
    });
    expect(summary[2]).toMatchObject({
      metric: 'take-agreement',
      direction: 'higher-is-better',
      verdict: 'better',
    });
    expect(summary[2]?.baseline).toBeCloseTo(0.6);
    expect(summary[2]?.candidate).toBeCloseTo(0.85);
    expect(summary[3]).toMatchObject({
      metric: 'judge-preference',
      baseline: 1,
      candidate: 2,
      verdict: 'better',
    });
    expect(summariseReplayEvals([]).map((entry) => entry.verdict)).toEqual([
      'tie',
      'tie',
      'tie',
      'tie',
    ]);
  });

  it('renders a unified diff or the structured change as readable lines', () => {
    expect(proposalChangeLines({ diff: '- old rule\n+ new rule' })).toEqual([
      { kind: 'diff', text: '- old rule' },
      { kind: 'diff', text: '+ new rule' },
    ]);
    expect(proposalChangeLines({ station: 'captions', rule: 'Highlight numbers in red' })).toEqual([
      { kind: 'value', key: 'rule', text: 'Highlight numbers in red' },
      { kind: 'value', key: 'station', text: 'captions' },
    ]);
  });

  it('counts evidence in words and names each state', () => {
    expect(proposalEvidenceCountText(proposalView(), 'en')).toBe('3 feedback events');
    expect(proposalStateLabelKey('changes')).toBe('proposals.stateChanges');
  });
});
