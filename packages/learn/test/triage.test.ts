import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  TRIAGE_TASK_SHAPE_FIELDS,
  buildTriageBundle,
  isFixCandidate,
  parseTriageOutputText,
  renderTriageTaskDraft,
  selectTriageIssues,
  validateTaskDraftShape,
  validateTriageOutput,
} from '../src/triage/index.js';
import type { TriageTaskDraftProposal } from '../src/triage/index.js';
import { makeEvent, makeIssue, makeTaskProposal, makeValidOutput } from './triage-helpers.js';

/** Repository root, resolved from this test file (`packages/learn/test/`). */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Builds a bundle from one issue and its event for validation tests.
 *
 * @returns The bundle and issue id used by the bundle.
 */
function singleIssueBundle() {
  const issue = makeIssue('issue-a', {
    title: 'Caption line overflows the safe zone',
    firstSeen: '2026-12-14T10:00:00.000Z',
  });
  const event = makeEvent('event-a', issue.id, { editId: 'edit-reel-15' });
  return { issue, event, bundle: buildTriageBundle([issue], [event]) };
}

describe('triage issue selection', () => {
  it('consider only open, fix and regressed issues', () => {
    const issues = [
      makeIssue('open-a', { state: 'open', firstSeen: '2026-12-14T10:03:00.000Z' }),
      makeIssue('fix-a', { state: 'fix', firstSeen: '2026-12-14T10:01:00.000Z' }),
      makeIssue('regressed-a', { state: 'regressed', firstSeen: '2026-12-14T10:02:00.000Z' }),
      makeIssue('wontfix-a', { state: 'wontfix', firstSeen: '2026-12-14T10:00:00.000Z' }),
      makeIssue('duplicate-a', { state: 'duplicate', firstSeen: '2026-12-14T10:00:00.000Z' }),
      makeIssue('needs-info-a', { state: 'needs-info', firstSeen: '2026-12-14T10:00:00.000Z' }),
      makeIssue('fixed-a', { state: 'fixed', firstSeen: '2026-12-14T10:00:00.000Z' }),
    ];
    expect(selectTriageIssues(issues).map((issue) => issue.id)).toEqual([
      'fix-a',
      'regressed-a',
      'open-a',
    ]);
  });

  it('treats non-idea crashes, fix and regressed issues as fix candidates', () => {
    const crashEvent = makeEvent('event-a', 'issue-a', { kind: 'crash' });
    const ideaEvent = makeEvent('event-b', 'issue-b', { kind: 'idea' });
    expect(isFixCandidate(makeIssue('issue-a', { state: 'open' }), [crashEvent])).toBe(true);
    expect(isFixCandidate(makeIssue('issue-b', { state: 'open' }), [ideaEvent])).toBe(false);
    expect(
      isFixCandidate(makeIssue('issue-c', { state: 'open' }), [
        ideaEvent,
        makeEvent('event-c', 'issue-c', { kind: 'wrong' }),
      ]),
    ).toBe(true);
    expect(isFixCandidate(makeIssue('issue-d', { state: 'fix' }), [ideaEvent])).toBe(true);
    expect(isFixCandidate(makeIssue('issue-e', { state: 'regressed' }), [])).toBe(true);
    expect(isFixCandidate(makeIssue('issue-f', { state: 'wontfix' }), [crashEvent])).toBe(false);
    expect(isFixCandidate(makeIssue('issue-g', { state: 'fixed' }), [crashEvent])).toBe(false);
  });
});

