import { describe, expect, it } from 'vitest';

import { InMemoryProposalStore, runLearningPass } from '../src/proposals/index.js';
import {
  makeCandidate,
  makeFeedbackEvent,
  recordingIssueEvents,
  scriptedLearningAgent,
} from './proposals-helpers.js';

/** Fixed clock for deterministic proposal stamps. */
const NOW = (): Date => new Date('2026-12-15T09:00:00.000Z');

describe('learning pass guards (P13.05)', () => {
  it('writes nothing when the agent output fails validation', async () => {
    const store = new InMemoryProposalStore();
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
    const store = new InMemoryProposalStore();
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
    const store = new InMemoryProposalStore();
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
});
