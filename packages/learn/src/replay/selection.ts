import { REPLAYABLE_PROPOSAL_KINDS, REPLAY_SPEC_INVALID_CODE, REPLAY_STATIONS } from './types.js';
import type { ReplayApprovedEdit } from './ports.js';
import type { ProposalState, ReplayIssue, ReplayProposalRow, ReplayStation } from './types.js';

/**
 * Replay target validation and approved-edit selection (P13.06): decides
 * which proposal can be replayed, which proposal states may start a replay,
 * which station it affects, and which last N approved edits of the format
 * are re-run. Kept separate from the runner so request validation is pure
 * and every rule is testable on its own.
 */

/**
 * Proposal states a replay test may start from: undecided proposals only.
 * Approved, rejected and evaluating proposals are refused so a background
 * job that waited in the queue never overwrites an owner decision or
 * another run's evaluations.
 */
const REPLAYABLE_PROPOSAL_STATES: readonly ProposalState[] = ['draft', 'ready', 'changes'];

/** A validated replay target with every field the runner needs. */
export interface ValidatedTarget {
  /** Proposal to replay. */
  proposal: ReplayProposalRow;
  /** Format the proposal belongs to. */
  formatId: string;
  /** Station the proposal affects. */
  station: ReplayStation;
  /** Number of recent approved edits to replay. */
  editLimit: number;
}

/** Result of validating a replay proposal and edit limit. */
export type TargetValidation =
  { ok: true; target: ValidatedTarget } | { ok: false; issues: ReplayIssue[] };

/**
 * Whether a value is one of the section 11 station names.
 *
 * @param value - Candidate station name.
 * @returns True when the value is a replay station.
 */
function isReplayStation(value: unknown): value is ReplayStation {
  return typeof value === 'string' && (REPLAY_STATIONS as readonly string[]).includes(value);
}

/**
 * Whether a proposal kind can be replay-tested.
 *
 * @param kind - Proposal kind to check.
 * @returns True for preset, playbook, skill and judge-rubric proposals.
 */
function isReplayableKind(kind: ReplayProposalRow['kind']): boolean {
  return (REPLAYABLE_PROPOSAL_KINDS as readonly string[]).includes(kind);
}

/**
 * Reads the affected station from a proposal's change object. Every
 * replayable proposal names the station inside `change.station`; without
 * it the replay cannot know which station to re-run.
 *
 * @param proposal - Proposal whose change is read.
 * @returns The station name, or undefined when absent or invalid.
 */
function affectedStationOf(proposal: ReplayProposalRow): ReplayStation | undefined {
  const candidateStation = proposal.change.station;
  return isReplayStation(candidateStation) ? candidateStation : undefined;
}

/**
 * Validates the proposal and edit limit, collecting every problem at once
 * so a malformed job request is fixed in one pass (C4). It stays one
 * function because every field of the target is checked on loaded data.
 *
 * @param proposal - Loaded proposal, or undefined when missing.
 * @param proposalId - Requested proposal id.
 * @param editLimit - Requested number of edits to replay.
 * @returns The validated target or every issue found.
 */
export function validateTarget(
  proposal: ReplayProposalRow | undefined,
  proposalId: string,
  editLimit: number,
): TargetValidation {
  const issues: ReplayIssue[] = [];
  if (proposal === undefined) {
    issues.push({
      code: REPLAY_SPEC_INVALID_CODE,
      path: 'proposalId',
      message: `No proposal was found with id "${proposalId}".`,
      hint: 'Pass the id of a stored proposal to replay.',
    });
    if (!Number.isInteger(editLimit) || editLimit <= 0) {
      issues.push({
        code: REPLAY_SPEC_INVALID_CODE,
        path: 'editLimit',
        message: `The replay test needs a whole edit limit above 0; got ${String(editLimit)}.`,
        hint: 'Pass a positive whole number of approved edits to replay, or omit it to use the default 5.',
      });
    }
    return { ok: false, issues };
  }
  if (!isReplayableKind(proposal.kind)) {
    issues.push({
      code: REPLAY_SPEC_INVALID_CODE,
      path: 'proposal.kind',
      message: `Proposal kind "${proposal.kind}" is not replay-tested; only preset, playbook, skill and judge-rubric proposals are.`,
      hint: 'Send golden items, block requests and engine issues to their own loops.',
    });
  }
  if (!REPLAYABLE_PROPOSAL_STATES.includes(proposal.state)) {
    issues.push({
      code: REPLAY_SPEC_INVALID_CODE,
      path: 'proposal.state',
      message: `Proposal state "${proposal.state}" cannot be replay-tested; only draft, ready and changes proposals can.`,
      hint: 'Run the replay test before the owner decides the proposal, and wait for a running replay to finish first.',
    });
  }
  const formatId = proposal.formatId?.trim() ?? '';
  if (formatId === '') {
    issues.push({
      code: REPLAY_SPEC_INVALID_CODE,
      path: 'proposal.formatId',
      message: 'The replay test needs the format the proposal belongs to.',
      hint: 'Set the proposal format id before replaying it on the format approved edits.',
    });
  }
  const station = affectedStationOf(proposal);
  if (station === undefined) {
    issues.push({
      code: REPLAY_SPEC_INVALID_CODE,
      path: 'proposal.change.station',
      message: 'The replay test cannot tell which station the proposal affects.',
      hint: 'Name the affected station in proposal.change.station, for example "captions".',
    });
  }
  if (!Number.isInteger(editLimit) || editLimit <= 0) {
    issues.push({
      code: REPLAY_SPEC_INVALID_CODE,
      path: 'editLimit',
      message: `The replay test needs a whole edit limit above 0; got ${String(editLimit)}.`,
      hint: 'Pass a positive whole number of approved edits to replay, or omit it to use the default 5.',
    });
  }
  if (issues.length > 0 || station === undefined) {
    return { ok: false, issues };
  }
  return { ok: true, target: { proposal, formatId, station, editLimit } };
}

/**
 * Parses one approval timestamp; an unreadable timestamp sorts oldest so a
 * malformed row never displaces a real recent edit.
 *
 * @param approvedAt - ISO timestamp from the approved edit.
 * @returns Milliseconds since the epoch, or 0.
 */
function approvalTimestamp(approvedAt: string): number {
  const parsed = Date.parse(approvedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Filters approved edits to the format and station and picks the last N by
 * approval time, newest first, with edit id as the deterministic tie-break.
 *
 * @param edits - Approved edits returned by the source port.
 * @param formatId - Format that owns the replay.
 * @param station - Affected station.
 * @param limit - Maximum number of edits to replay.
 * @returns The selected edits, newest first.
 */
export function selectLastApprovedEdits(
  edits: readonly ReplayApprovedEdit[],
  formatId: string,
  station: ReplayStation,
  limit: number,
): ReplayApprovedEdit[] {
  return edits
    .filter((edit) => edit.formatId === formatId && edit.station === station)
    .sort((first, second) => {
      const timeDifference =
        approvalTimestamp(second.approvedAt) - approvalTimestamp(first.approvedAt);
      if (timeDifference !== 0) {
        return timeDifference;
      }
      return first.editId < second.editId ? -1 : first.editId > second.editId ? 1 : 0;
    })
    .slice(0, limit);
}
