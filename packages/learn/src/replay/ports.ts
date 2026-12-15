import type { ReplayDraft } from './metrics.js';
import type {
  JudgePreference,
  ProposalEvalRow,
  ProposalState,
  ReplayProposalRow,
  ReplayStation,
} from './types.js';

/**
 * Replay-test ports (P13.06; `plan/factory.md` section 6): what one replay
 * run needs from outside itself — the approved edits of a format, a
 * sandboxed station agent run with and without the proposal, the pairwise
 * judge, and the proposal/evaluation store. Every effect is a caller port
 * so the runner uses the server's real wiring in production and scripted
 * fakes in tests, and takes the run's optional `AbortSignal` last.
 */

/**
 * Inputs of one approved edit that a station replay needs to draft it
 * again: the format's preset and playbook, the station skill and rubric,
 * and the edit spec. Held opaque as records so replay does not own the
 * schema shapes.
 */
export interface ReplayStationInputs {
  /** Resolved format preset as a plain object. */
  preset: Readonly<Record<string, unknown>>;
  /** Format playbook text. */
  playbook: string;
  /** Edit spec of the approved edit as a plain object. */
  editSpec: Readonly<Record<string, unknown>>;
  /** Station skill text, when the format has one. */
  skillText?: string | undefined;
  /** Format judge rubric text, for a judge-rubric proposal. */
  rubric?: string | undefined;
}

/**
 * One approved edit of a format as the replay test reads it: the approved
 * draft snapshot to compare against plus the inputs needed to re-run the
 * affected station.
 */
export interface ReplayApprovedEdit {
  /** Edit id (`edits.id`). */
  editId: string;
  /** Format the edit belongs to (`edits.format_id`). */
  formatId: string;
  /** Station that was approved on the edit. */
  station: ReplayStation;
  /** When the approver accepted the station (ISO 8601), newest first in selection. */
  approvedAt: string;
  /** Approved edit version id (`stations.approved_version_id`). */
  approvedVersionId: string;
  /** Approved draft snapshot, the bar every replay compares against. */
  approved: ReplayDraft;
  /** Inputs the station runner needs to draft the edit again. */
  inputs: ReplayStationInputs;
}

/**
 * Reads approved edits for one format and station. The runner selects the
 * last N itself so selection order and filtering stay deterministic and
 * testable; the port may return any order.
 */
export interface ReplaySourcePort {
  /**
   * Lists approved edits of one format, with their approved snapshots.
   *
   * @param input - Format id and affected station to list.
   * @param signal - Caller cancellation, when given.
   * @returns Approved edits in any order.
   */
  listApprovedEdits(
    input: { formatId: string; station: ReplayStation },
    signal?: AbortSignal,
  ): Promise<readonly ReplayApprovedEdit[]>;
}

/** Which side of a replay run one station draft belongs to. */
export type ReplayVariant = 'baseline' | 'candidate';

/** One station re-run request: baseline without the proposal, candidate with it. */
export interface ReplayStationRequest {
  /** Proposal being tested. */
  proposal: ReplayProposalRow;
  /** Approved edit being replayed, including its source inputs. */
  edit: ReplayApprovedEdit;
  /** Whether the proposal is applied (`candidate`) or not (`baseline`). */
  variant: ReplayVariant;
}

/**
 * Re-runs one station agent on one approved edit, with or without the
 * proposal, and returns the draft artifact to score. Production wiring
 * maps this onto the station drafter and a sandbox; tests script it.
 *
 * @param request - Edit, proposal and variant to draft.
 * @param signal - Caller cancellation, when given.
 * @returns The draft artifact produced by the station agent.
 */
export type ReplayStationRunner = (
  request: ReplayStationRequest,
  signal?: AbortSignal,
) => Promise<ReplayDraft>;

/** Inputs of one pairwise judge preference call. */
export interface ReplayJudgeInput {
  /** Proposal being tested. */
  proposal: ReplayProposalRow;
  /** Approved edit and its approved snapshot. */
  edit: ReplayApprovedEdit;
  /** Draft produced without the proposal. */
  baseline: ReplayDraft;
  /** Draft produced with the proposal. */
  candidate: ReplayDraft;
}

/**
 * Pairwise judge port: prefers the baseline draft, the candidate draft or
 * neither. The judge never decides the proposal; it only supplies the
 * preference stored in `proposal_evals.judge_preference`.
 *
 * @param input - Proposal, approved edit and both drafts to compare.
 * @param signal - Caller cancellation, when given.
 * @returns The judge's preference.
 */
export type ReplayJudge = (
  input: ReplayJudgeInput,
  signal?: AbortSignal,
) => Promise<JudgePreference>;

/**
 * Persistence of proposals and their replay evaluations (`proposals` and
 * `proposal_evals`, section 11). The server implements it over
 * `packages/db`; tests use {@link InMemoryReplayStore}.
 */
export interface ReplayStorePort {
  /**
   * Loads one proposal row.
   *
   * @param proposalId - Proposal id to read.
   * @param signal - Caller cancellation, when given.
   * @returns The proposal, or undefined when it does not exist.
   */
  findProposal(proposalId: string, signal?: AbortSignal): Promise<ReplayProposalRow | undefined>;
  /**
   * Moves a proposal to a new state only while its stored state is still
   * one of `expectedStates`. The conditional check keeps a stale replay
   * run from overwriting an owner decision or a concurrent run's state.
   *
   * @param proposalId - Proposal id to update.
   * @param state - New proposal state.
   * @param expectedStates - States the stored row must currently have.
   * @param signal - Caller cancellation, when given.
   * @returns True when the row was updated; false when its state had moved on.
   */
  transitionProposalState(
    proposalId: string,
    state: ProposalState,
    expectedStates: readonly ProposalState[],
    signal?: AbortSignal,
  ): Promise<boolean>;
  /**
   * Replaces one proposal's `proposal_evals` rows and moves it from
   * `evaluating` to `ready` in one conditional write, so an owner decision
   * that landed during the run is never overwritten.
   *
   * @param proposalId - Proposal whose run finished.
   * @param evals - The evaluation rows of this replay run.
   * @param signal - Caller cancellation, when given.
   * @returns True when stored and marked `ready`; false when the proposal
   *   was no longer `evaluating`.
   */
  commitProposalEvals(
    proposalId: string,
    evals: readonly ProposalEvalRow[],
    signal?: AbortSignal,
  ): Promise<boolean>;
  /**
   * Replaces every `proposal_evals` row of one proposal with the given
   * rows, so a replayed proposal never carries stale numbers.
   *
   * @param proposalId - Proposal whose rows are replaced.
   * @param evals - Replacement evaluation rows.
   * @param signal - Caller cancellation, when given.
   */
  replaceProposalEvals(
    proposalId: string,
    evals: readonly ProposalEvalRow[],
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * Lists the stored evaluation rows of one proposal.
   *
   * @param proposalId - Proposal id to read.
   * @param signal - Caller cancellation, when given.
   * @returns Stored evaluation rows, empty when none exist.
   */
  listProposalEvals(proposalId: string, signal?: AbortSignal): Promise<readonly ProposalEvalRow[]>;
}
