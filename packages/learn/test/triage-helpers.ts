import type {
  TriageAgentOutput,
  TriageAgentRunner,
  TriageBundle,
  TriageIssueEventRow,
  TriageIssueRow,
  TriageTaskDraftProposal,
} from '../src/triage/index.js';

/**
 * Builds one seeded issue row with deterministic defaults so tests state
 * only the fields each scenario cares about.
 *
 * @param id - Issue id.
 * @param overrides - Fields to replace on the default open issue.
 * @returns The seeded issue.
 */
export function makeIssue(id: string, overrides: Partial<TriageIssueRow> = {}): TriageIssueRow {
  return {
    id,
    fingerprint: id
      .replace(/[^0-9a-f]/gu, '0')
      .padEnd(64, '0')
      .slice(0, 64),
    title: `Issue ${id}`,
    code: 'CR-E4304',
    nodeKind: 'captions',
    presetFamily: 'demo/reel',
    state: 'open',
    count: 1,
    firstSeen: '2026-12-14T10:00:00.000Z',
    lastSeen: '2026-12-14T10:00:00.000Z',
    verdictBy: null,
    verdictNote: null,
    fixCommit: null,
    fixTest: null,
    duplicateOf: null,
    ...overrides,
  };
}

/**
 * Builds one seeded issue event row.
 *
 * @param id - Event id.
 * @param issueId - Issue the event belongs to.
 * @param overrides - Fields to replace on the default run failure.
 * @returns The seeded event.
 */
export function makeEvent(
  id: string,
  issueId: string,
  overrides: Partial<TriageIssueEventRow> = {},
): TriageIssueEventRow {
  return {
    id,
    issueId,
    source: 'run',
    kind: 'crash',
    editId: 'edit-a',
    runId: 'run-1',
    frame: 30,
    stillMedia: null,
    text: 'Node "captions" failed.',
    data: { hint: 'Add a caption line.' },
    at: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds one valid task draft proposal for a seeded issue.
 *
 * @param issueId - Issue the draft answers.
 * @returns The proposal with every required task-shape field filled.
 */
export function makeTaskProposal(issueId: string): TriageTaskDraftProposal {
  return {
    issueId,
    title: `Fix the failure reported by ${issueId}`,
    lane: 'F',
    deps: 'none',
    features: ['F-132'],
    size: 'S',
    read: ['factory.md section 7', 'templates/task.md'],
    files: ['packages/example/src/fix.ts', 'packages/example/test/fix.test.ts'],
    steps: [
      'Reproduce the failure from the failing edit.',
      'Apply the smallest fix and add a guard.',
    ],
    tests: ['The regression test fails before the fix and passes after it.'],
    commands: ['pnpm --filter @cutwright/example test'],
    doneWhen: ['The seeded failing edit no longer fails the check.'],
    not: ['Do not change other stations.'],
  };
}

/**
 * Builds one valid triage agent output covering the seeded issues: two
 * issues grouped together with one merge suggestion and one task draft
 * per fix candidate.
 *
 * @param issueIds - Bundle issue ids in the order they should be grouped.
 * @param fixCandidateIds - Issue ids that need a task draft.
 * @returns The valid agent output.
 */
export function makeValidOutput(
  issueIds: readonly string[],
  fixCandidateIds: readonly string[],
): TriageAgentOutput {
  return {
    groups:
      issueIds.length === 0
        ? []
        : [
            {
              title: 'Related failures',
              issueIds: [...issueIds],
              reason: 'These issues need a weekly audit verdict.',
            },
          ],
    mergeSuggestions: [],
    taskDrafts: fixCandidateIds.map((issueId) => makeTaskProposal(issueId)),
  };
}

/**
 * Builds a scripted triage agent that records the bundle it received and
 * returns prepared text.
 *
 * @param reply - JSON text or a function of the bundle returning JSON text.
 * @returns The scripted runner and a getter for the last bundle.
 */
export function scriptedTriageAgent(reply: string | ((bundle: TriageBundle) => string)): {
  agent: TriageAgentRunner;
  lastBundle: () => TriageBundle | undefined;
} {
  let captured: TriageBundle | undefined;
  const agent: TriageAgentRunner = {
    run: (bundle, signal) => {
      captured = bundle;
      if (signal.aborted) {
        return Promise.resolve('{"groups":[],"mergeSuggestions":[],"taskDrafts":[]}');
      }
      return Promise.resolve(typeof reply === 'function' ? reply(bundle) : reply);
    },
  };
  return { agent, lastBundle: () => captured };
}