describe('buildTriageBundle', () => {
  it('selects new issues, sorts them deterministically and keeps the failing edit', () => {
    const issueA = makeIssue('issue-a', {
      state: 'open',
      firstSeen: '2026-12-14T10:02:00.000Z',
      nearDuplicates: [{ fingerprint: 'b'.repeat(64), ratio: 0.9 }],
    });
    const issueB = makeIssue('issue-b', {
      state: 'open',
      firstSeen: '2026-12-14T10:00:00.000Z',
      title: 'Caption line overflows the safe zone',
    });
    const issueC = makeIssue('issue-c', { state: 'fix', firstSeen: '2026-12-14T10:01:00.000Z' });
    const issueD = makeIssue('issue-d', { state: 'fixed', firstSeen: '2026-12-14T09:00:00.000Z' });
    const events = [
      makeEvent('event-a1', 'issue-a', {
        editId: 'edit-reel-15',
        at: '2026-12-14T10:03:00.000Z',
      }),
      makeEvent('event-a0', 'issue-a', {
        editId: null,
        at: '2026-12-14T10:01:00.000Z',
      }),
      makeEvent('event-b1', 'issue-b', {
        editId: 'edit-reel-16',
        at: '2026-12-14T10:00:00.000Z',
      }),
      makeEvent('event-c1', 'issue-c', {
        editId: 'edit-reel-20',
        at: '2026-12-14T10:01:00.000Z',
      }),
      makeEvent('event-d1', 'issue-d', { editId: 'edit-closed' }),
    ];
    const bundle = buildTriageBundle([issueA, issueB, issueC, issueD], events);
    expect(bundle.issues.map((item) => item.issue.id)).toEqual(['issue-b', 'issue-c', 'issue-a']);
    expect(bundle.fixCandidateIssueIds).toEqual(['issue-b', 'issue-c', 'issue-a']);
    const bundleA = bundle.issues.find((item) => item.issue.id === 'issue-a');
    expect(bundleA?.events.map((event) => event.id)).toEqual(['event-a0', 'event-a1']);
    expect(bundleA?.failingEdit).toBe('edit-reel-15');
    expect(bundleA?.failingEventIds).toEqual(['event-a1']);
    expect(bundleA?.issue.nearDuplicates).toEqual([{ fingerprint: 'b'.repeat(64), ratio: 0.9 }]);
    // The prompt names the contract and the failing edit, and stays
    // byte-identical across calls on the same inputs.
    expect(bundle.promptText).toContain('"mergeSuggestions"');
    expect(bundle.promptText).toContain('"taskDrafts"');
    expect(bundle.promptText).toContain('edit-reel-15');
    expect(bundle.promptText).toContain('edit-reel-16');
    expect(buildTriageBundle([issueA, issueB, issueC, issueD], events).promptText).toBe(
      bundle.promptText,
    );
  });

  it('leaves idea-only issues out of the task draft candidates', () => {
    const issue = makeIssue('idea-a');
    const event = makeEvent('idea-event', issue.id, { kind: 'idea', editId: 'edit-reel-15' });
    const bundle = buildTriageBundle([issue], [event]);
    expect(bundle.issues).toHaveLength(1);
    expect(bundle.fixCandidateIssueIds).toEqual([]);
  });
});

describe('task draft rendering', () => {
  it('renders the Cutwright task shape with the failing edit as regression fixture', () => {
    const { issue, event, bundle } = singleIssueBundle();
    const bundleIssue = bundle.issues[0];
    if (bundleIssue === undefined) {
      throw new Error('Expected one bundle issue.');
    }
    const draft = renderTriageTaskDraft(makeTaskProposal(issue.id), bundleIssue);
    expect(draft.issueId).toBe(issue.id);
    expect(draft.title).toBe(`Fix the failure reported by ${issue.id}`);
    expect(draft.failingEdit).toBe('edit-reel-15');
    expect(draft.failingEventIds).toEqual([event.id]);
    expect(validateTaskDraftShape(draft.taskText)).toEqual([]);
    expect(draft.taskText).toContain(`### TBD-${issue.id} Fix the failure reported by ${issue.id}`);
    expect(draft.taskText).toContain(`Regression fixture: failing edit \`edit-reel-15\``);
    expect(draft.taskText).toContain(issue.fingerprint);
    expect(draft.taskText).toContain(event.id);
    for (const field of TRIAGE_TASK_SHAPE_FIELDS) {
      expect(draft.taskText).toContain(`**${field}:**`);
    }
  });

  it('uses the default Read and Not text when optional fields are omitted', () => {
    const { issue, bundle } = singleIssueBundle();
    const bundleIssue = bundle.issues[0];
    if (bundleIssue === undefined) {
      throw new Error('Expected one bundle issue.');
    }
    const proposal = makeTaskProposal(issue.id);
    delete proposal.read;
    delete proposal.not;
    const draft = renderTriageTaskDraft(proposal, bundleIssue);
    expect(validateTaskDraftShape(draft.taskText)).toEqual([]);
    expect(draft.taskText).toContain('- **Read:** the issue events and the failing edit.');
    expect(draft.taskText).toContain('- **Not:** none.');
  });

  it('reports missing task shape fields and heading', () => {
    expect(validateTaskDraftShape('### TBD-1 Fix it\n- **Lane:** F')).toContain(
      'Missing task shape field: Files.',
    );
    expect(validateTaskDraftShape('- **Lane:** F')).toContain('Missing task heading.');
  });
});

