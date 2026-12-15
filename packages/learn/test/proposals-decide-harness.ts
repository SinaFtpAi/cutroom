import { expect } from 'vitest';

import { decideProposal } from '../src/proposals/decide.js';
import type {
  DecideProposalInput,
  DecisionProposalRow,
  DecisionProposalStore,
  LearningChangesPort,
  LearningChangesRequest,
  ProposalDecisionActor,
  ProposalFormatSnapshot,
  ProposalFormatVersions,
  PublishProposalVersionInput,
  PublishedProposalFormatVersion,
} from '../src/proposals/decide.js';
import { LearningError } from '../src/proposals/errors.js';

/** Owner account used by deciding tests. */
export const OWNER: ProposalDecisionActor = { userId: 'owner-1', role: 'owner' };

/** Current format version seeded in the fake format version service. */
export const CURRENT_FORMAT: ProposalFormatSnapshot = {
  preset: {
    format: { fps: 30 },
    captions: { highlights: { bad: '#111111' } },
  },
  playbook: '# Playbook\n\n## captions\n- Keep lines short.\n',
  rubric: '# Rubric\n\n## captions\n- Text matches the speech.\n',
  stations: ['script', 'captions', 'final'],
};

/** One published format version captured by the fake service. */
export interface PublishedVersion {
  formatId: string;
  input: PublishProposalVersionInput;
  id: string;
}

/** Options that shape the scripted decision test ports. */
export interface HarnessOptions {
  evals?: readonly { proposalId: string }[];
  currentFormat?: ProposalFormatSnapshot;
  missingCurrent?: boolean;
  sendBack?: LearningChangesPort['sendBack'];
  findSentChanges?: LearningChangesPort['findSentChanges'];
}

/** Ports, captured calls and getters returned by {@link makeHarness}. */
export interface DecisionHarness {
  input: Omit<DecideProposalInput, 'decision' | 'actor'>;
  store: DecisionProposalStore;
  formatVersions: ProposalFormatVersions;
  learningAgent: LearningChangesPort;
  published: PublishedVersion[];
  learningRequests: LearningChangesRequest[];
  currentProposal: () => DecisionProposalRow;
  currentFormat: () => ProposalFormatSnapshot;
}

/**
 * Builds a proposal row for decision tests.
 *
 * @param id - Proposal id.
 * @param overrides - Fields to replace.
 * @returns The proposal row.
 */
