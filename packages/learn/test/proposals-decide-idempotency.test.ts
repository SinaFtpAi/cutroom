import { describe, expect, it } from 'vitest';

import { decideProposal } from '../src/proposals/decide.js';
import { OWNER, makeHarness } from './proposals-decide-harness.js';

describe('idempotent decision side effects (P13.08)', () => {
  it('retries approval after a failed state write without publishing a second version', async () => {
    const harness = makeHarness();
    const originalUpdate = harness.store.updateDecision.bind(harness.store);
    let attempts = 0;
    harness.input.store.updateDecision = (id, patch, signal) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error('state write failed'));
      }
      return originalUpdate(id, patch, signal);
    };

    await expect(
      decideProposal({ ...harness.input, decision: 'approved', actor: OWNER }),
    ).rejects.toThrow('state write failed');
    expect(harness.published).toHaveLength(1);
    expect(harness.currentProposal().state).toBe('ready');

    const retry = await decideProposal({ ...harness.input, decision: 'approved', actor: OWNER });
    expect(retry.status).toBe('approved');
    expect(harness.published).toHaveLength(1);
    expect(harness.currentProposal()).toMatchObject({
      state: 'approved',
      formatVersionId: harness.published[0]?.id,
    });
    if (retry.status === 'approved') {
      expect(retry.formatVersionId).toBe(harness.published[0]?.id);
      expect(retry.formatVersion.playbook.match(/Highlight numbers in red\./gu) ?? []).toHaveLength(
        1,
      );
    }
  });

  it('retries approval after an abort following publish and reuses the published version', async () => {
    const harness = makeHarness();
    const originalPublish = harness.formatVersions.publishFormatVersion.bind(
      harness.formatVersions,
    );
    const controller = new AbortController();
    harness.input.formatVersions.publishFormatVersion = async (formatId, input, signal) => {
      const published = await originalPublish(formatId, input, signal);
      controller.abort();
      return published;
    };

    const first = await decideProposal({
      ...harness.input,
      decision: 'approved',
      actor: OWNER,
      signal: controller.signal,
    });
    expect(first).toEqual({ status: 'aborted' });
    expect(harness.published).toHaveLength(1);
    expect(harness.currentProposal().state).toBe('ready');

    const retry = await decideProposal({ ...harness.input, decision: 'approved', actor: OWNER });
    expect(retry.status).toBe('approved');
    expect(harness.published).toHaveLength(1);
    if (retry.status === 'approved') {
      expect(retry.formatVersionId).toBe(harness.published[0]?.id);
      expect(retry.formatVersion.playbook.match(/Highlight numbers in red\./gu) ?? []).toHaveLength(
        1,
      );
    }
  });

  it('retries ask-for-changes after a failed state write without sending twice', async () => {
    const harness = makeHarness();
    const originalUpdate = harness.store.updateDecision.bind(harness.store);
    let attempts = 0;
    harness.input.store.updateDecision = (id, patch, signal) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error('state write failed'));
      }
      return originalUpdate(id, patch, signal);
    };

    await expect(
      decideProposal({
        ...harness.input,
        decision: 'changes',
        actor: OWNER,
        note: 'Clarify the rule.',
      }),
    ).rejects.toThrow('state write failed');
    expect(harness.learningRequests).toHaveLength(1);
    expect(harness.currentProposal().state).toBe('ready');

    const retry = await decideProposal({
      ...harness.input,
      decision: 'changes',
      actor: OWNER,
      note: 'Clarify the rule.',
    });
    expect(retry.status).toBe('changes');
    expect(harness.learningRequests).toHaveLength(1);
    expect(harness.currentProposal()).toMatchObject({
      state: 'changes',
      decidedNote: 'Clarify the rule.',
    });
  });

  it('retries ask-for-changes after an abort following send without sending twice', async () => {
    const harness = makeHarness();
    const originalSend = harness.learningAgent.sendBack.bind(harness.learningAgent);
    const controller = new AbortController();
    harness.input.learningAgent.sendBack = async (request, signal) => {
      await originalSend(request, signal);
      controller.abort();
    };

    const first = await decideProposal({
      ...harness.input,
      decision: 'changes',
      actor: OWNER,
      note: 'Clarify the rule.',
      signal: controller.signal,
    });
    expect(first).toEqual({ status: 'aborted' });
    expect(harness.learningRequests).toHaveLength(1);
    expect(harness.currentProposal().state).toBe('ready');

    const retry = await decideProposal({
      ...harness.input,
      decision: 'changes',
      actor: OWNER,
      note: 'Clarify the rule.',
    });
    expect(retry.status).toBe('changes');
    expect(harness.learningRequests).toHaveLength(1);
    expect(harness.currentProposal().state).toBe('changes');
  });
});
