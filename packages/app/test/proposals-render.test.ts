import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ProposalsPage } from '../src/proposals/ProposalsPage.js';
import * as proposalsModule from '../src/proposals/index.js';
import type { ProposalsApi } from '../src/proposals/index.js';
import type { ProposalEvalView, ProposalView } from '../src/proposals/types.js';

/**
 * Server-rendered Proposals page (task P13.09): one card per proposal
 * with kind, state, change diff, evidence events and replay numbers,
 * owner-only approve, reject with reason and ask-for-changes actions,
 * plus the not-decidable explanation, in both languages.
 */

const CREATED_AT = '2026-12-01T10:00:00.000Z';

const UNUSED_API: ProposalsApi = {
  listProposals: () => Promise.resolve([]),
  decide: () => Promise.reject(new Error('A static render must not decide a proposal.')),
};

/**
 * Builds one replay evaluation row for the render fixtures.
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
 * Builds one proposal view for the render fixtures.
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
    evals: [
      evalView(),
      evalView({ id: 'pe-2', metric: 'caption-edit-distance', baseline: 4, candidate: 1 }),
      evalView({
        id: 'pe-3',
        metric: 'take-agreement',
        baseline: 0.5,
        candidate: 0.8,
      }),
      evalView({
        id: 'pe-4',
        metric: 'judge-preference',
        baseline: null,
        candidate: null,
        judgePreference: 'candidate',
      }),
    ],
    ...overrides,
  };
}

describe('proposals barrel', () => {
  it('exports the page and the pure helpers', () => {
    expect(proposalsModule.ProposalsPage).toBe(ProposalsPage);
    expect(typeof proposalsModule.createProposalsApiClient).toBe('function');
    expect(typeof proposalsModule.summariseReplayEvals).toBe('function');
  });
});

describe('ProposalsPage render', () => {
  it('shows evidence, change, replay numbers and owner actions for a ready proposal', () => {
    const html = renderToStaticMarkup(
      createElement(ProposalsPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'owner',
        initialProposals: [proposalView()],
      }),
    );
    expect(html).toContain('data-testid="proposals-page"');
    expect(html).toContain('Proposals');
    expect(html).toContain('data-testid="proposal-card"');
    expect(html).toContain('Highlight numbers in red');
    expect(html).toContain('Playbook');
    expect(html).toContain('Ready');
    expect(html).toContain('data-testid="proposal-change"');
    expect(html).toContain('>station</span>: captions');
    expect(html).toContain('data-testid="proposal-evidence"');
    expect(html).toContain('3 feedback events');
    expect(html).toContain('data-testid="proposal-evidence-id"');
    expect(html).toContain('ev-1');
    expect(html).toContain('data-testid="proposal-replay"');
    expect(html).toContain('Cut points');
    expect(html).toContain('Caption text');
    expect(html).toContain('Take agreement');
    expect(html).toContain('Judge preference');
    expect(html).toContain('Better');
    expect(html).toContain('data-testid="proposal-decision-form-p-1"');
    expect(html).toContain('data-testid="proposal-note-p-1"');
    expect(html).toContain('data-testid="proposal-approve-p-1"');
    expect(html).toContain('data-testid="proposal-reject-p-1"');
    expect(html).toContain('data-testid="proposal-ask-p-1"');
    expect(html).toContain('Approve proposal');
    expect(html).toContain('Reject with reason');
    expect(html).toContain('Ask for a change');
  });

  it('hides the decision form from a non-owner and says who may decide', () => {
    const html = renderToStaticMarkup(
      createElement(ProposalsPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'approver',
        initialProposals: [proposalView()],
      }),
    );
    expect(html).toContain('data-testid="proposals-owner-hint"');
    expect(html).toContain('Only an owner can decide a proposal.');
    expect(html).not.toContain('data-testid="proposal-decision-form-p-1"');
  });

  it('explains why approval is blocked while still allowing reject and ask-for-changes', () => {
    const html = renderToStaticMarkup(
      createElement(ProposalsPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'owner',
        initialProposals: [proposalView({ evals: [] })],
      }),
    );
    expect(html).toContain('data-testid="proposal-not-decidable"');
    expect(html).toContain('This proposal cannot be approved yet.');
    expect(html).toContain('No replay numbers yet.');
    expect(html).toContain('data-testid="proposal-decision-form-p-1"');
    expect(html).toMatch(/data-testid="proposal-approve-p-1"[^>]*disabled/u);
    expect(html).not.toMatch(/data-testid="proposal-reject-p-1"[^>]*disabled/u);
    expect(html).not.toMatch(/data-testid="proposal-ask-p-1"[^>]*disabled/u);
  });

  it('shows reject and ask-for-changes for an owner on a draft and hides actions on a rejected card', () => {
    const draft = renderToStaticMarkup(
      createElement(ProposalsPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'owner',
        initialProposals: [proposalView({ state: 'draft', evals: [], evidenceEventIds: [] })],
      }),
    );
    expect(draft).toContain('data-testid="proposal-decision-form-p-1"');
    expect(draft).toContain('data-testid="proposal-reject-p-1"');
    expect(draft).toContain('data-testid="proposal-ask-p-1"');
    expect(draft).toMatch(/data-testid="proposal-approve-p-1"[^>]*disabled/u);
    expect(draft).toContain('The proposal is not ready for approval.');

    const rejected = renderToStaticMarkup(
      createElement(ProposalsPage, {
        api: UNUSED_API,
        language: 'en',
        role: 'owner',
        initialProposals: [
          proposalView({
            state: 'rejected',
            evals: [],
            evidenceEventIds: [],
            decidedNote: 'Not this series.',
          }),
        ],
      }),
    );
    expect(rejected).toContain('Rejected');
    expect(rejected).toContain('Not this series.');
    expect(rejected).not.toContain('data-testid="proposal-not-decidable"');
    expect(rejected).not.toContain('data-testid="proposal-decision-form-p-1"');
  });

  it('renders Persian change values and diff lines in the UI direction', () => {
    const html = renderToStaticMarkup(
      createElement(ProposalsPage, {
        api: UNUSED_API,
        language: 'fa',
        role: 'viewer',
        initialProposals: [
          proposalView({
            change: { diff: '- قانون قدیمی\n+ قانون تازه' },
          }),
          proposalView({
            id: 'p-2',
            change: { rule: 'اعداد را قرمز کن', station: 'captions' },
          }),
        ],
      }),
    );
    expect(html).toContain('- قانون قدیمی');
    expect(html).toContain('+ قانون تازه');
    expect(html).toContain('اعداد را قرمز کن');
    expect(html).not.toContain('<span class="latin-island">- قانون قدیمی</span>');
    expect(html).not.toContain('<span class="latin-island">اعداد را قرمز کن</span>');
    expect(html).toContain('<span class="latin-island">rule</span>: اعداد را قرمز کن');
  });

  it('renders the empty state and Persian labels without dash characters', () => {
    const empty = renderToStaticMarkup(
      createElement(ProposalsPage, { api: UNUSED_API, language: 'en', initialProposals: [] }),
    );
    expect(empty).toContain('data-testid="proposals-empty"');
    expect(empty).toContain('There are no proposals yet.');

    const html = renderToStaticMarkup(
      createElement(ProposalsPage, {
        api: UNUSED_API,
        language: 'fa',
        role: 'owner',
        initialProposals: [proposalView()],
      }),
    );
    expect(html).toContain('پیشنهادها');
    expect(html).toContain('دستورالعمل');
    expect(html).toContain('آماده');
    expect(html).toContain('تصویب پیشنهاد');
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
  });
});
