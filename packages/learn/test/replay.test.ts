import { describe, expect, it } from 'vitest';

import {
  DEFAULT_REPLAY_EDIT_COUNT,
  InMemoryReplayStore,
  PROPOSAL_EVALS_REQUIRED_CODE,
  REPLAYABLE_PROPOSAL_KINDS,
  REPLAY_METRICS,
  REPLAY_RUN_FAILED_CODE,
  REPLAY_SPEC_INVALID_CODE,
  buildReplayJob,
  captionEditDistance,
  checkProposalApprovable,
  cutFramesOff,
  runReplayTest,
  takeAgreement,
} from '../src/replay/index.js';
import type {
  ReplayApprovedEdit,
  ReplayDraft,
  ReplayJudge,
  ReplayJudgeInput,
  ReplaySourcePort,
  ReplayStationRequest,
  ReplayStationRunner,
} from '../src/replay/index.js';
import {
  makeApprovedDraft,
  makeApprovedEdit,
  makeBaselineDraft,
  makeHarmfulDraft,
  makeReplayProposal,
} from './replay-helpers.js';

/**
 * Builds a store seeded with one draft proposal.
 *
 * @param proposal - Proposal to seed.
 * @returns The seeded store.
 */
async function seededStore(
  proposal = makeReplayProposal('proposal-1'),
): Promise<InMemoryReplayStore> {
  const store = new InMemoryReplayStore();
  await store.insertProposal(proposal);
  return store;
}

/**
 * Builds a station runner that returns a chosen draft per variant, and
 * captures the requests it receives.
 *
 * @param chooseBaseline - Draft chooser for the baseline variant.
 * @param chooseCandidate - Draft chooser for the candidate variant.
 * @returns The runner and captured requests.
 */
function makeStationRunner(
  chooseBaseline: (edit: ReplayApprovedEdit) => ReplayDraft,
  chooseCandidate: (edit: ReplayApprovedEdit) => ReplayDraft,
): { runner: ReplayStationRunner; requests: ReplayStationRequest[] } {
  const requests: ReplayStationRequest[] = [];
  const runner: ReplayStationRunner = (request) => {
    requests.push({
      proposal: request.proposal,
      edit: {
        ...request.edit,
        approved: request.edit.approved,
      },
      variant: request.variant,
    });
    return Promise.resolve(
      request.variant === 'candidate'
        ? chooseCandidate(request.edit)
        : chooseBaseline(request.edit),
    );
  };
  return { runner, requests };
}

/**
 * Builds a judge port returning one fixed preference and capturing inputs.
 *
 * @param preference - Preference to return.
 * @returns The judge and captured inputs.
 */
function fixedJudge(preference: 'baseline' | 'candidate' | 'tie'): {
  judge: ReplayJudge;
  inputs: ReplayJudgeInput[];
} {
  const inputs: ReplayJudgeInput[] = [];
  const judge: ReplayJudge = (input) => {
    inputs.push(input);
    return Promise.resolve(preference);
  };
  return { judge, inputs };
}

/**
 * Builds deterministic eval ids.
 *
 * @returns The id factory.
 */
function evalIds(): () => string {
  let count = 0;
  return () => `eval-${String(++count)}`;
}

/**
 * Seeds one approved edit per index for replay runner tests.
 *
 * @param count - Number of edits.
 * @returns The seeded edits.
 */
function seededEdits(count: number): ReplayApprovedEdit[] {
  return Array.from({ length: count }, (_, index) =>
    makeApprovedEdit(`edit-${String(index)}`, index),
  );
}

/**
 * Builds a source port returning the given approved edits.
 *
 * @param edits - Edits to return.
 * @returns The source port and a call count getter.
 */
function fixedSource(edits: readonly ReplayApprovedEdit[]): {
  source: ReplaySourcePort;
  calls: () => number;
} {
  let callCount = 0;
  return {
    source: {
      listApprovedEdits: () => {
        callCount += 1;
        return Promise.resolve(edits);
      },
    },
    calls: () => callCount,
  };
}

