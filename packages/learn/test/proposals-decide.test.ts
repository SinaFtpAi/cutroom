import { describe, expect, it } from 'vitest';

import { CutroomError } from '../../core/src/findings.js';
import {
  PROPOSAL_DECISION_EVALS_CODE,
  PROPOSAL_DECISION_INVALID_CODE,
  PROPOSAL_DECISION_ROLE_CODE,
  decideProposal,
} from '../src/proposals/decide.js';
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
} from '../src/proposals/decide.js';

/** Owner account used by deciding tests. */
const OWNER: ProposalDecisionActor = { userId: 'owner-1', role: 'owner' };

/** Current format version seeded in the fake format version service. */
const CURRENT_FORMAT: ProposalFormatSnapshot = {
  preset: {
    format: { fps: 30 },
    captions: { highlights: { bad: '#111111' } },
  },
  playbook: '# Playbook\n\n## captions\n- Keep lines short.\n',
  rubric: '# Rubric\n\n## captions\n- Text matches the speech.\n',
  stations: ['script', 'captions', 'final'],
};

/** One published format version captured by the fake service. */
interface PublishedVersion {
  formatId: string;
  input: PublishProposalVersionInput;
  id: string;
}

/**
 * Builds a proposal row for decision tests.
 *
 * @param id - Proposal id.
 * @param overrides - Fields to replace.
 * @returns The proposal row.
 */
