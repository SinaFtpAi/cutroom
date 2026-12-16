import { captionEditDistance, cutFramesOff, takeAgreement } from './metrics.js';
import type { ReplayDraft } from './metrics.js';
import { JUDGE_PREFERENCES } from './types.js';
import type { ReplayApprovedEdit } from './ports.js';
import type { JudgePreference, ProposalEvalRow } from './types.js';

/**
 * Replay evaluation rows (P13.06): turns one replayed edit's baseline and
 * candidate drafts into the four `proposal_evals` rows, and guards the
 * judge port's preference value at the effect boundary.
 */

/**
 * Whether a value is one of the judge preference values.
 *
 * @param value - Candidate preference value.
 * @returns True when the value is `baseline`, `candidate` or `tie`.
 */
export function isJudgePreference(value: unknown): value is JudgePreference {
  return typeof value === 'string' && (JUDGE_PREFERENCES as readonly string[]).includes(value);
}

/**
 * Builds the four `proposal_evals` rows of one replayed edit: cut frames
 * off, caption edit distance, take agreement against the approved snapshot,
 * and the judge preference row.
 *
 * @param input - Proposal id, approved edit, both drafts, preference and id factory.
 * @returns The four rows in `REPLAY_METRICS` order.
 */
export function buildEvaluationRows(input: {
  proposalId: string;
  edit: ReplayApprovedEdit;
  baseline: ReplayDraft;
  candidate: ReplayDraft;
  preference: JudgePreference;
  idFactory: () => string;
}): ProposalEvalRow[] {
  const common = {
    proposalId: input.proposalId,
    editId: input.edit.editId,
    station: input.edit.station,
  };
  return [
    {
      id: input.idFactory(),
      ...common,
      metric: 'cut-frames-off',
      baseline: cutFramesOff(input.baseline, input.edit.approved),
      candidate: cutFramesOff(input.candidate, input.edit.approved),
      judgePreference: null,
    },
    {
      id: input.idFactory(),
      ...common,
      metric: 'caption-edit-distance',
      baseline: captionEditDistance(input.baseline, input.edit.approved),
      candidate: captionEditDistance(input.candidate, input.edit.approved),
      judgePreference: null,
    },
    {
      id: input.idFactory(),
      ...common,
      metric: 'take-agreement',
      baseline: takeAgreement(input.baseline, input.edit.approved),
      candidate: takeAgreement(input.candidate, input.edit.approved),
      judgePreference: null,
    },
    {
      id: input.idFactory(),
      ...common,
      metric: 'judge-preference',
      baseline: null,
      candidate: null,
      judgePreference: input.preference,
    },
  ];
}