describe('replay vocabulary and background job', () => {
  it('mirrors the replayable proposal kinds, metrics and default edit count', () => {
    expect(REPLAYABLE_PROPOSAL_KINDS).toEqual(['preset', 'playbook', 'skill', 'judge-rubric']);
    expect(REPLAY_METRICS).toEqual([
      'cut-frames-off',
      'caption-edit-distance',
      'take-agreement',
      'judge-preference',
    ]);
    expect(DEFAULT_REPLAY_EDIT_COUNT).toBe(5);
  });

  it('builds a background replay job in the agent pool', () => {
    expect(buildReplayJob('proposal-1')).toEqual({
      ok: true,
      job: {
        pool: 'agent',
        kind: 'replay-test',
        background: true,
        proposalId: 'proposal-1',
        payload: { proposalId: 'proposal-1', editLimit: 5 },
      },
    });
    expect(buildReplayJob('proposal-1', 3)).toEqual({
      ok: true,
      job: {
        pool: 'agent',
        kind: 'replay-test',
        background: true,
        proposalId: 'proposal-1',
        payload: { proposalId: 'proposal-1', editLimit: 3 },
      },
    });
    const blank = buildReplayJob('  ');
    expect(blank.ok).toBe(false);
    if (!blank.ok) {
      expect(blank.issue.code).toBe(REPLAY_SPEC_INVALID_CODE);
      expect(blank.issue.path).toBe('proposalId');
    }
    const badLimit = buildReplayJob('proposal-1', 0);
    expect(badLimit.ok).toBe(false);
    if (!badLimit.ok) {
      expect(badLimit.issue.code).toBe(REPLAY_SPEC_INVALID_CODE);
      expect(badLimit.issue.path).toBe('editLimit');
    }
  });
});