function makeProposal(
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
 * Builds the scripted ports and captured calls used by decision tests.
 *
 * @param proposal - Proposal stored in the fake store.
 * @param options - Optional evals, current version and learning port.
 * @returns Ports, captured calls and current format version reader.
 */
function makeHarness(
  proposal: DecisionProposalRow = makeProposal(),
  options: {
    evals?: readonly { proposalId: string }[];
    currentFormat?: ProposalFormatSnapshot;
    sendBack?: LearningChangesPort['sendBack'];
  } = {},
): {
  input: Omit<DecideProposalInput, 'decision' | 'actor'>;
  store: DecisionProposalStore;
  published: PublishedVersion[];
  learningRequests: LearningChangesRequest[];
  currentProposal: () => DecisionProposalRow;
  currentFormat: () => ProposalFormatSnapshot;
} {
  const rows = new Map<string, DecisionProposalRow>([[proposal.id, structuredClone(proposal)]]);
  let current = structuredClone(options.currentFormat ?? CURRENT_FORMAT);
  let nextVersion = 2;
  const published: PublishedVersion[] = [];
  const learningRequests: LearningChangesRequest[] = [];

  const store: DecisionProposalStore = {
    findById: async (id) => {
      const row = rows.get(id);
      return row === undefined ? undefined : structuredClone(row);
    },
    updateDecision: async (id, patch) => {
      const row = rows.get(id);
      if (row === undefined) {
        throw new Error(`Unknown proposal ${id}`);
      }
      const updated: DecisionProposalRow = { ...row, ...patch };
      rows.set(id, structuredClone(updated));
      return structuredClone(updated);
    },
    listProposalEvals: async (id) =>
      (options.evals ?? [{ proposalId: proposal.id }]).filter((row) => row.proposalId === id),
  };

  const formatVersions: ProposalFormatVersions = {
    getCurrentFormatVersion: async () => structuredClone(current),
    publishFormatVersion: async (formatId, input) => {
      const stored: PublishedVersion = { formatId, input: structuredClone(input), id: `version-${String(nextVersion)}` };
      nextVersion += 1;
      published.push(stored);
      current = {
        preset: structuredClone(input.preset),
        playbook: input.playbook,
        rubric: input.rubric,
        stations: [...input.stations],
      };
      return { id: stored.id };
    },
  };

  const learningAgent: LearningChangesPort = {
    sendBack:
      options.sendBack ??
      (async (request) => {
        learningRequests.push(structuredClone(request));
      }),
  };

  return {
    input: { proposalId: proposal.id, note: '', store, formatVersions, learningAgent },
    store,
    published,
    learningRequests,
    currentProposal: () => structuredClone(rows.get(proposal.id) ?? proposal),
    currentFormat: () => structuredClone(current),
  };
}

/**
 * Runs one decision and expects it to throw a CutroomError with the code.
 *
 * @param input - Decision input to run.
 * @param code - Expected finding code.
 * @returns The thrown CutroomError.
 */
async function expectDecisionError(
  input: DecideProposalInput,
  code: string,
): Promise<CutroomError> {
  const caught = await decideProposal(input).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(CutroomError);
  if (!(caught instanceof CutroomError)) {
    throw new Error('Expected a CutroomError.');
  }
  expect(caught.finding.code).toBe(code);
  expect(caught.finding.message).not.toBe('');
  expect(caught.finding.hint).not.toBe('');
  return caught;
}

/**
 * Reads the playbook section a station draft bundle would receive, the
 * same way the station bundle builder picks one station's rules.
 *
 * @param playbook - Full format playbook text.
 * @param station - Station whose section is selected.
 * @returns The station's playbook section.
 */
function stationBundlePlaybook(playbook: string, station: string): string {
  const lines = playbook.split('\n');
  const headingPattern = /^(#{1,6})\s+(.+?)\s*$/u;
  const start = lines.findIndex((line) => {
    const match = headingPattern.exec(line);
    return match !== null && (match[2] ?? '').toLowerCase() === station;
  });
  if (start === -1) {
    return '';
  }
  const level = (headingPattern.exec(lines[start] ?? '')?.[1] ?? '').length;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = headingPattern.exec(lines[index] ?? '');
    if (match !== null && (match[1] ?? '').length <= level) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n');
}

describe('deciding proposals (P13.08)', () => {
  it('approves a playbook proposal with one new format version that reaches the next station bundle', async () => {
    const harness = makeHarness();
    const result = await decideProposal({
      ...harness.input,
      decision: 'approved',
      actor: OWNER,
      note: '  Matches six caption notes.  ',
    });

    expect(result.status).toBe('approved');
    if (result.status !== 'approved') {
      throw new Error('Expected approval.');
    }
    expect(harness.published).toHaveLength(1);
    const version = harness.published[0];
    expect(version?.formatId).toBe('format-1');
    expect(version?.input.reason).toContain('proposal-1');
    expect(version?.input.reason).toContain('fb-1');
    expect(version?.input.reason).toContain('fb-2');
    expect(version?.input.actor).toBe('user:owner-1');
    expect(version?.input.playbook).toContain('- Highlight numbers in red.');
    expect(version?.input.playbook).toContain('## captions');
    expect(version?.input.playbook).toContain('- Keep lines short.');
    expect(version?.input.playbook).not.toContain('\u2014');
    expect(stationBundlePlaybook(harness.currentFormat().playbook, 'captions')).toContain(
      'Highlight numbers in red.',
    );
    expect(result.formatVersionId).toBe(version?.id);
    expect(result.proposal).toMatchObject({
      id: 'proposal-1',
      state: 'approved',
      decidedBy: 'owner-1',
      decidedNote: 'Matches six caption notes.',
      formatVersionId: version?.id,
    });
    expect(harness.currentProposal()).toMatchObject({
      state: 'approved',
      decidedBy: 'owner-1',
      decidedNote: 'Matches six caption notes.',
      formatVersionId: version?.id,
    });
  });

  it('applies a preset proposal path value without mutating the old version', async () => {
    const harness = makeHarness(
      makeProposal('proposal-preset', {
        kind: 'preset',
        title: 'Use red for bad caption numbers',
        change: { path: 'captions.highlights.bad', value: '#ff2222' },
        evidenceEventIds: ['fb-9'],
      }),
    );
    const before = harness.currentFormat();
    const result = await decideProposal({
      ...harness.input,
      proposalId: 'proposal-preset',
      decision: 'approved',
      actor: OWNER,
    });

    expect(result.status).toBe('approved');
    expect(harness.published).toHaveLength(1);
    const next = harness.currentFormat();
    expect(next.preset).toEqual({
      format: { fps: 30 },
      captions: { highlights: { bad: '#ff2222' } },
    });
    expect(before.preset).toEqual({
      format: { fps: 30 },
      captions: { highlights: { bad: '#111111' } },
    });
  });

  it('appends a judge rubric rule under its station section', async () => {
    const harness = makeHarness(
      makeProposal('proposal-rubric', {
        kind: 'judge-rubric',
        change: { station: 'captions', rule: 'Numbers stay readable.' },
        evidenceEventIds: ['fb-3'],
      }),
    );
    const result = await decideProposal({
      ...harness.input,
      proposalId: 'proposal-rubric',
      decision: 'approved',
      actor: OWNER,
    });

    expect(result.status).toBe('approved');
    expect(harness.published[0]?.input.rubric).toContain('## captions');
    expect(stationBundlePlaybook(harness.published[0]?.input.rubric ?? '', 'captions')).toContain(
      'Numbers stay readable.',
    );
  });

  it('approves a playbook proposal with no station by appending a rule line', async () => {
    const harness = makeHarness(
      makeProposal('proposal-global', {
        change: { rule: 'Never put words on cards.' },
      }),
    );
    const result = await decideProposal({
      ...harness.input,
      proposalId: 'proposal-global',
      decision: 'approved',
      actor: OWNER,
    });

    expect(result.status).toBe('approved');
    expect(harness.currentFormat().playbook).toContain('- Never put words on cards.');
  });

  it('refuses approval without matching replay evaluations before writing anything', async () => {
    const harness = makeHarness(makeProposal('proposal-1'), {
      evals: [{ proposalId: 'other-proposal' }],
    });
    await expectDecisionError(
      {
        ...harness.input,
        decision: 'approved',
        actor: OWNER,
      },
      PROPOSAL_DECISION_EVALS_CODE,
    );
    expect(harness.published).toHaveLength(0);
    expect(harness.currentProposal().state).toBe('ready');
  });

  it('refuses approval of a proposal that is not ready', async () => {
    const harness = makeHarness(makeProposal('proposal-draft', { state: 'draft' }));
    await expectDecisionError(
      { ...harness.input, proposalId: 'proposal-draft', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(harness.published).toHaveLength(0);
    expect(harness.currentProposal().state).toBe('draft');
  });

  it('refuses a malformed proposal change and prototype paths without writing a version', async () => {
    const malformed = makeHarness(
      makeProposal('proposal-malformed', { change: { station: 'captions' } }),
    );
    await expectDecisionError(
      { ...malformed.input, proposalId: 'proposal-malformed', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(malformed.published).toHaveLength(0);
    expect(malformed.currentProposal().state).toBe('ready');

    const unsafe = makeHarness(
      makeProposal('proposal-unsafe', {
        kind: 'preset',
        change: { path: 'captions.__proto__.polluted', value: true },
      }),
    );
    await expectDecisionError(
      { ...unsafe.input, proposalId: 'proposal-unsafe', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(unsafe.published).toHaveLength(0);
  });

  it('lets only owners decide', async () => {
    const roles: ProposalDecisionActor[] = [
      { userId: 'approver-1', role: 'approver' },
      { userId: 'operator-1', role: 'operator' },
      { userId: 'viewer-1', role: 'viewer' },
      { userId: 'someone', isOwner: false },
    ];
    for (const actor of roles) {
      const harness = makeHarness();
      await expectDecisionError(
        { ...harness.input, decision: 'approved', actor },
        PROPOSAL_DECISION_ROLE_CODE,
      );
      expect(harness.published).toHaveLength(0);
      expect(harness.learningRequests).toHaveLength(0);
      expect(harness.currentProposal().state).toBe('ready');
    }
    const flagged = makeHarness();
    await expect(flagged.input.store.findById('missing')).resolves.toBeUndefined();
    const blank = makeHarness();
    await expectDecisionError(
      { ...blank.input, decision: 'rejected', actor: { userId: '  ', isOwner: true }, note: 'No' },
      PROPOSAL_DECISION_INVALID_CODE,
    );
  });

  it('accepts an owner flagged by isOwner even without a role', async () => {
    const harness = makeHarness();
    const result = await decideProposal({
      ...harness.input,
      decision: 'rejected',
      actor: { userId: 'owner-2', isOwner: true },
      note: 'Not now.',
    });
    expect(result.status).toBe('rejected');
    expect(harness.currentProposal().decidedBy).toBe('owner-2');
  });

  it('stores a rejection reason with no format version', async () => {
    const harness = makeHarness();
    const result = await decideProposal({
      ...harness.input,
      decision: 'rejected',
      actor: OWNER,
      note: '  Too risky for this series.  ',
    });

    expect(result.status).toBe('rejected');
    expect(harness.published).toHaveLength(0);
    expect(harness.learningRequests).toHaveLength(0);
    expect(harness.currentProposal()).toMatchObject({
      state: 'rejected',
      decidedBy: 'owner-1',
      decidedNote: 'Too risky for this series.',
      formatVersionId: null,
    });
  });

  it('requires a rejection reason', async () => {
    const harness = makeHarness();
    await expectDecisionError(
      { ...harness.input, decision: 'rejected', actor: OWNER, note: '   ' },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(harness.currentProposal().state).toBe('ready');
  });

  it('sends an ask-for-changes reason back to the learning agent', async () => {
    const harness = makeHarness();
    const result = await decideProposal({
      ...harness.input,
      decision: 'changes',
      actor: OWNER,
      note: '  Name the station in the rule.  ',
    });

    expect(result.status).toBe('changes');
    expect(harness.published).toHaveLength(0);
    expect(harness.learningRequests).toEqual([
      {
        proposalId: 'proposal-1',
        formatId: 'format-1',
        reason: 'Name the station in the rule.',
        actorId: 'owner-1',
      },
    ]);
    expect(harness.currentProposal()).toMatchObject({
      state: 'changes',
      decidedBy: 'owner-1',
      decidedNote: 'Name the station in the rule.',
      formatVersionId: null,
    });
  });

  it('requires an ask-for-changes reason and leaves state unchanged when send-back fails', async () => {
    const missing = makeHarness();
    await expectDecisionError(
      { ...missing.input, decision: 'changes', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(missing.learningRequests).toHaveLength(0);

    const failing = makeHarness(makeProposal(), {
      sendBack: async () => {
        throw new Error('learning agent unavailable');
      },
    });
    await expect(
      decideProposal({
        ...failing.input,
        decision: 'changes',
        actor: OWNER,
        note: 'Try again with evidence.',
      }),
    ).rejects.toThrow('learning agent unavailable');
    expect(failing.currentProposal()).toMatchObject({
      state: 'ready',
      decidedBy: null,
      decidedNote: null,
    });
  });

  it('refuses to decide an unknown or already decided proposal', async () => {
    const unknown = makeHarness();
    await expectDecisionError(
      { ...unknown.input, proposalId: 'missing', decision: 'rejected', actor: OWNER, note: 'No' },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    const decided = makeHarness(makeProposal('proposal-done', { state: 'approved' }));
    await expectDecisionError(
      { ...decided.input, proposalId: 'proposal-done', decision: 'rejected', actor: OWNER, note: 'No' },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(decided.published).toHaveLength(0);
  });

  it('returns aborted without touching ports when the signal is already aborted', async () => {
    const harness = makeHarness();
    const controller = new AbortController();
    controller.abort();
    const result = await decideProposal({
      ...harness.input,
      decision: 'approved',
      actor: OWNER,
      signal: controller.signal,
    });
    expect(result).toEqual({ status: 'aborted' });
    expect(harness.published).toHaveLength(0);
  });
});
