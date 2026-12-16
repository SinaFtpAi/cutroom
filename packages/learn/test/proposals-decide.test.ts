import { describe, expect, it } from 'vitest';

import {
  PROPOSAL_DECISION_INVALID_CODE,
  PROPOSAL_DECISION_ROLE_CODE,
  decideProposal,
} from '../src/proposals/decide.js';
import type { ProposalDecisionActor } from '../src/proposals/decide.js';
import {
  OWNER,
  expectDecisionError,
  makeHarness,
  makeProposal,
} from './proposals-decide-harness.js';

describe('deciding proposals (P13.08)', () => {
  it('lets only owners decide', async () => {
    const roles: ProposalDecisionActor[] = [
      { userId: 'approver-1', role: 'approver' },
      { userId: 'operator-1', role: 'operator' },
      { userId: 'viewer-1', role: 'viewer' },
      { userId: 'someone', isOwner: false },
    ];
    for (const actor of roles) {
      const harness = makeHarness();
      await expectDecisionError(
        { ...harness.input, decision: 'approved', actor },
        PROPOSAL_DECISION_ROLE_CODE,
      );
      expect(harness.published).toHaveLength(0);
      expect(harness.learningRequests).toHaveLength(0);
      expect(harness.currentProposal().state).toBe('ready');
    }
  });

  it('refuses a decision from a blank account id', async () => {
    const blank = makeHarness();
    await expectDecisionError(
      { ...blank.input, decision: 'rejected', actor: { userId: '  ', isOwner: true }, note: 'No' },
      PROPOSAL_DECISION_INVALID_CODE,
    );
  });

  it('accepts an owner flagged by isOwner even without a role', async () => {
    const harness = makeHarness();
    const result = await decideProposal({
      ...harness.input,
      decision: 'rejected',
      actor: { userId: 'owner-2', isOwner: true },
      note: 'Not now.',
    });
    expect(result.status).toBe('rejected');
    expect(harness.currentProposal().decidedBy).toBe('owner-2');
  });

  it('stores a rejection reason with no format version', async () => {
    const harness = makeHarness();
    const result = await decideProposal({
      ...harness.input,
      decision: 'rejected',
      actor: OWNER,
      note: '  Too risky for this series.  ',
    });

    expect(result.status).toBe('rejected');
    expect(harness.published).toHaveLength(0);
    expect(harness.learningRequests).toHaveLength(0);
    expect(harness.currentProposal()).toMatchObject({
      state: 'rejected',
      decidedBy: 'owner-1',
      decidedNote: 'Too risky for this series.',
      formatVersionId: null,
    });
  });

  it('requires a rejection reason', async () => {
    const harness = makeHarness();
    await expectDecisionError(
      { ...harness.input, decision: 'rejected', actor: OWNER, note: '   ' },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(harness.currentProposal().state).toBe('ready');
  });

  it('sends an ask-for-changes reason back to the learning agent', async () => {
    const harness = makeHarness();
    const result = await decideProposal({
      ...harness.input,
      decision: 'changes',
      actor: OWNER,
      note: '  Name the station in the rule.  ',
    });

    expect(result.status).toBe('changes');
    expect(harness.published).toHaveLength(0);
    expect(harness.learningRequests).toEqual([
      {
        proposalId: 'proposal-1',
        formatId: 'format-1',
        reason: 'Name the station in the rule.',
        actorId: 'owner-1',
      },
    ]);
    expect(harness.currentProposal()).toMatchObject({
      state: 'changes',
      decidedBy: 'owner-1',
      decidedNote: 'Name the station in the rule.',
      formatVersionId: null,
    });
  });

  it('requires an ask-for-changes reason and leaves state unchanged when send-back fails', async () => {
    const missing = makeHarness();
    await expectDecisionError(
      { ...missing.input, decision: 'changes', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(missing.learningRequests).toHaveLength(0);

    const failing = makeHarness(makeProposal(), {
      sendBack: () => Promise.reject(new Error('learning agent unavailable')),
    });
    await expect(
      decideProposal({
        ...failing.input,
        decision: 'changes',
        actor: OWNER,
        note: 'Try again with evidence.',
      }),
    ).rejects.toThrow('learning agent unavailable');
    expect(failing.currentProposal()).toMatchObject({
      state: 'ready',
      decidedBy: null,
      decidedNote: null,
    });
  });

  it('refuses to decide an unknown or already decided proposal', async () => {
    const unknown = makeHarness();
    await expectDecisionError(
      { ...unknown.input, proposalId: 'missing', decision: 'rejected', actor: OWNER, note: 'No' },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    const decided = makeHarness(makeProposal('proposal-done', { state: 'approved' }));
    await expectDecisionError(
      {
        ...decided.input,
        proposalId: 'proposal-done',
        decision: 'rejected',
        actor: OWNER,
        note: 'No',
      },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(decided.published).toHaveLength(0);
  });

  it('returns aborted without touching ports when the signal is already aborted', async () => {
    const harness = makeHarness();
    const controller = new AbortController();
    controller.abort();
    const result = await decideProposal({
      ...harness.input,
      decision: 'approved',
      actor: OWNER,
      signal: controller.signal,
    });
    expect(result).toEqual({ status: 'aborted' });
    expect(harness.published).toHaveLength(0);
  });

  it('returns aborted when a port aborts the signal mid-decision', async () => {
    const afterFind = makeHarness();
    const findController = new AbortController();
    afterFind.input.store.findById = () => {
      findController.abort();
      return Promise.resolve(makeProposal());
    };
    expect(
      await decideProposal({
        ...afterFind.input,
        decision: 'approved',
        actor: OWNER,
        signal: findController.signal,
      }),
    ).toEqual({ status: 'aborted' });

    const sendController = new AbortController();
    const afterChangesSend = makeHarness(makeProposal(), {
      sendBack: () => {
        sendController.abort();
        return Promise.resolve();
      },
    });
    expect(
      await decideProposal({
        ...afterChangesSend.input,
        decision: 'changes',
        actor: OWNER,
        note: 'Clarify.',
        signal: sendController.signal,
      }),
    ).toEqual({ status: 'aborted' });
    expect(afterChangesSend.currentProposal().state).toBe('ready');
  });
});