describe('replay validation and selection', () => {
  it('rejects a non-replayable proposal kind, missing station, missing proposal and bad limit', async () => {
    const baselineDraft = (): ReplayDraft => makeBaselineDraft(0);
    const approvedDraft = (): ReplayDraft => makeApprovedDraft(0);
    const { runner } = makeStationRunner(baselineDraft, approvedDraft);
    const { judge } = fixedJudge('candidate');
    const goldenStore = await seededStore(makeReplayProposal('golden-1', { kind: 'golden' }));
    const source = fixedSource(seededEdits(1));
    const golden = await runReplayTest({
      proposalId: 'golden-1',
      source: source.source,
      store: goldenStore,
      runStation: runner,
      judge,
    });
    expect(golden.status).toBe('invalid');
    if (golden.status === 'invalid') {
      expect(golden.issues.map((issue) => issue.code)).toContain(REPLAY_SPEC_INVALID_CODE);
      expect(golden.issues.map((issue) => issue.path)).toContain('proposal.kind');
    }
    expect((await goldenStore.findProposal('golden-1'))?.state).toBe('draft');
    expect(source.calls()).toBe(0);

    const noStationStore = await seededStore(
      makeReplayProposal('no-station', { change: { rule: 'Use red' } }),
    );
    const noStation = await runReplayTest({
      proposalId: 'no-station',
      source: source.source,
      store: noStationStore,
      runStation: runner,
      judge,
    });
    expect(noStation.status).toBe('invalid');
    if (noStation.status === 'invalid') {
      expect(noStation.issues.map((issue) => issue.path)).toContain('proposal.change.station');
    }

    const missing = await runReplayTest({
      proposalId: 'missing',
      source: source.source,
      store: new InMemoryReplayStore(),
      runStation: runner,
      judge,
    });
    expect(missing.status).toBe('invalid');
    if (missing.status === 'invalid') {
      expect(missing.issues.map((issue) => issue.path)).toContain('proposalId');
    }

    const badLimitStore = await seededStore();
    const badLimit = await runReplayTest({
      proposalId: 'proposal-1',
      editLimit: 0,
      source: source.source,
      store: badLimitStore,
      runStation: runner,
      judge,
    });
    expect(badLimit.status).toBe('invalid');
    if (badLimit.status === 'invalid') {
      expect(badLimit.issues.map((issue) => issue.path)).toContain('editLimit');
    }
    expect(source.calls()).toBe(0);
  });

  it.each(['approved', 'rejected', 'evaluating'] as const)(
    'returns invalid and leaves the row unchanged for a %s proposal',
    async (state) => {
      const edits = seededEdits(1);
      const source = fixedSource(edits);
      const { runner, requests } = makeStationRunner(
        () => makeBaselineDraft(0),
        () => makeApprovedDraft(0),
      );
      const { judge, inputs } = fixedJudge('candidate');
      const proposal = makeReplayProposal('proposal-1', {
        state,
        decidedBy: state === 'evaluating' ? null : 'owner-1',
        decidedNote: state === 'evaluating' ? null : 'Decided before the replay ran.',
      });
      const store = await seededStore(proposal);
      const oldEval = {
        id: 'old-eval',
        proposalId: 'proposal-1',
        editId: 'edit-old',
        station: 'captions' as const,
        metric: 'cut-frames-off' as const,
        baseline: 1,
        candidate: 1,
        judgePreference: null,
      };
      await store.replaceProposalEvals('proposal-1', [oldEval]);
      const outcome = await runReplayTest({
        proposalId: 'proposal-1',
        source: source.source,
        store,
        runStation: runner,
        judge,
      });
      expect(outcome.status).toBe('invalid');
      if (outcome.status === 'invalid') {
        expect(outcome.issues).toHaveLength(1);
        expect(outcome.issues[0]?.code).toBe(REPLAY_SPEC_INVALID_CODE);
        expect(outcome.issues[0]?.path).toBe('proposal.state');
      }
      expect(await store.findProposal('proposal-1')).toEqual(proposal);
      expect(await store.listProposalEvals('proposal-1')).toEqual([oldEval]);
      expect(source.calls()).toBe(0);
      expect(requests).toEqual([]);
      expect(inputs).toEqual([]);
    },
  );

  it('refuses to write when a decision lands after validation and before evaluation', async () => {
    const store = await seededStore();
    const edits = seededEdits(1);
    const source: ReplaySourcePort = {
      listApprovedEdits: async () => {
        const current = await store.findProposal('proposal-1');
        if (current !== undefined) {
          await store.insertProposal({
            ...current,
            state: 'approved',
            decidedBy: 'owner-1',
            decidedNote: 'Approved while the replay waited.',
          });
        }
        return edits;
      },
    };
    const { runner, requests } = makeStationRunner(
      () => makeBaselineDraft(0),
      () => makeApprovedDraft(0),
    );
    const { judge, inputs } = fixedJudge('candidate');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      source,
      store,
      runStation: runner,
      judge,
    });
    expect(outcome.status).toBe('invalid');
    if (outcome.status === 'invalid') {
      expect(outcome.issues.map((issue) => issue.code)).toContain(REPLAY_SPEC_INVALID_CODE);
      expect(outcome.issues.map((issue) => issue.path)).toContain('proposal.state');
    }
    expect(await store.findProposal('proposal-1')).toMatchObject({
      state: 'approved',
      decidedBy: 'owner-1',
      decidedNote: 'Approved while the replay waited.',
    });
    expect(await store.listProposalEvals('proposal-1')).toEqual([]);
    expect(requests).toEqual([]);
    expect(inputs).toEqual([]);
  });

  it('does not overwrite a decision or stored evals that land while the replay is evaluating', async () => {
    const store = await seededStore();
    const oldEval = {
      id: 'old-eval',
      proposalId: 'proposal-1',
      editId: 'edit-old',
      station: 'captions' as const,
      metric: 'cut-frames-off' as const,
      baseline: 1,
      candidate: 1,
      judgePreference: null,
    };
    await store.replaceProposalEvals('proposal-1', [oldEval]);
    const source = fixedSource(seededEdits(1));
    const runner: ReplayStationRunner = async (request) => {
      if (request.variant === 'baseline') {
        await store.transitionProposalState('proposal-1', 'rejected', ['evaluating']);
        return makeBaselineDraft(0);
      }
      return makeApprovedDraft(0);
    };
    const { judge } = fixedJudge('candidate');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      source: source.source,
      store,
      runStation: runner,
      judge,
      idFactory: evalIds(),
    });
    expect(outcome.status).toBe('invalid');
    if (outcome.status === 'invalid') {
      expect(outcome.issues.map((issue) => issue.code)).toContain(REPLAY_SPEC_INVALID_CODE);
      expect(outcome.issues.map((issue) => issue.path)).toContain('proposal.state');
    }
    expect((await store.findProposal('proposal-1'))?.state).toBe('rejected');
    expect(await store.listProposalEvals('proposal-1')).toEqual([oldEval]);
  });

  it('replays only the last N approved edits of the format and station, newest first', async () => {
    const edits = [
      makeApprovedEdit('edit-0', 0, { approvedAt: '2026-12-10T10:00:00.000Z' }),
      makeApprovedEdit('edit-1', 1, { approvedAt: '2026-12-13T10:00:00.000Z' }),
      makeApprovedEdit('edit-2', 2, { approvedAt: '2026-12-15T10:00:00.000Z' }),
      makeApprovedEdit('edit-3', 3, { approvedAt: '2026-12-14T10:00:00.000Z' }),
      makeApprovedEdit('edit-4', 4, { approvedAt: '2026-12-11T10:00:00.000Z' }),
      makeApprovedEdit('edit-other-format', 5, {
        formatId: 'format-2',
        approvedAt: '2026-12-16T10:00:00.000Z',
      }),
      makeApprovedEdit('edit-other-station', 6, {
        station: 'look',
        approvedAt: '2026-12-16T11:00:00.000Z',
      }),
    ];
    const store = await seededStore();
    const source = fixedSource(edits);
    const { runner, requests } = makeStationRunner(
      () => makeBaselineDraft(0),
      () => makeApprovedDraft(0),
    );
    const { judge } = fixedJudge('candidate');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      editLimit: 2,
      source: source.source,
      store,
      runStation: runner,
      judge,
      idFactory: evalIds(),
    });
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') {
      throw new Error('Expected the replay test to finish.');
    }
    expect(outcome.evaluatedEditIds).toEqual(['edit-2', 'edit-3']);
    expect(requests.map((request) => `${request.edit.editId}:${request.variant}`)).toEqual([
      'edit-2:baseline',
      'edit-2:candidate',
      'edit-3:baseline',
      'edit-3:candidate',
    ]);
    expect(requests.every((request) => request.proposal.id === 'proposal-1')).toBe(true);
    expect(outcome.evals).toHaveLength(8);
  });

  it('skips a format with no approved edits without marking the proposal ready', async () => {
    const store = await seededStore();
    const source = fixedSource([]);
    const { runner } = makeStationRunner(
      () => makeBaselineDraft(0),
      () => makeApprovedDraft(0),
    );
    const { judge } = fixedJudge('candidate');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      source: source.source,
      store,
      runStation: runner,
      judge,
    });
    expect(outcome).toEqual({
      status: 'skipped',
      proposalId: 'proposal-1',
      reason: 'no-approved-edits',
      station: 'captions',
    });
    expect((await store.findProposal('proposal-1'))?.state).toBe('draft');
    expect(await store.listProposalEvals('proposal-1')).toEqual([]);
  });

  it('returns aborted before work and restores the proposal state when aborted mid-run', async () => {
    const store = await seededStore();
    const source = fixedSource(seededEdits(1));
    const { runner } = makeStationRunner(
      () => makeBaselineDraft(0),
      () => makeApprovedDraft(0),
    );
    const { judge } = fixedJudge('candidate');
    const preAborted = new AbortController();
    preAborted.abort();
    const before = await runReplayTest({
      proposalId: 'proposal-1',
      source: source.source,
      store,
      runStation: runner,
      judge,
      signal: preAborted.signal,
    });
    expect(before).toEqual({ status: 'aborted', proposalId: 'proposal-1' });
    expect(source.calls()).toBe(0);

    const controller = new AbortController();
    const { runner: abortingRunner } = makeStationRunner(
      () => {
        controller.abort();
        return makeApprovedDraft(0);
      },
      () => makeApprovedDraft(0),
    );
    const during = await runReplayTest({
      proposalId: 'proposal-1',
      source: source.source,
      store,
      runStation: abortingRunner,
      judge,
      signal: controller.signal,
    });
    expect(during).toEqual({ status: 'aborted', proposalId: 'proposal-1' });
    expect((await store.findProposal('proposal-1'))?.state).toBe('draft');
    expect(await store.listProposalEvals('proposal-1')).toEqual([]);
  });

  it('returns a failed outcome with the run finding code when the station runner throws', async () => {
    const store = await seededStore();
    const source = fixedSource(seededEdits(1));
    const { judge } = fixedJudge('candidate');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      source: source.source,
      store,
      runStation: () => Promise.reject(new Error('agent crashed')),
      judge,
    });
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') {
      expect(outcome.issue.code).toBe(REPLAY_RUN_FAILED_CODE);
      expect(outcome.issue.message).toContain('agent crashed');
    }
    expect((await store.findProposal('proposal-1'))?.state).toBe('draft');
    expect(await store.listProposalEvals('proposal-1')).toEqual([]);
  });
});

