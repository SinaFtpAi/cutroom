import { describe, expect, it } from 'vitest';

import {
  PROPOSAL_DECISION_EVALS_CODE,
  PROPOSAL_DECISION_INVALID_CODE,
  decideProposal,
} from '../src/proposals/decide.js';
import {
  OWNER,
  expectDecisionError,
  makeHarness,
  makeProposal,
} from './proposals-decide-harness.js';

describe('approving proposals (P13.08)', () => {
  it('approves a playbook proposal with one new format version', async () => {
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
    expect(version?.input.proposalId).toBe('proposal-1');
    expect(version?.input.reason).toContain('proposal-1');
    expect(version?.input.reason).toContain('fb-1');
    expect(version?.input.reason).toContain('fb-2');
    expect(version?.input.actor).toBe('user:owner-1');
    expect(version?.input.playbook).toContain('- Highlight numbers in red.');
    expect(version?.input.playbook).toContain('## captions');
    expect(version?.input.playbook).toContain('- Keep lines short.');
    expect(version?.input.playbook).not.toContain('\u2014');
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
    expect(harness.currentFormat().preset).toEqual({
      format: { fps: 30 },
      captions: { highlights: { bad: '#ff2222' } },
    });
    expect(before.preset).toEqual({
      format: { fps: 30 },
      captions: { highlights: { bad: '#111111' } },
    });
  });

  it('creates a missing preset section on a valid preset path', async () => {
    const harness = makeHarness(
      makeProposal('proposal-nested', {
        kind: 'preset',
        change: { path: 'captions.colors.good', value: '#00aa00' },
      }),
    );
    const result = await decideProposal({
      ...harness.input,
      proposalId: 'proposal-nested',
      decision: 'approved',
      actor: OWNER,
    });
    expect(result.status).toBe('approved');
    expect(harness.currentFormat().preset).toEqual({
      format: { fps: 30 },
      captions: { highlights: { bad: '#111111' }, colors: { good: '#00aa00' } },
    });
    if (result.status === 'approved') {
      expect(result.reason).toContain('fb-1');
      expect(result.reason).not.toContain('no evidence ids');
    }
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
    const rubric = harness.published[0]?.input.rubric ?? '';
    expect(rubric).toContain('## captions');
    expect(rubric).toContain('- Numbers stay readable.');
  });

  it('approves a playbook proposal with no station by appending a global rule line', async () => {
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
      { ...harness.input, decision: 'approved', actor: OWNER },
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

  it('refuses bad preset paths and missing values without writing a version', async () => {
    const notObject = makeHarness(
      makeProposal('proposal-not-object', {
        kind: 'preset',
        change: { path: 'format.fps.value', value: 60 },
      }),
    );
    await expectDecisionError(
      { ...notObject.input, proposalId: 'proposal-not-object', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );

    const missingValue = makeHarness(
      makeProposal('proposal-missing-value', {
        kind: 'preset',
        change: { path: 'format.fps' },
      }),
    );
    await expectDecisionError(
      {
        ...missingValue.input,
        proposalId: 'proposal-missing-value',
        decision: 'approved',
        actor: OWNER,
      },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(missingValue.published).toHaveLength(0);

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

  it('refuses blank formats, missing current versions and malformed rubric rules', async () => {
    const malformed = makeHarness(
      makeProposal('proposal-malformed', { change: { station: 'captions' } }),
    );
    await expectDecisionError(
      { ...malformed.input, proposalId: 'proposal-malformed', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(malformed.published).toHaveLength(0);
    expect(malformed.currentProposal().state).toBe('ready');

    const rubric = makeHarness(
      makeProposal('proposal-rubric-bad', {
        kind: 'judge-rubric',
        change: { station: 'captions' },
      }),
    );
    await expectDecisionError(
      { ...rubric.input, proposalId: 'proposal-rubric-bad', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );

    const blankFormat = makeHarness(makeProposal('proposal-no-format', { formatId: null }));
    await expectDecisionError(
      {
        ...blankFormat.input,
        proposalId: 'proposal-no-format',
        decision: 'approved',
        actor: OWNER,
      },
      PROPOSAL_DECISION_INVALID_CODE,
    );

    const noVersion = makeHarness(makeProposal('proposal-no-version'), { missingCurrent: true });
    await expectDecisionError(
      { ...noVersion.input, proposalId: 'proposal-no-version', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(noVersion.published).toHaveLength(0);
  });
});
