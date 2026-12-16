import { describe, expect, it } from 'vitest';

import {
  InMemoryTriageDraftStore,
  TRIAGE_OUTPUT_INVALID_CODE,
  runTriage,
} from '../src/triage/index.js';
import type {
  IssueTriageDraft,
  TriageAgentOutput,
  TriageAgentRunner,
  TriageBundle,
  TriageIssueEventRow,
  TriageIssueRow,
} from '../src/triage/index.js';
import {
  makeEvent,
  makeIssue,
  makeTaskProposal,
  makeValidOutput,
  scriptedTriageAgent,
} from './triage-helpers.js';

/** Fixed clock for deterministic draft stamps. */
const NOW = (): Date => new Date('2026-12-15T09:00:00.000Z');

/**
 * Seeds issues covering every state and expectation of the triage run:
 * two related open failures, one open idea, one wontfix, one owner-marked
 * fix and one already fixed issue.
 *
 * @returns Issues and events for the done-when scenario.
 */
function seededIssuesAndEvents(): {
  issues: TriageIssueRow[];
  events: TriageIssueEventRow[];
} {
  const issues: TriageIssueRow[] = [
    makeIssue('issue-caption-a', {
      title: 'Caption line overflows the safe zone',
      firstSeen: '2026-12-14T10:00:00.000Z',
      lastSeen: '2026-12-14T12:00:00.000Z',
      count: 2,
    }),
    makeIssue('issue-caption-b', {
      title: 'Caption text overflows the safe zone',
      firstSeen: '2026-12-14T10:01:00.000Z',
      lastSeen: '2026-12-14T10:01:00.000Z',
      nearDuplicates: [{ fingerprint: 'a'.repeat(64), ratio: 0.9 }],
    }),
    makeIssue('issue-idea', {
      title: 'Add a diagonal transition',
      firstSeen: '2026-12-14T10:02:00.000Z',
      lastSeen: '2026-12-14T10:02:00.000Z',
    }),
    makeIssue('issue-wontfix', {
      state: 'wontfix',
      title: 'Old issue',
      firstSeen: '2026-12-13T10:00:00.000Z',
      lastSeen: '2026-12-13T10:00:00.000Z',
    }),
    makeIssue('issue-fix', {
      state: 'fix',
      title: 'Caption font is missing on the final render',
      code: 'CR-E6102',
      firstSeen: '2026-12-14T10:03:00.000Z',
      lastSeen: '2026-12-14T10:03:00.000Z',
    }),
    makeIssue('issue-fixed', {
      state: 'fixed',
      title: 'Already closed issue',
      firstSeen: '2026-12-12T10:00:00.000Z',
      lastSeen: '2026-12-12T10:00:00.000Z',
      fixCommit: 'abc1234',
      fixTest: 'packages/example/test/fix.test.ts',
    }),
  ];
  const events: TriageIssueEventRow[] = [
    makeEvent('event-a1', 'issue-caption-a', {
      editId: 'edit-reel-15',
      frame: 120,
      text: 'Caption line overflows the safe zone.',
      at: '2026-12-14T10:00:00.000Z',
    }),
    makeEvent('event-a2', 'issue-caption-a', {
      editId: 'edit-reel-16',
      frame: 150,
      text: 'Caption line overflows the safe zone.',
      at: '2026-12-14T12:00:00.000Z',
    }),
    makeEvent('event-b1', 'issue-caption-b', {
      editId: 'edit-reel-17',
      frame: 180,
      text: 'Caption text overflows the safe zone.',
      at: '2026-12-14T10:01:00.000Z',
    }),
    makeEvent('event-idea', 'issue-idea', {
      kind: 'idea',
      source: 'agent',
      editId: 'edit-reel-18',
      text: 'An idea for a diagonal transition.',
      at: '2026-12-14T10:02:00.000Z',
    }),
    makeEvent('event-fix', 'issue-fix', {
      editId: 'edit-reel-20',
      text: 'Caption font is missing on the final render.',
      at: '2026-12-14T10:03:00.000Z',
    }),
    makeEvent('event-fixed', 'issue-fixed', {
      editId: 'edit-reel-01',
      at: '2026-12-12T10:00:00.000Z',
    }),
  ];
  return { issues, events };
}

/**
 * Builds the scripted agent output for the seeded scenario: related
 * caption issues grouped and merged into the first, one task draft per
 * fix candidate, and no draft for the idea.
 *
 * @returns The structured triage output.
 */
function seededOutput(): TriageAgentOutput {
  return {
    groups: [
      {
        title: 'Caption overflow',
        issueIds: ['issue-caption-a', 'issue-caption-b'],
        reason: 'Both report the caption layer overflowing the safe zone.',
      },
      {
        title: 'Ideas for the owner',
        issueIds: ['issue-idea'],
        reason: 'Idea events always wait for the owner verdict.',
      },
      {
        title: 'Missing font',
        issueIds: ['issue-fix'],
        reason: 'Owner marked the issue fix.',
      },
    ],
    mergeSuggestions: [
      {
        issueId: 'issue-caption-b',
        targetIssueId: 'issue-caption-a',
        reason: 'The titles describe the same caption overflow.',
        similarity: 0.9,
      },
    ],
    taskDrafts: [
      makeTaskProposal('issue-caption-a'),
      makeTaskProposal('issue-caption-b'),
      makeTaskProposal('issue-fix'),
    ],
  };
}