describe('replay evaluation and stored rows', () => {
  it('stores proposal_evals and marks ready for a proposal that matches the approved edits', async () => {
    const edits = seededEdits(6);
    const store = await seededStore();
    const source = fixedSource(edits);
    const { runner, requests } = makeStationRunner(
      (edit) => makeBaselineDraft(Number(edit.editId.replace('edit-', ''))),
      (edit) => makeApprovedDraft(Number(edit.editId.replace('edit-', ''))),
    );
    const { judge, inputs } = fixedJudge('candidate');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      source: source.source,
      store,
      runStation: runner,
      judge,
      idFactory: evalIds(),
    });
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') {
      throw new Error('Expected the replay test to finish.');
    }
    expect(outcome.evaluatedEditIds).toEqual(['edit-5', 'edit-4', 'edit-3', 'edit-2', 'edit-1']);
    expect(requests).toHaveLength(10);
    expect(inputs).toHaveLength(5);
    expect(inputs[0]?.edit.editId).toBe('edit-5');
    expect(outcome.comparison.candidateBetterOnEveryMetric).toBe(true);
    expect(outcome.comparison.candidateWorseOnEveryMetric).toBe(false);
    expect(outcome.proposal.state).toBe('ready');
    expect(await store.listProposalEvals('proposal-1')).toEqual(outcome.evals);
    expect(outcome.evals).toHaveLength(20);

    const firstEdit = outcome.evals.filter((row) => row.editId === 'edit-5');
    expect(firstEdit.map((row) => row.metric)).toEqual(REPLAY_METRICS);
    const approved = edits[5]?.approved;
    if (approved === undefined) {
      throw new Error('Missing seeded approved draft.');
    }
    const baseline = makeBaselineDraft(5);
    expect(firstEdit).toEqual([
      {
        id: 'eval-1',
        proposalId: 'proposal-1',
        editId: 'edit-5',
        station: 'captions',
        metric: 'cut-frames-off',
        baseline: cutFramesOff(baseline, approved),
        candidate: 0,
        judgePreference: null,
      },
      {
        id: 'eval-2',
        proposalId: 'proposal-1',
        editId: 'edit-5',
        station: 'captions',
        metric: 'caption-edit-distance',
        baseline: captionEditDistance(baseline, approved),
        candidate: 0,
        judgePreference: null,
      },
      {
        id: 'eval-3',
        proposalId: 'proposal-1',
        editId: 'edit-5',
        station: 'captions',
        metric: 'take-agreement',
        baseline: takeAgreement(baseline, approved),
        candidate: 1,
        judgePreference: null,
      },
      {
        id: 'eval-4',
        proposalId: 'proposal-1',
        editId: 'edit-5',
        station: 'captions',
        metric: 'judge-preference',
        baseline: null,
        candidate: null,
        judgePreference: 'candidate',
      },
    ]);
    expect(checkProposalApprovable('proposal-1', outcome.evals)).toEqual({ ok: true });
  });

  it('stores worse numbers and still marks ready for a harmful proposal', async () => {
    const edits = seededEdits(3);
    const store = await seededStore();
    const source = fixedSource(edits);
    const { runner } = makeStationRunner(
      (edit) => makeBaselineDraft(Number(edit.editId.replace('edit-', ''))),
      (edit) => makeHarmfulDraft(Number(edit.editId.replace('edit-', ''))),
    );
    const { judge } = fixedJudge('baseline');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      editLimit: 3,
      source: source.source,
      store,
      runStation: runner,
      judge,
      idFactory: evalIds(),
    });
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') {
      throw new Error('Expected the replay test to finish.');
    }
    expect(outcome.comparison.candidateBetterOnEveryMetric).toBe(false);
    expect(outcome.comparison.candidateWorseOnEveryMetric).toBe(true);
    expect(outcome.evals).toHaveLength(12);
    expect(outcome.proposal.state).toBe('ready');
    expect(await store.listProposalEvals('proposal-1')).toEqual(outcome.evals);
  });

  it('replaces earlier evaluation rows when the proposal is replayed again', async () => {
    const store = await seededStore();
    await store.replaceProposalEvals('proposal-1', [
      {
        id: 'old-eval',
        proposalId: 'proposal-1',
        editId: 'edit-old',
        station: 'captions',
        metric: 'cut-frames-off',
        baseline: 1,
        candidate: 1,
        judgePreference: null,
      },
    ]);
    const source = fixedSource(seededEdits(1));
    const { runner } = makeStationRunner(
      () => makeBaselineDraft(0),
      () => makeApprovedDraft(0),
    );
    const { judge } = fixedJudge('candidate');
    const outcome = await runReplayTest({
      proposalId: 'proposal-1',
      source: source.source,
      store,
      runStation: runner,
      judge,
      idFactory: evalIds(),
    });
    expect(outcome.status).toBe('done');
    const stored = await store.listProposalEvals('proposal-1');
    expect(stored).toHaveLength(4);
    expect(stored.some((row) => row.id === 'old-eval')).toBe(false);
  });
});

