import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** Repository root, resolved from this test file (`packages/learn/test/`). */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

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

  it('hands engine-issue proposals to the issue loop as issue events, not proposals', async () => {
    const event = makeFeedbackEvent('fb-1', {
      station: 'final',
      text: 'The captions node drops a highlight after a cut.',
    });
    const candidate = {
      kind: 'engine-issue' as const,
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
    const store = makeStore();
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
    });
    expect(result.status).toBe('done');
    if (result.status !== 'done') {
      throw new Error('Expected the learning pass to finish.');
    }
    expect(result.proposals).toEqual([]);
    expect(result.issueEvents).toHaveLength(1);
    await expect(store.list()).resolves.toEqual([]);
    expect(issueEvents.recorded()).toEqual([
      {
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
      },
    ]);
  });

  it('writes nothing when the agent output fails validation', async () => {
    const store = makeStore();
    const issueEvents = recordingIssueEvents();
    const scripted = scriptedLearningAgent(
      JSON.stringify({
        proposals: [
          {
            kind: 'unknown',
            title: 'Broken candidate',
            change: { rule: 'Nope' },
            evidenceEventIds: ['fb-missing'],
          },
        ],
      }),
    );
    const result = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [makeFeedbackEvent('fb-1')],
      proposals: [],
      agent: scripted.agent,
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      now: NOW,
    });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.validationIssues.length).toBeGreaterThanOrEqual(2);
    }
    await expect(store.list()).resolves.toEqual([]);
    expect(issueEvents.recorded()).toEqual([]);
  });

  it('returns aborted without calling the agent or writing when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const store = makeStore();
    const issueEvents = recordingIssueEvents();
    let called = false;
    const result = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [makeFeedbackEvent('fb-1')],
      proposals: [],
      agent: {
        run: () => {
          called = true;
          return Promise.resolve('{"proposals":[]}');
        },
      },
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      signal: controller.signal,
      now: NOW,
    });
    expect(result).toEqual({ status: 'aborted' });
    expect(called).toBe(false);
    await expect(store.list()).resolves.toEqual([]);
  });

  it('returns aborted and writes nothing when aborted while the agent runs', async () => {
    const controller = new AbortController();
    const store = makeStore();
    const issueEvents = recordingIssueEvents();
    const result = await runLearningPass({
      formatId: 'format-1',
      preset: {},
      playbook: '# Playbook',
      feedbackEvents: [makeFeedbackEvent('fb-1')],
      proposals: [],
      agent: {
        run: () => {
          controller.abort();
          return Promise.resolve(JSON.stringify({ proposals: [makeCandidate()] }));
        },
      },
      proposalStore: store,
      issueEventRecorder: issueEvents.recorder,
      signal: controller.signal,
      now: NOW,
    });
    expect(result).toEqual({ status: 'aborted' });
    await expect(store.list()).resolves.toEqual([]);
    expect(issueEvents.recorded()).toEqual([]);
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

describe('learning skill (P13.05)', () => {
  it('ships the generic learning skill with evidence and rejected-proposal rules', () => {
    const skillPath = join(repoRoot, 'skills', 'cutroom-learn', 'SKILL.md');
    const text = readFileSync(skillPath, 'utf8');
    expect(text).toMatch(/^---\nname: cutroom-learn\n/u);
    expect(text).toContain('Done when');
    expect(text).toContain('evidenceEventIds');
    expect(text).toContain('rejected');
    expect(text).toContain('engine-issue');
    expect(text).toContain('never');
    expect(text).not.toMatch(/[\u2013\u2014]/u);
  });
});