export function makeProposal(
  id = 'proposal-1',
  overrides: Partial<DecisionProposalRow> = {},
): DecisionProposalRow {
  return {
    id,
    formatId: 'format-1',
    kind: 'playbook',
    title: 'Highlight numbers in red',
    change: { station: 'captions', rule: 'Highlight numbers in red.' },
    evidenceEventIds: ['fb-1', 'fb-2'],
    state: 'ready',
    decidedBy: null,
    decidedNote: null,
    formatVersionId: null,
    createdAt: '2026-12-14T09:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds an in-memory proposal store whose rows can be cloned safely.
 *
 * @param proposal - Initial proposal row.
 * @param evals - Replay evaluation rows exposed for the proposal.
 * @returns The store and row map.
 */
function createStore(
  proposal: DecisionProposalRow,
  evals: readonly { proposalId: string }[],
): { store: DecisionProposalStore; rows: Map<string, DecisionProposalRow> } {
  const rows = new Map<string, DecisionProposalRow>([[proposal.id, structuredClone(proposal)]]);
  const store: DecisionProposalStore = {
    findById: (id) => {
      const row = rows.get(id);
      return Promise.resolve(row === undefined ? undefined : structuredClone(row));
    },
    updateDecision: (id, patch) => {
      const row = rows.get(id);
      if (row === undefined) {
        return Promise.reject(new Error(`Unknown proposal ${id}`));
      }
      const updated: DecisionProposalRow = { ...row, ...patch };
      rows.set(id, structuredClone(updated));
      return Promise.resolve(structuredClone(updated));
    },
    listProposalEvals: (id) => Promise.resolve(evals.filter((row) => row.proposalId === id)),
  };
  return { store, rows };
}

/**
 * Builds a fake format-version service that dedupes versions by proposal id.
 *
 * @param options - Current format and missing-version options.
 * @returns Format versions port, published list and state getter.
 */
function createFormatVersions(options: HarnessOptions): {
  formatVersions: ProposalFormatVersions;
  published: PublishedVersion[];
  currentFormat: () => ProposalFormatSnapshot;
} {
  let current = structuredClone(options.currentFormat ?? CURRENT_FORMAT);
  let nextVersion = 2;
  const published: PublishedVersion[] = [];
  const byProposal = new Map<string, PublishedProposalFormatVersion>();
  const formatVersions: ProposalFormatVersions = {
    getCurrentFormatVersion: () =>
      Promise.resolve(options.missingCurrent === true ? undefined : structuredClone(current)),
    findFormatVersionForProposal: (_formatId, proposalId) => {
      const found = byProposal.get(proposalId);
      return Promise.resolve(found === undefined ? undefined : structuredClone(found));
    },
    publishFormatVersion: (formatId, input) => {
      const existing = byProposal.get(input.proposalId);
      if (existing !== undefined) {
        return Promise.resolve({ id: existing.id });
      }
      const stored: PublishedVersion = {
        formatId,
        input: structuredClone(input),
        id: `version-${String(nextVersion)}`,
      };
      nextVersion += 1;
      published.push(stored);
      const format: ProposalFormatSnapshot = {
        preset: structuredClone(input.preset),
        playbook: input.playbook,
        rubric: input.rubric,
        stations: [...input.stations],
      };
      byProposal.set(input.proposalId, { id: stored.id, format: structuredClone(format) });
      current = structuredClone(format);
      return Promise.resolve({ id: stored.id });
    },
  };
  return { formatVersions, published, currentFormat: () => structuredClone(current) };
}

/**
 * Builds a learning-agent port that records send-back requests by proposal id.
 *
 * @param options - Optional overrides for send lookup and send-back.
 * @returns Learning agent port and captured requests.
 */
function createLearningAgent(options: HarnessOptions): {
  learningAgent: LearningChangesPort;
  learningRequests: LearningChangesRequest[];
} {
  const learningRequests: LearningChangesRequest[] = [];
  const sent = new Map<string, LearningChangesRequest>();
  const learningAgent: LearningChangesPort = {
    findSentChanges: (proposalId) => {
      if (options.findSentChanges !== undefined) {
        return options.findSentChanges(proposalId);
      }
      const request = sent.get(proposalId);
      return Promise.resolve(request === undefined ? undefined : structuredClone(request));
    },
    sendBack:
      options.sendBack ??
      ((request) => {
        learningRequests.push(structuredClone(request));
        sent.set(request.proposalId, structuredClone(request));
        return Promise.resolve();
      }),
  };
  return { learningAgent, learningRequests };
}

/**
 * Builds the scripted ports and captured calls used by decision tests.
 *
 * @param proposal - Proposal stored in the fake store.
 * @param options - Optional evals, current version and learning port behavior.
 * @returns Ports, captured calls and current format version reader.
 */
export function makeHarness(
  proposal: DecisionProposalRow = makeProposal(),
  options: HarnessOptions = {},
): DecisionHarness {
  const evals = options.evals ?? [{ proposalId: proposal.id }];
  const state = createStore(proposal, evals);
  const versions = createFormatVersions(options);
  const agent = createLearningAgent(options);
  return {
    input: {
      proposalId: proposal.id,
      note: '',
      store: state.store,
      formatVersions: versions.formatVersions,
      learningAgent: agent.learningAgent,
    },
    store: state.store,
    formatVersions: versions.formatVersions,
    learningAgent: agent.learningAgent,
    published: versions.published,
    learningRequests: agent.learningRequests,
    currentProposal: () => structuredClone(state.rows.get(proposal.id) ?? proposal),
    currentFormat: versions.currentFormat,
  };
}

/**
 * Runs one decision and expects it to throw a LearningError with the code.
 *
 * @param input - Decision input to run.
 * @param code - Expected finding code.
 * @returns The thrown LearningError.
 */
export async function expectDecisionError(
  input: DecideProposalInput,
  code: string,
): Promise<LearningError> {
  const caught: unknown = await decideProposal(input).then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(caught instanceof LearningError)) {
    throw new Error('Expected a LearningError.');
  }
  expect(caught.finding.code).toBe(code);
  expect(caught.finding.message).not.toBe('');
  expect(caught.finding.hint).not.toBe('');
  return caught;
}