describe('proposal approval rule and in-memory replay store', () => {
  it('refuses to approve a proposal with no replay evaluations', () => {
    const refused = checkProposalApprovable('proposal-1', []);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe(PROPOSAL_EVALS_REQUIRED_CODE);
      expect(refused.message).toContain('proposal-1');
      expect(refused.hint).not.toBe('');
    }
    const otherProposal = checkProposalApprovable('proposal-1', [
      {
        id: 'eval-1',
        proposalId: 'proposal-2',
        editId: 'edit-1',
        station: 'captions',
        metric: 'cut-frames-off',
        baseline: 2,
        candidate: 0,
        judgePreference: null,
      },
    ]);
    expect(otherProposal.ok).toBe(false);
    expect(checkProposalApprovable('  ', [])).toMatchObject({
      ok: false,
      code: PROPOSAL_EVALS_REQUIRED_CODE,
    });
  });

  it('clones rows and applies conditional transitions in the in-memory store', async () => {
    const store = new InMemoryReplayStore();
    const proposal = makeReplayProposal('proposal-1');
    await store.insertProposal(proposal);
    proposal.title = 'Mutated';
    expect((await store.findProposal('proposal-1'))?.title).toBe('Highlight numbers in red');
    expect(await store.findProposal('missing')).toBeUndefined();
    expect((await store.listProposals()).map((row) => row.id)).toEqual(['proposal-1']);

    const rows = [
      {
        id: 'eval-1',
        proposalId: 'proposal-1',
        editId: 'edit-1',
        station: 'captions' as const,
        metric: 'cut-frames-off' as const,
        baseline: 2,
        candidate: 0,
        judgePreference: null,
      },
    ];
    await store.replaceProposalEvals('proposal-1', rows);
    const firstRow = rows[0];
    if (firstRow !== undefined) {
      firstRow.baseline = 99;
    }
    expect((await store.listProposalEvals('proposal-1'))[0]?.baseline).toBe(2);
    expect(await store.listProposalEvals('missing')).toEqual([]);
    expect(await store.transitionProposalState('proposal-1', 'evaluating', ['draft'])).toBe(true);
    expect((await store.findProposal('proposal-1'))?.state).toBe('evaluating');
    expect(await store.transitionProposalState('proposal-1', 'ready', ['draft'])).toBe(false);
    expect((await store.findProposal('proposal-1'))?.state).toBe('evaluating');
    expect(await store.commitProposalEvals('proposal-1', [])).toBe(true);
    expect((await store.findProposal('proposal-1'))?.state).toBe('ready');
    expect(await store.listProposalEvals('proposal-1')).toEqual([]);
    expect(await store.commitProposalEvals('proposal-1', rows)).toBe(false);
    expect(await store.transitionProposalState('missing', 'ready', ['draft'])).toBe(false);
  });
});
