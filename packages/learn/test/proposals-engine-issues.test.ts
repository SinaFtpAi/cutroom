import { describe, expect, it } from 'vitest';

import { InMemoryProposalStore, runLearningPass } from '../src/proposals/index.js';
import type { LearningIssueEventInput, LearningProposalCandidate } from '../src/proposals/index.js';
import {
  makeFeedbackEvent,
  recordingIssueEvents,
  scriptedLearningAgent,
} from './proposals-helpers.js';

/** Fixed clock for deterministic proposal stamps. */
const NOW = (): Date => new Date('2026-12-15T09:00:00.000Z');

/**
 * Builds one engine-issue candidate with its detail fields for the
 * engine-issue tests.
 *
 * @returns The candidate proposed for event `fb-1`.
 */
function engineIssueCandidate(): LearningProposalCandidate {
  return {
    kind: 'engine-issue',
    title: 'Captions node drops a highlight after a cut',
    change: {
      code: 'CR-E6102',
      nodeKind: 'captions',
      frame: 42,
      editId: 'edit-reel-15',
      presetFamily: 'demo/reel',
    },
    evidenceEventIds: ['fb-1'],
  };
}

/**
 * Builds the expected issue event input for {@link engineIssueCandidate}.
 *
 * @param candidate - Engine-issue candidate recorded.
 * @returns The issue event input the recorder receives.
 */
function expectedIssueEvent(candidate: LearningProposalCandidate): LearningIssueEventInput {
  return {
    kind: 'wrong',
    text: 'Captions node drops a highlight after a cut',
    code: 'CR-E6102',
    nodeKind: 'captions',
    editId: 'edit-reel-15',
    frame: 42,
    presetFamily: 'demo/reel',
    data: {
      formatId: 'format-1',
      proposalKind: 'engine-issue',
      title: 'Captions node drops a highlight after a cut',
      evidenceEventIds: ['fb-1'],
      change: candidate.change,
      source: 'learning',
    },
  };
}

describe('learning pass engine-issue proposals (P13.05)', () => {
  it('stores the engine-issue proposal and records its issue event', async () => {
    const event = makeFeedbackEvent('fb-1', {
      station: 'final',
      text: 'The captions node drops a highlight after a cut.',
    });
    const candidate = engineIssueCandidate();
    const store = new InMemoryProposalStore();
    const issueEvents = recordingIssueEvents();
    const scripted = scriptedLearningAgent(JSON.stringify({ proposals: [candidate] }));
    const result = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [event],
      proposals: [],
      agent: scripted.agent,
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      now: NOW,
      idFactory: () => 'proposal-1',
    });
    expect(result.status).toBe('done');
    if (result.status !== 'done') {
      throw new Error('Expected the learning pass to finish.');
    }
    const expectedRow = {
      id: 'proposal-1',
      formatId: 'format-1',
      kind: 'engine-issue' as const,
      title: candidate.title,
      change: candidate.change,
      evidenceEventIds: ['fb-1'],
      state: 'draft' as const,
      decidedBy: null,
      decidedNote: null,
      formatVersionId: null,
      createdAt: '2026-12-15T09:00:00.000Z',
    };
    expect(result.proposals).toEqual([expectedRow]);
    await expect(store.list()).resolves.toEqual([expectedRow]);
    expect(result.issueEvents).toEqual([expectedIssueEvent(candidate)]);
    expect(issueEvents.recorded()).toEqual([expectedIssueEvent(candidate)]);
  });

  it('leaves no open events for a second pass and does not re-record the issue event', async () => {
    const event = makeFeedbackEvent('fb-1', { station: 'final' });
    const candidate = engineIssueCandidate();
    const store = new InMemoryProposalStore();
    const issueEvents = recordingIssueEvents();
    let agentCalls = 0;
    const agent = {
      run: () => {
        agentCalls += 1;
        return Promise.resolve(JSON.stringify({ proposals: [candidate] }));
      },
    };
    const first = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [event],
      proposals: [],
      agent,
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      now: NOW,
      idFactory: () => 'proposal-1',
    });
    expect(first.status).toBe('done');

    const second = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [event],
      proposals: await store.list(),
      agent,
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      now: NOW,
      idFactory: () => 'proposal-2',
    });
    expect(agentCalls).toBe(1);
    expect(second).toEqual({
      status: 'done',
      formatId: 'format-1',
      openEventIds: [],
      proposals: [],
      issueEvents: [],
      skipped: [],
    });
    await expect(store.list()).resolves.toHaveLength(1);
    expect(issueEvents.recorded()).toHaveLength(1);
  });
});