describe('triage output validation', () => {
  it('accepts a fenced JSON reply with one group, one merge suggestion and one draft per fix candidate', () => {
    const issueA = makeIssue('issue-a', { title: 'Caption line overflows the safe zone' });
    const issueB = makeIssue('issue-b', { title: 'Caption text overflows the safe zone' });
    const issueC = makeIssue('issue-c', { title: 'Add a diagonal transition' });
    const events = [
      makeEvent('event-a', issueA.id, { editId: 'edit-reel-15' }),
      makeEvent('event-b', issueB.id, { editId: 'edit-reel-16' }),
      makeEvent('event-c', issueC.id, { kind: 'idea', editId: 'edit-reel-17' }),
    ];
    const bundle = buildTriageBundle([issueA, issueB, issueC], events);
    const reply = {
      groups: [
        { title: 'Caption', issueIds: ['issue-a', 'issue-b'], reason: 'Same captions failure.' },
        { title: 'Ideas', issueIds: ['issue-c'], reason: 'Idea waits for the owner.' },
      ],
      mergeSuggestions: [
        {
          issueId: 'issue-b',
          targetIssueId: 'issue-a',
          reason: 'Titles describe the same overflow.',
          similarity: 0.9,
        },
      ],
      taskDrafts: [makeTaskProposal('issue-a'), makeTaskProposal('issue-b')],
    };
    const validation = parseTriageOutputText(
      `Here is the triage:\n\n\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``,
      bundle,
    );
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.mergeSuggestions).toHaveLength(1);
      expect(validation.value.taskDrafts).toHaveLength(2);
      expect(validation.value.groups).toHaveLength(2);
    }
  });

  it('rejects malformed JSON and non-object output', () => {
    const { bundle } = singleIssueBundle();
    expect(parseTriageOutputText('not json at all', bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The triage final message is not valid JSON.' }],
    });
    expect(parseTriageOutputText('{broken', bundle).ok).toBe(false);
    expect(validateTriageOutput([], bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The triage output must be a JSON object.' }],
    });
  });

  it('rejects every issue that breaks the triage contract', () => {
    const issueA = makeIssue('issue-a');
    const issueB = makeIssue('issue-b');
    const idea = makeIssue('idea-a');
    const events = [
      makeEvent('event-a', issueA.id, { editId: 'edit-reel-15' }),
      makeEvent('event-b', issueB.id, { editId: 'edit-reel-16' }),
      makeEvent('event-idea', idea.id, { kind: 'idea', editId: 'edit-reel-17' }),
    ];
    const bundle = buildTriageBundle([issueA, issueB, idea], events);
    const base = makeValidOutput(['issue-a', 'issue-b', 'idea-a'], ['issue-a', 'issue-b']);
    const mutate = (change: (output: typeof base) => void) => {
      const output = structuredClone(base);
      change(output);
      return validateTriageOutput(output, bundle);
    };
    const pathsOf = (result: ReturnType<typeof validateTriageOutput>): string[] =>
      result.ok ? [] : result.issues.map((issue) => issue.path);

    expect(pathsOf(mutate((output) => output.groups.splice(0, 1)))).toContain('groups');
    expect(
      pathsOf(
        mutate((output) => {
          output.groups[0]?.issueIds.push('unknown-issue');
        }),
      ),
    ).toContain('groups[0].issueIds[3]');
    expect(
      pathsOf(
        mutate((output) => {
          output.groups.push({
            title: 'Again',
            issueIds: ['issue-a'],
            reason: 'Duplicated membership.',
          });
        }),
      ),
    ).toContain('groups[1].issueIds[0]');
    expect(
      pathsOf(
        mutate((output) => {
          output.mergeSuggestions.push({
            issueId: 'issue-a',
            targetIssueId: 'issue-a',
            reason: 'Self merge.',
          });
        }),
      ),
    ).toContain('mergeSuggestions[0].targetIssueId');
    expect(
      pathsOf(
        mutate((output) => {
          output.mergeSuggestions.push({
            issueId: 'issue-b',
            targetIssueId: 'unknown',
            reason: 'Unknown target.',
          });
        }),
      ),
    ).toContain('mergeSuggestions[0].targetIssueId');
    expect(
      pathsOf(
        mutate((output) => {
          output.mergeSuggestions.push(
            { issueId: 'issue-b', targetIssueId: 'issue-a', reason: 'One.' },
            { issueId: 'issue-b', targetIssueId: 'idea-a', reason: 'Two.' },
          );
        }),
      ),
    ).toContain('mergeSuggestions[1].issueId');
    expect(
      pathsOf(
        mutate((output) => {
          output.mergeSuggestions.push(
            { issueId: 'issue-b', targetIssueId: 'issue-a', reason: 'Forward.' },
            { issueId: 'issue-a', targetIssueId: 'issue-b', reason: 'Back.' },
          );
        }),
      ),
    ).toContain('mergeSuggestions[1].issueId');
    expect(
      pathsOf(
        mutate((output) => {
          output.taskDrafts = output.taskDrafts.filter((draft) => draft.issueId !== 'issue-a');
        }),
      ),
    ).toContain('taskDrafts');
    expect(
      pathsOf(
        mutate((output) => {
          output.taskDrafts.push(makeTaskProposal('idea-a'));
        }),
      ),
    ).toContain('taskDrafts[2].issueId');
    expect(
      pathsOf(
        mutate((output) => {
          const draft = output.taskDrafts[0];
          if (draft !== undefined) {
            draft.files = [];
          }
        }),
      ),
    ).toContain('taskDrafts[0].files');
    expect(
      pathsOf(
        mutate((output) => {
          const draft = output.taskDrafts[0];
          if (draft !== undefined) {
            draft.size = 'XL' as TriageTaskDraftProposal['size'];
          }
        }),
      ),
    ).toContain('taskDrafts[0].size');
    expect(
      pathsOf(
        mutate((output) => {
          const draft = output.taskDrafts[0];
          if (draft !== undefined) {
            draft.title = '   ';
          }
        }),
      ),
    ).toContain('taskDrafts[0].title');
    expect(
      pathsOf(
        mutate((output) => {
          const draft = output.taskDrafts[0];
          if (draft !== undefined) {
            Reflect.set(draft, 'unexpected', true);
          }
        }),
      ),
    ).toContain('taskDrafts[0].unexpected');
  });

  it('keeps a crash issue with a null editId group-only instead of a fix candidate', () => {
    const issue = makeIssue('issue-no-edit');
    const event = makeEvent('event-no-edit', issue.id, { kind: 'crash', editId: null });
    const bundle = buildTriageBundle([issue], [event]);
    expect(bundle.issues[0]?.fixCandidate).toBe(false);
    expect(bundle.fixCandidateIssueIds).toEqual([]);
    const result = validateTriageOutput(makeValidOutput([issue.id], []), bundle);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.taskDrafts).toEqual([]);
    }
  });
});

describe('triage skill', () => {
  it('ships the generic triage skill with steps, task shape and draft-only guard', () => {
    const skillPath = join(repoRoot, 'skills', 'cutwright-triage', 'SKILL.md');
    const text = readFileSync(skillPath, 'utf8');
    expect(text).toMatch(/^---\nname: cutwright-triage\n/u);
    expect(text).toContain('Done when');
    expect(text).toContain('templates/task.md');
    expect(text).toContain('never');
    expect(text).not.toMatch(/[\u2013\u2014]/u);
  });
});
