import { describe, expect, it } from 'vitest';

import { PROPOSAL_DECISION_INVALID_CODE, decideProposal } from '../src/proposals/decide.js';
import type { DecisionProposalRow } from '../src/proposals/decide.js';
import {
  CURRENT_FORMAT,
  OWNER,
  expectDecisionError,
  makeHarness,
  makeProposal,
} from './proposals-decide-harness.js';

describe('proposal change rules (P13.08)', () => {
  it('approves whole preset, playbook and rubric replacements and keeps other kinds unchanged', async () => {
    const cases = [
      {
        proposal: makeProposal('proposal-preset-replace', {
          kind: 'preset',
          change: { preset: { format: { fps: 24 } } },
        }),
        check: (harness: ReturnType<typeof makeHarness>): void => {
          expect(harness.currentFormat().preset).toEqual({ format: { fps: 24 } });
        },
      },
      {
        proposal: makeProposal('proposal-playbook-replace', {
          change: { playbook: '# New\n- Rule\n' },
        }),
        check: (harness: ReturnType<typeof makeHarness>): void => {
          expect(harness.currentFormat().playbook).toBe('# New\n- Rule\n');
        },
      },
      {
        proposal: makeProposal('proposal-rubric-replace', {
          kind: 'judge-rubric',
          change: { rubric: '# Rubric\n- New rule\n' },
        }),
        check: (harness: ReturnType<typeof makeHarness>): void => {
          expect(harness.currentFormat().rubric).toBe('# Rubric\n- New rule\n');
        },
      },
      {
        proposal: makeProposal('proposal-golden', {
          kind: 'golden',
          change: { why: 'Sets the bar.' },
        }),
        check: (harness: ReturnType<typeof makeHarness>): void => {
          expect(harness.currentFormat().playbook).toBe(CURRENT_FORMAT.playbook);
        },
      },
    ];
    for (const entry of cases) {
      const harness = makeHarness(entry.proposal);
      const result = await decideProposal({
        ...harness.input,
        proposalId: entry.proposal.id,
        decision: 'approved',
        actor: OWNER,
        note: '   ',
      });
      expect(result.status).toBe('approved');
      if (result.status === 'approved') {
        expect(result.proposal.decidedNote).toBeNull();
      }
      entry.check(harness);
    }
  });

  it('refuses approval with empty evidence and publishes no format version', async () => {
    const harness = makeHarness(
      makeProposal('proposal-no-evidence', {
        change: { station: 'captions', rule: 'Highlight numbers in red.' },
        evidenceEventIds: [],
      }),
    );
    const error = await expectDecisionError(
      { ...harness.input, proposalId: 'proposal-no-evidence', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(error.finding.message).toContain('no evidence');
    expect(error.finding.hint).toContain('evidenceEventIds');
    expect(harness.published).toHaveLength(0);
    expect(harness.currentProposal()).toMatchObject({ state: 'ready', formatVersionId: null });
  });

  it('refuses blank or repeated evidence event ids without writing a version', async () => {
    for (const evidenceEventIds of [
      ['fb-1', '  '],
      ['fb-1', 'fb-1'],
    ]) {
      const harness = makeHarness(
        makeProposal('proposal-bad-evidence', {
          change: { station: 'captions', rule: 'Highlight numbers in red.' },
          evidenceEventIds,
        }),
      );
      await expectDecisionError(
        {
          ...harness.input,
          proposalId: 'proposal-bad-evidence',
          decision: 'approved',
          actor: OWNER,
        },
        PROPOSAL_DECISION_INVALID_CODE,
      );
      expect(harness.published).toHaveLength(0);
    }
  });

  it('refuses cross-kind change fields for preset, playbook and judge-rubric proposals', async () => {
    const cases: Partial<DecisionProposalRow>[] = [
      { kind: 'preset', change: { playbook: '# New\n- Rule\n' } },
      { kind: 'preset', change: { preset: { format: { fps: 24 } }, rubric: '# Rubric\n' } },
      { kind: 'playbook', change: { preset: { format: { fps: 24 } } } },
      { kind: 'playbook', change: { playbook: '# New\n- Rule\n', rubric: '# Rubric\n' } },
      { kind: 'playbook', change: { station: 'captions', rule: 'Rule.', path: 'format.fps' } },
      { kind: 'judge-rubric', change: { playbook: '# New\n- Rule\n' } },
      { kind: 'judge-rubric', change: { rubric: '# Rubric\n', preset: { format: { fps: 24 } } } },
    ];
    for (const [index, overrides] of cases.entries()) {
      const harness = makeHarness(makeProposal(`proposal-cross-${String(index)}`, overrides));
      await expectDecisionError(
        {
          ...harness.input,
          proposalId: `proposal-cross-${String(index)}`,
          decision: 'approved',
          actor: OWNER,
        },
        PROPOSAL_DECISION_INVALID_CODE,
      );
      expect(harness.published).toHaveLength(0);
      expect(harness.currentProposal().state).toBe('ready');
      expect(harness.currentFormat()).toEqual(CURRENT_FORMAT);
    }
  });

  it('refuses a station-skill proposal instead of editing the playbook', async () => {
    const harness = makeHarness(
      makeProposal('proposal-skill', {
        kind: 'skill',
        change: { station: 'captions', rule: 'Skill rule.' },
      }),
    );
    const error = await expectDecisionError(
      { ...harness.input, proposalId: 'proposal-skill', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(error.finding.message).toContain('station skill');
    expect(harness.published).toHaveLength(0);
    expect(harness.currentFormat().playbook).toBe(CURRENT_FORMAT.playbook);
    expect(harness.currentProposal().state).toBe('ready');
  });

  it('refuses format keys on proposal kinds that do not change the format snapshot', async () => {
    for (const kind of ['golden', 'block-request', 'engine-issue'] as const) {
      const harness = makeHarness(
        makeProposal(`proposal-${kind}`, {
          kind,
          change: { playbook: '# Hijacked\n- Rule\n' },
        }),
      );
      await expectDecisionError(
        {
          ...harness.input,
          proposalId: `proposal-${kind}`,
          decision: 'approved',
          actor: OWNER,
        },
        PROPOSAL_DECISION_INVALID_CODE,
      );
      expect(harness.published).toHaveLength(0);
      expect(harness.currentFormat().playbook).toBe(CURRENT_FORMAT.playbook);
    }
  });

  it('rejects present but blank station fields on rule changes', async () => {
    const harness = makeHarness(
      makeProposal('proposal-blank-station', {
        change: { station: '   ', rule: 'Rule.' },
      }),
    );
    await expectDecisionError(
      {
        ...harness.input,
        proposalId: 'proposal-blank-station',
        decision: 'approved',
        actor: OWNER,
      },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    expect(harness.published).toHaveLength(0);
  });

  it('rejects non-string replacement playbook and rubric changes', async () => {
    const playbook = makeHarness(
      makeProposal('proposal-playbook-bad', { change: { playbook: 42 } }),
    );
    await expectDecisionError(
      {
        ...playbook.input,
        proposalId: 'proposal-playbook-bad',
        decision: 'approved',
        actor: OWNER,
      },
      PROPOSAL_DECISION_INVALID_CODE,
    );
    const rubric = makeHarness(
      makeProposal('proposal-rubric-bad', {
        kind: 'judge-rubric',
        change: { rubric: null },
      }),
    );
    await expectDecisionError(
      { ...rubric.input, proposalId: 'proposal-rubric-bad', decision: 'approved', actor: OWNER },
      PROPOSAL_DECISION_INVALID_CODE,
    );
  });
});
