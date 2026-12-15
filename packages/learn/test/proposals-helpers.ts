import { LearningError } from '../src/proposals/index.js';
import type {
  LearningAgentRunner,
  LearningBundle,
  LearningFeedbackEvent,
  LearningIssueEventInput,
  LearningIssueEventRecorder,
  LearningProposalCandidate,
  ProposalRow,
} from '../src/proposals/index.js';

/**
 * Captures the learning finding error a call is expected to throw.
 *
 * @param action - Call expected to throw a LearningError.
 * @returns The thrown LearningError.
 */
export function expectLearningError(action: () => unknown): LearningError {
  try {
    action();
  } catch (error) {
    if (error instanceof LearningError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the call to throw a LearningError.');
}

/**
 * Builds one seeded feedback event row for learning-pass tests.
 *
 * @param id - Event id.
 * @param overrides - Fields to replace on the default caption note.
 * @returns The seeded feedback event.
 */
export function makeFeedbackEvent(
  id: string,
  overrides: Partial<LearningFeedbackEvent> = {},
): LearningFeedbackEvent {
  return {
    id,
    editId: 'edit-reel-15',
    formatId: 'format-1',
    station: 'captions',
    kind: 'note',
    authorId: 'approver-1',
    range: { start: 30, end: 60 },
    topic: 'captions',
    text: 'Highlight numbers in red.',
    responseDiff: null,
    outcome: 'pending',
    createdAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds one seeded proposal row for learning-pass tests.
 *
 * @param id - Proposal id.
 * @param overrides - Fields to replace on the default draft playbook proposal.
 * @returns The seeded proposal.
 */
export function makeProposal(id: string, overrides: Partial<ProposalRow> = {}): ProposalRow {
  return {
    id,
    formatId: 'format-1',
    kind: 'playbook',
    title: `Proposal ${id}`,
    change: { rule: `Rule from ${id}` },
    evidenceEventIds: [`event-${id}`],
    state: 'draft',
    decidedBy: null,
    decidedNote: null,
    formatVersionId: null,
    createdAt: '2026-12-14T09:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds one proposal candidate as the learning agent returns it.
 *
 * @param overrides - Fields to replace on the default playbook proposal.
 * @returns The candidate.
 */
export function makeCandidate(
  overrides: Partial<LearningProposalCandidate> = {},
): LearningProposalCandidate {
  return {
    kind: 'playbook',
    title: 'Highlight numbers in red',
    change: { station: 'captions', rule: 'Highlight numbers in red' },
    evidenceEventIds: ['fb-1'],
    ...overrides,
  };
}

/**
 * Builds a scripted learning agent that captures its bundle and returns
 * prepared final-message text.
 *
 * @param reply - JSON text or a function of the bundle returning text.
 * @returns The scripted runner and a getter for the last bundle.
 */
export function scriptedLearningAgent(reply: string | ((bundle: LearningBundle) => string)): {
  agent: LearningAgentRunner;
  lastBundle: () => LearningBundle | undefined;
} {
  let captured: LearningBundle | undefined;
  const agent: LearningAgentRunner = {
    run: (bundle, signal) => {
      captured = bundle;
      if (signal.aborted) {
        return Promise.resolve('{"proposals":[]}');
      }
      return Promise.resolve(typeof reply === 'function' ? reply(bundle) : reply);
    },
  };
  return { agent, lastBundle: () => captured };
}

/**
 * Builds an issue-event recorder that captures every input it receives.
 *
 * @returns The recorder and a getter for the recorded inputs.
 */
export function recordingIssueEvents(): {
  recorder: LearningIssueEventRecorder;
  recorded: () => LearningIssueEventInput[];
} {
  const inputs: LearningIssueEventInput[] = [];
  const recorder: LearningIssueEventRecorder = {
    record: (input) => {
      inputs.push(structuredClone(input));
      return Promise.resolve();
    },
  };
  return { recorder, recorded: () => inputs };
}
