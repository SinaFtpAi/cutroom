import type {
  ReplayApprovedEdit,
  ReplayDraft,
  ReplayProposalRow,
  ReplayStationInputs,
} from '../src/replay/index.js';

/**
 * Builds one seeded replay proposal row for tests.
 *
 * @param id - Proposal id.
 * @param overrides - Fields to replace on the default captions playbook proposal.
 * @returns The seeded proposal.
 */
export function makeReplayProposal(
  id: string,
  overrides: Partial<ReplayProposalRow> = {},
): ReplayProposalRow {
  return {
    id,
    formatId: 'format-1',
    kind: 'playbook',
    title: 'Highlight numbers in red',
    change: { station: 'captions', rule: 'Highlight numbers in red' },
    evidenceEventIds: ['fb-1', 'fb-2'],
    state: 'draft',
    decidedBy: null,
    decidedNote: null,
    formatVersionId: null,
    createdAt: '2026-12-14T09:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds the station inputs of one seeded approved edit.
 *
 * @param editId - Edit the inputs belong to.
 * @returns The seeded station inputs.
 */
export function makeStationInputs(editId: string): ReplayStationInputs {
  return {
    preset: { format: { fps: 30 } },
    playbook: '# Playbook\nUse red for caption numbers.',
    editSpec: { title: editId },
  };
}

/**
 * Builds the approved draft of one seeded edit.
 *
 * @param index - Position of the edit in the fixture list.
 * @returns The approved draft snapshot.
 */
export function makeApprovedDraft(index: number): ReplayDraft {
  return {
    cutFrames: [90 + index, 210 + index, 360 + index, 510 + index],
    captions: [
      { id: 'L01', text: `Line ${String(index)} has 14 shots` },
      { id: 'L02', text: 'Second caption' },
    ],
    takePicks: [
      { lineId: 'L01', takeId: 't1' },
      { lineId: 'L02', takeId: 't2' },
    ],
  };
}

/**
 * Builds a draft that drifts a little from the approved snapshot.
 *
 * @param index - Position of the edit in the fixture list.
 * @returns The baseline draft snapshot.
 */
export function makeBaselineDraft(index: number): ReplayDraft {
  return {
    cutFrames: [96 + index, 216 + index, 360 + index, 520 + index],
    captions: [
      { id: 'L01', text: `Line ${String(index)} has fourteen shots` },
      { id: 'L02', text: 'Second caption?' },
    ],
    takePicks: [
      { lineId: 'L01', takeId: 't9' },
      { lineId: 'L02', takeId: 't2' },
    ],
  };
}

/**
 * Builds a draft that drifts far from the approved snapshot.
 *
 * @param index - Position of the edit in the fixture list.
 * @returns The harmful candidate draft snapshot.
 */
export function makeHarmfulDraft(index: number): ReplayDraft {
  return {
    cutFrames: [130 + index, 280 + index, 430 + index, 610 + index],
    captions: [
      { id: 'L01', text: 'Completely wrong wording here' },
      { id: 'L02', text: 'Wrong' },
    ],
    takePicks: [
      { lineId: 'L01', takeId: 't9' },
      { lineId: 'L02', takeId: 't8' },
    ],
  };
}

/**
 * Builds one seeded approved edit row for replay tests.
 *
 * @param editId - Edit id.
 * @param index - Position of the edit in the fixture list.
 * @param overrides - Fields to replace on the default approved edit.
 * @returns The seeded approved edit.
 */
export function makeApprovedEdit(
  editId: string,
  index: number,
  overrides: Partial<ReplayApprovedEdit> = {},
): ReplayApprovedEdit {
  return {
    editId,
    formatId: 'format-1',
    station: 'captions',
    approvedAt: `2026-12-${String(10 + index).padStart(2, '0')}T10:00:00.000Z`,
    approvedVersionId: `version-${editId}`,
    approved: makeApprovedDraft(index),
    inputs: makeStationInputs(editId),
    ...overrides,
  };
}