/**
 * Finds one stored draft by issue id.
 *
 * @param drafts - Stored drafts.
 * @param issueId - Issue id to locate.
 * @returns The matching draft.
 */
function draftFor(drafts: readonly IssueTriageDraft[], issueId: string): IssueTriageDraft {
  const draft = drafts.find((item) => item.issueId === issueId);
  if (draft === undefined) {
    throw new Error(`Expected a draft for ${issueId}.`);
  }
  return draft;
}

describe('runTriage', () => {
  it('gives seeded issues one merge suggestion and one task draft each where expected', async () => {
    const { issues, events } = seededIssuesAndEvents();
    const issuesBefore = structuredClone(issues);
    const eventsBefore = structuredClone(events);
    const { agent, lastBundle } = scriptedTriageAgent(JSON.stringify(seededOutput()));
    const store = new InMemoryTriageDraftStore();
    const result = await runTriage({ issues, events, agent, store, now: NOW });
    expect(result.status).toBe('done');
    expect(lastBundle()?.issues.map((item) => item.issue.id)).toEqual([
      'issue-caption-a',
      'issue-caption-b',
      'issue-idea',
      'issue-fix',
    ]);
    expect(lastBundle()?.fixCandidateIssueIds).toEqual([
      'issue-caption-a',
      'issue-caption-b',
      'issue-fix',
    ]);
    if (result.status !== 'done') {
      throw new Error('Expected a completed triage run.');
    }
    expect(result.consideredIssueIds).toEqual([
      'issue-caption-a',
      'issue-caption-b',
      'issue-idea',
      'issue-fix',
    ]);
    expect(result.drafts).toHaveLength(4);
    const stored = await store.list();
    expect(stored.map((draft) => draft.issueId)).toEqual([
      'issue-caption-a',
      'issue-caption-b',
      'issue-idea',
      'issue-fix',
    ]);
    expect(stored.every((draft) => draft.createdAt === '2026-12-15T09:00:00.000Z')).toBe(true);
    // Exactly one merge suggestion: the near-duplicate points at the canonical issue.
    expect(stored.filter((draft) => draft.mergeSuggestion !== null)).toHaveLength(1);
    const draftB = draftFor(stored, 'issue-caption-b');
    expect(draftB.mergeSuggestion).toEqual({
      issueId: 'issue-caption-b',
      targetIssueId: 'issue-caption-a',
      reason: 'The titles describe the same caption overflow.',
      similarity: 0.9,
    });
    const draftA = draftFor(stored, 'issue-caption-a');
    expect(draftA.mergeSuggestion).toBeNull();
    expect(draftA.groupTitle).toBe('Caption overflow');
    // One task draft per fix candidate, including the owner-marked fix;
    // the idea gets a group but no task draft.
    const taskDrafts = stored.filter((draft) => draft.taskDraft !== null);
    expect(taskDrafts.map((draft) => draft.issueId)).toEqual([
      'issue-caption-a',
      'issue-caption-b',
      'issue-fix',
    ]);
    const draftIdea = draftFor(stored, 'issue-idea');
    expect(draftIdea.taskDraft).toBeNull();
    expect(draftIdea.mergeSuggestion).toBeNull();
    const draftFix = draftFor(stored, 'issue-fix');
    expect(draftFix.taskDraft?.failingEdit).toBe('edit-reel-20');
    const captionDraft = draftA.taskDraft;
    expect(captionDraft?.failingEdit).toBe('edit-reel-15');
    expect(captionDraft?.failingEventIds).toEqual(['event-a1']);
    expect(captionDraft?.taskText).toContain('### TBD-issue-caption-a');
    expect(captionDraft?.taskText).toContain('`edit-reel-15`');
    expect(captionDraft?.taskText).toContain('event-a1');
    expect(captionDraft?.taskText).toContain('**Tests:**');
    // Only drafts were written: issue state and verdict fields stay
    // untouched, and closed issues never enter the run.
    expect(issues).toEqual(issuesBefore);
    expect(events).toEqual(eventsBefore);
    expect(stored.some((draft) => draft.issueId === 'issue-wontfix')).toBe(false);
    expect(stored.some((draft) => draft.issueId === 'issue-fixed')).toBe(false);
  });

  it('writes nothing when the agent output is invalid', async () => {
    const { issues, events } = seededIssuesAndEvents();
    const output = seededOutput();
    output.taskDrafts = output.taskDrafts.filter((draft) => draft.issueId !== 'issue-fix');
    const { agent } = scriptedTriageAgent(JSON.stringify(output));
    const store = new InMemoryTriageDraftStore();
    const result = await runTriage({ issues, events, agent, store, now: NOW });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.code).toBe(TRIAGE_OUTPUT_INVALID_CODE);
      expect(result.hint.length).toBeGreaterThan(0);
      expect(result.validationIssues.some((issue) => issue.message.includes('issue-fix'))).toBe(
        true,
      );
    }
    expect(await store.list()).toEqual([]);
  });

  it('triages a crash issue with a null editId as group-only instead of invalid', async () => {
    const issue = makeIssue('issue-no-edit', { title: 'Crash with no edit id' });
    const event = makeEvent('event-no-edit', issue.id, { kind: 'crash', editId: null });
    const output = makeValidOutput([issue.id], []);
    const { agent, lastBundle } = scriptedTriageAgent(JSON.stringify(output));
    const store = new InMemoryTriageDraftStore();
    const result = await runTriage({
      issues: [issue],
      events: [event],
      agent,
      store,
      now: NOW,
    });
    expect(lastBundle()?.fixCandidateIssueIds).toEqual([]);
    expect(lastBundle()?.issues[0]?.fixCandidate).toBe(false);
    expect(result.status).toBe('done');
    if (result.status === 'done') {
      expect(result.consideredIssueIds).toEqual(['issue-no-edit']);
      expect(result.drafts).toHaveLength(1);
      expect(result.drafts[0]?.groupTitle).toBe('Related failures');
      expect(result.drafts[0]?.taskDraft).toBeNull();
    }
    expect((await store.get('issue-no-edit'))?.taskDraft).toBeNull();
  });

  it('does not call the agent when there is nothing new to triage', async () => {
    const issues = [
      makeIssue('closed-a', { state: 'wontfix' }),
      makeIssue('closed-b', { state: 'fixed' }),
    ];
    let called = false;
    const agent: TriageAgentRunner = {
      run: () => {
        called = true;
        return Promise.resolve('{}');
      },
    };
    const store = new InMemoryTriageDraftStore();
    const result = await runTriage({ issues, events: [], agent, store, now: NOW });
    expect(result).toEqual({
      status: 'done',
      consideredIssueIds: [],
      groups: [],
      drafts: [],
    });
    expect(called).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it('stops before calling the agent when the signal is already aborted', async () => {
    const { issues, events } = seededIssuesAndEvents();
    let called = false;
    const agent: TriageAgentRunner = {
      run: () => {
        called = true;
        return Promise.resolve('{}');
      },
    };
    const store = new InMemoryTriageDraftStore();
    const controller = new AbortController();
    controller.abort();
    const result = await runTriage({
      issues,
      events,
      agent,
      store,
      signal: controller.signal,
      now: NOW,
    });
    expect(result).toEqual({ status: 'aborted' });
    expect(called).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it('writes no drafts when the signal aborts while the agent runs', async () => {
    const { issues, events } = seededIssuesAndEvents();
    const controller = new AbortController();
    const outputText = JSON.stringify(seededOutput());
    const { agent } = scriptedTriageAgent(() => {
      controller.abort();
      return outputText;
    });
    const store = new InMemoryTriageDraftStore();
    const result = await runTriage({
      issues,
      events,
      agent,
      store,
      signal: controller.signal,
      now: NOW,
    });
    expect(result).toEqual({ status: 'aborted' });
    expect(await store.list()).toEqual([]);
  });

  it('passes the bundle to the agent and replays an owning issue id in the result', async () => {
    const { issues, events } = seededIssuesAndEvents();
    const seenBundles: TriageBundle[] = [];
    const agent: TriageAgentRunner = {
      run: (bundle) => {
        seenBundles.push(bundle);
        return Promise.resolve(JSON.stringify(seededOutput()));
      },
    };
    const store = new InMemoryTriageDraftStore();
    const result = await runTriage({ issues, events, agent, store, now: NOW });
    expect(seenBundles).toHaveLength(1);
    expect(seenBundles[0]?.promptText).toContain('issue-caption-a');
    expect(seenBundles[0]?.promptText).toContain('edit-reel-15');
    expect(result.status).toBe('done');
  });
});

describe('InMemoryTriageDraftStore', () => {
  it('keeps one draft per issue, overwrites in place and returns copies', async () => {
    const store = new InMemoryTriageDraftStore();
    const first: IssueTriageDraft = {
      issueId: 'issue-a',
      groupTitle: 'First group',
      mergeSuggestion: null,
      taskDraft: null,
      createdAt: '2026-12-15T09:00:00.000Z',
    };
    await store.save(first);
    const stored = await store.get('issue-a');
    expect(stored).toEqual(first);
    if (stored !== undefined) {
      stored.groupTitle = 'Mutated copy';
    }
    expect((await store.get('issue-a'))?.groupTitle).toBe('First group');
    const replacement: IssueTriageDraft = {
      ...first,
      groupTitle: 'Replacement group',
      createdAt: '2026-12-15T10:00:00.000Z',
    };
    await store.save(replacement);
    expect(await store.list()).toEqual([replacement]);
    expect(await store.get('missing')).toBeUndefined();
  });
});
