import { describe, expect, it } from 'vitest';

import { InMemoryProposalStore, runLearningPass } from '../src/proposals/index.js';
import type { LearningBundle, LearningFeedbackEvent } from '../src/proposals/index.js';
import {
  makeCandidate,
  makeFeedbackEvent,
  makeProposal,
  recordingIssueEvents,
  scriptedLearningAgent,
} from './proposals-helpers.js';

/** Fixed clock for deterministic proposal stamps. */
const NOW = (): Date => new Date('2026-12-15T09:00:00.000Z');

/**
 * Seeds six repeated caption notes saying the same thing, the done-when
 * scenario of P13.05.
 *
 * @returns Six feedback events for format-1.
 */
function seededRepeatedNotes(): LearningFeedbackEvent[] {
  return Array.from({ length: 6 }, (_, index) =>
    makeFeedbackEvent(`fb-${String(index + 1)}`, {
      text: 'Highlight numbers in red.',
      station: 'captions',
      createdAt: `2026-12-14T10:0${String(index)}:00.000Z`,
    }),
  );
}

/**
 * Builds a scripted reply that groups the repeated "highlight numbers
 * in red" caption notes into one playbook proposal citing every one.
 *
 * @param bundle - Bundle handed to the learning agent.
 * @returns JSON final message.
 */
function repeatedNoteReply(bundle: LearningBundle): string {
  const evidenceEventIds = bundle.openEvents
    .filter(
      (event) =>
        event.station === 'captions' &&
        event.text.trim().toLowerCase() === 'highlight numbers in red.',
    )
    .map((event) => event.id);
  return JSON.stringify({
    proposals: [
      {
        kind: 'playbook',
        title: 'Highlight caption numbers in red',
        change: { station: 'captions', rule: 'Highlight numbers in red.' },
        evidenceEventIds,
      },
    ],
  });
}

/**
 * Builds a proposal store with deterministic ids.
 *
 * @returns The store.
 */
function makeStore(): InMemoryProposalStore {
  return new InMemoryProposalStore();
}

describe('learning pass run (P13.05)', () => {
  it('turns six repeated caption notes into one playbook proposal citing all six events', async () => {
    const events = [
      ...seededRepeatedNotes(),
      makeFeedbackEvent('fb-other-format', { formatId: 'format-2' }),
    ];
    const store = makeStore();
    const issueEvents = recordingIssueEvents();
    const scripted = scriptedLearningAgent(repeatedNoteReply);
    let idCount = 0;
    const result = await runLearningPass({
      formatId: 'format-1',
      preset: { captions: { highlights: { bad: '#ff0000' } } },
      playbook: '# Playbook\nCaptions use the bad highlight for unsafe words.',
      feedbackEvents: events,
      proposals: [],
      agent: scripted.agent,
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      now: NOW,
      idFactory: () => `proposal-${String(++idCount)}`,
    });

    const expectedIds = events.slice(0, 6).map((event) => event.id);
    const bundle = scripted.lastBundle();
    expect(bundle?.openEvents.map((event) => event.id)).toEqual(expectedIds);
    expect(bundle?.promptText).toContain('Highlight numbers in red.');
    expect(bundle?.promptText).toContain('# Playbook');
    expect(bundle?.promptText).toContain('highlights');
    expect(bundle?.promptText).toContain('fb-1');
    expect(result).toMatchObject({
      status: 'done',
      formatId: 'format-1',
      openEventIds: expectedIds,
      skipped: [],
      issueEvents: [],
    });
    if (result.status !== 'done') {
      throw new Error('Expected the learning pass to finish.');
    }
    expect(result.proposals).toEqual([
      {
        id: 'proposal-1',
        formatId: 'format-1',
        kind: 'playbook',
        title: 'Highlight caption numbers in red',
        change: { station: 'captions', rule: 'Highlight numbers in red.' },
        evidenceEventIds: expectedIds,
        state: 'draft',
        decidedBy: null,
        decidedNote: null,
        formatVersionId: null,
        createdAt: '2026-12-15T09:00:00.000Z',
      },
    ]);
    await expect(store.list()).resolves.toEqual(result.proposals);
    expect(issueEvents.recorded()).toEqual([]);
  });

  it('does not propose a matching rejected idea again', async () => {
    const rejected = makeProposal('rejected-1', {
      kind: 'playbook',
      title: 'Highlight numbers in blue',
      change: { station: 'captions', rule: 'Highlight numbers in blue' },
      evidenceEventIds: ['fb-old'],
      state: 'rejected',
      decidedNote: 'Blue is wrong here.',
    });
    const candidate = makeCandidate({
      kind: 'playbook',
      title: 'highlight numbers in blue',
      change: { rule: 'Highlight numbers in blue', station: 'captions' },
      evidenceEventIds: ['fb-new'],
    });
    const event = makeFeedbackEvent('fb-new', { text: 'Highlight numbers in blue.' });
    const store = makeStore();
    const issueEvents = recordingIssueEvents();
    const scripted = scriptedLearningAgent(JSON.stringify({ proposals: [candidate] }));
    const result = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [event],
      proposals: [rejected],
      agent: scripted.agent,
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      now: NOW,
    });

    expect(scripted.lastBundle()?.rejectedProposals.map((proposal) => proposal.id)).toEqual([
      'rejected-1',
    ]);
    expect(result.status).toBe('done');
    if (result.status !== 'done') {
      throw new Error('Expected the learning pass to finish.');
    }
    expect(result.proposals).toEqual([]);
    expect(result.skipped).toEqual([{ reason: 'rejected', proposal: candidate }]);
    await expect(store.list()).resolves.toEqual([]);
    expect(issueEvents.recorded()).toEqual([]);
  });

  it('writes duplicate candidates once', async () => {
    const event = makeFeedbackEvent('fb-1');
    const candidate = makeCandidate();
    const store = makeStore();
    const issueEvents = recordingIssueEvents();
    const scripted = scriptedLearningAgent(
      JSON.stringify({
        proposals: [candidate, makeCandidate({ title: ' highlight numbers in red ' })],
      }),
    );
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
    expect(result.proposals).toHaveLength(1);
    expect(result.skipped).toEqual([
      {
        reason: 'duplicate',
        proposal: makeCandidate({ title: 'highlight numbers in red' }),
      },
    ]);
  });

  it('skips the agent when the format has no open feedback events', async () => {
    const store = makeStore();
    const issueEvents = recordingIssueEvents();
    const cited = makeProposal('approved-1', {
      state: 'approved',
      evidenceEventIds: ['fb-1'],
    });
    let called = false;
    const result = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [makeFeedbackEvent('fb-1')],
      proposals: [cited],
      agent: {
        run: () => {
          called = true;
          return Promise.resolve('{"proposals":[]}');
        },
      },
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      now: NOW,
    });
    expect(called).toBe(false);
    expect(result).toEqual({
      status: 'done',
      formatId: 'format-1',
      openEventIds: [],
      proposals: [],
      issueEvents: [],
      skipped: [],
    });
  });
});
