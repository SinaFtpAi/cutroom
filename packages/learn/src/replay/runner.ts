import { randomUUID } from 'node:crypto';

import { buildEvaluationRows, isJudgePreference } from './evaluation.js';
import { compareReplayEvals } from './metrics.js';
import type { ReplayComparison } from './metrics.js';
import type {
  ReplayApprovedEdit,
  ReplayJudge,
  ReplaySourcePort,
  ReplayStationRunner,
  ReplayStorePort,
} from './ports.js';
import { selectLastApprovedEdits, validateTarget } from './selection.js';
import type { ValidatedTarget } from './selection.js';
import {
  DEFAULT_REPLAY_EDIT_COUNT,
  REPLAY_RUN_FAILED_CODE,
  REPLAY_SPEC_INVALID_CODE,
} from './types.js';
import type { ProposalEvalRow, ReplayIssue, ReplayProposalRow, ReplayStation } from './types.js';

/**
 * Replay runner (P13.06; F-134, `plan/factory.md` section 6): for one
 * preset, playbook, skill or judge-rubric proposal, re-runs the affected
 * station on the last N approved edits of the format once without the
 * proposal (baseline) and once with it (candidate), compares both drafts
 * with the approved version, stores `proposal_evals`, and marks the
 * proposal `ready`. A run with no approved edits, an invalid request, an
 * abort or a port failure stores nothing and leaves the proposal state
 * unchanged; a proposal decided or replayed while the job waited is
 * refused so neither an owner decision nor a running replay is overwritten.
 */

/** Inputs of one replay-test run. */
export interface RunReplayTestInput {
  /** Proposal to replay. */
  proposalId: string;
  /** Source of the format's approved edits and their inputs. */
  source: ReplaySourcePort;
  /** Proposal and evaluation store. */
  store: ReplayStorePort;
  /** Station runner that drafts one edit with or without the proposal. */
  runStation: ReplayStationRunner;
  /** Pairwise judge that prefers the baseline or candidate draft. */
  judge: ReplayJudge;
  /** Number of recent approved edits to replay; default 5. */
  editLimit?: number | undefined;
  /** Evaluation row id factory; `crypto.randomUUID` by default. */
  idFactory?: (() => string) | undefined;
  /** Caller cancellation; checked before and after every port call. */
  signal?: AbortSignal | undefined;
}

/** Outcome of one replay-test run. */
export type ReplayTestOutcome =
  | {
      status: 'done';
      proposalId: string;
      /** Proposal with its new `ready` state. */
      proposal: ReplayProposalRow;
      station: ReplayStation;
      editLimit: number;
      /** Approved edits that were replayed, newest first. */
      evaluatedEditIds: string[];
      /** Evaluation rows stored for the proposal. */
      evals: ProposalEvalRow[];
      /** Aggregate candidate-versus-baseline comparison. */
      comparison: ReplayComparison;
    }
  | {
      status: 'invalid';
      proposalId: string;
      issues: ReplayIssue[];
    }
  | {
      status: 'skipped';
      proposalId: string;
      reason: 'no-approved-edits';
      station: ReplayStation;
    }
  | {
      status: 'aborted';
      proposalId: string;
    }
  | {
      status: 'failed';
      proposalId: string;
      issue: ReplayIssue;
    };

/** Selected target and approved edits ready for evaluation. */
interface PreparedRun {
  target: ValidatedTarget;
  edits: ReplayApprovedEdit[];
}

/** Result of loading and validating a replay target and its edits. */
type PrepareResult =
  { kind: 'ready'; prepared: PreparedRun } | { kind: 'outcome'; outcome: ReplayTestOutcome };

/** Evaluation rows and edit ids collected across the replayed edits. */
interface EvaluatedEdits {
  evals: ProposalEvalRow[];
  evaluatedEditIds: string[];
}

/** Result of evaluating all selected edits. */
type EvaluateResult =
  { kind: 'done'; result: EvaluatedEdits } | { kind: 'outcome'; outcome: ReplayTestOutcome };

/**
 * Whether a caller signal has aborted by now. A helper keeps the late
 * abort read separate from earlier checks across awaits.
 *
 * @param signal - Signal to read, when given.
 * @returns Whether the signal has aborted.
 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Builds the failed-run issue for a thrown port or unusable port result.
 *
 * @param proposalId - Proposal being replayed.
 * @param error - What the port threw or returned.
 * @returns The `CR-E9805` issue describing the failure.
 */
function runFailureIssue(proposalId: string, error: unknown): ReplayIssue {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    code: REPLAY_RUN_FAILED_CODE,
    path: 'replay',
    message: `The replay test for proposal "${proposalId}" failed: ${detail}`,
    hint: 'Check the station runner, judge port and approved edit inputs, then run the replay test again.',
  };
}

/**
 * Restores a proposal to its original state after an aborted or failed run.
 * Only a row still in `evaluating` is restored, so a decision that landed
 * during the run is not overwritten. A rollback failure is deliberately
 * swallowed because the run already has a typed outcome to report and the
 * state stays recoverable by a retry.
 *
 * @param store - Proposal store to restore.
 * @param proposalId - Proposal to restore.
 * @param state - Original state before the run marked it `evaluating`.
 */
async function restoreProposalState(
  store: ReplayStorePort,
  proposalId: string,
  state: ReplayProposalRow['state'],
): Promise<void> {
  await store.transitionProposalState(proposalId, state, ['evaluating']).catch(() => undefined);
}

/**
 * Builds the invalid outcome for a proposal whose state moved after the
 * run loaded it. Re-reads the row so the issue names the state that now
 * blocks the run, and stops before any evaluation or state write.
 *
 * @param input - Replay run inputs with its store and signal.
 * @param proposalId - Proposal whose state changed.
 * @param editLimit - Validated edit limit, reused for target validation.
 * @returns The invalid outcome with the state issue, or a failed outcome
 *   when the store read fails.
 */
async function staleProposalStateOutcome(
  input: RunReplayTestInput,
  proposalId: string,
  editLimit: number,
): Promise<ReplayTestOutcome> {
  let current: ReplayProposalRow | undefined;
  try {
    current = await input.store.findProposal(proposalId, input.signal);
  } catch (error) {
    return { status: 'failed', proposalId, issue: runFailureIssue(proposalId, error) };
  }
  if (current !== undefined) {
    const validation = validateTarget(current, proposalId, editLimit);
    if (!validation.ok) {
      return { status: 'invalid', proposalId, issues: validation.issues };
    }
  }
  return {
    status: 'invalid',
    proposalId,
    issues: [
      {
        code: REPLAY_SPEC_INVALID_CODE,
        path: 'proposal.state',
        message: `Proposal "${proposalId}" changed state while the replay test was waiting.`,
        hint: 'Run the replay test again after the current proposal state settles.',
      },
    ],
  };
}

/**
 * Loads and validates the proposal, then selects the last approved edits
 * its format and station have.
 *
 * @param input - Replay run inputs with its ports and signal.
 * @param proposalId - Requested proposal id.
 * @param editLimit - Requested number of edits to replay.
 * @returns The prepared target and edits, or an early outcome.
 */
async function prepareRun(
  input: RunReplayTestInput,
  proposalId: string,
  editLimit: number,
): Promise<PrepareResult> {
  let proposal: ReplayProposalRow | undefined;
  try {
    proposal = await input.store.findProposal(proposalId, input.signal);
  } catch (error) {
    return {
      kind: 'outcome',
      outcome: { status: 'failed', proposalId, issue: runFailureIssue(proposalId, error) },
    };
  }
  if (signalAborted(input.signal)) {
    return { kind: 'outcome', outcome: { status: 'aborted', proposalId } };
  }
  const validation = validateTarget(proposal, proposalId, editLimit);
  if (!validation.ok) {
    return {
      kind: 'outcome',
      outcome: { status: 'invalid', proposalId, issues: validation.issues },
    };
  }
  const { target } = validation;
  let approvedEdits: readonly ReplayApprovedEdit[];
  try {
    approvedEdits = await input.source.listApprovedEdits(
      { formatId: target.formatId, station: target.station },
      input.signal,
    );
  } catch (error) {
    return {
      kind: 'outcome',
      outcome: { status: 'failed', proposalId, issue: runFailureIssue(proposalId, error) },
    };
  }
  if (signalAborted(input.signal)) {
    return { kind: 'outcome', outcome: { status: 'aborted', proposalId } };
  }
  const edits = selectLastApprovedEdits(
    approvedEdits,
    target.formatId,
    target.station,
    target.editLimit,
  );
  if (edits.length === 0) {
    return {
      kind: 'outcome',
      outcome: {
        status: 'skipped',
        proposalId,
        reason: 'no-approved-edits',
        station: target.station,
      },
    };
  }
  return { kind: 'ready', prepared: { target, edits } };
}

/**
 * Marks the proposal `evaluating` only while it still holds its validated
 * state, drafts and judges every selected edit with and without the
 * proposal, and rolls the state back on abort or failure. One function
 * keeps the baseline-then-candidate order and the abort check after every
 * await in one place.
 *
 * @param input - Replay run inputs with its ports and signal.
 * @param target - Validated proposal, station and edit limit.
 * @param edits - Selected approved edits, newest first.
 * @returns The collected evaluation rows, or an early outcome.
 */
async function evaluateEdits(
  input: RunReplayTestInput,
  target: ValidatedTarget,
  edits: readonly ReplayApprovedEdit[],
): Promise<EvaluateResult> {
  const proposalId = target.proposal.id;
  const originalState = target.proposal.state;
  if (signalAborted(input.signal)) {
    return { kind: 'outcome', outcome: { status: 'aborted', proposalId } };
  }
  let transitioned: boolean;
  try {
    transitioned = await input.store.transitionProposalState(
      proposalId,
      'evaluating',
      [originalState],
      input.signal,
    );
  } catch (error) {
    return {
      kind: 'outcome',
      outcome: { status: 'failed', proposalId, issue: runFailureIssue(proposalId, error) },
    };
  }
  if (!transitioned) {
    return {
      kind: 'outcome',
      outcome: await staleProposalStateOutcome(input, proposalId, target.editLimit),
    };
  }
  const idFactory = input.idFactory ?? randomUUID;
  const evals: ProposalEvalRow[] = [];
  const evaluatedEditIds: string[] = [];
  try {
    for (const edit of edits) {
      if (signalAborted(input.signal)) {
        await restoreProposalState(input.store, proposalId, originalState);
        return { kind: 'outcome', outcome: { status: 'aborted', proposalId } };
      }
      const baseline = await input.runStation(
        { proposal: target.proposal, edit, variant: 'baseline' },
        input.signal,
      );
      if (signalAborted(input.signal)) {
        await restoreProposalState(input.store, proposalId, originalState);
        return { kind: 'outcome', outcome: { status: 'aborted', proposalId } };
      }
      const candidate = await input.runStation(
        { proposal: target.proposal, edit, variant: 'candidate' },
        input.signal,
      );
      if (signalAborted(input.signal)) {
        await restoreProposalState(input.store, proposalId, originalState);
        return { kind: 'outcome', outcome: { status: 'aborted', proposalId } };
      }
      const preference = await input.judge(
        { proposal: target.proposal, edit, baseline, candidate },
        input.signal,
      );
      if (signalAborted(input.signal)) {
        await restoreProposalState(input.store, proposalId, originalState);
        return { kind: 'outcome', outcome: { status: 'aborted', proposalId } };
      }
      if (!isJudgePreference(preference)) {
        await restoreProposalState(input.store, proposalId, originalState);
        return {
          kind: 'outcome',
          outcome: {
            status: 'failed',
            proposalId,
            issue: {
              code: REPLAY_RUN_FAILED_CODE,
              path: 'judge',
              message: `The replay judge returned an unknown preference "${String(preference)}" for edit "${edit.editId}".`,
              hint: 'Return baseline, candidate or tie from the judge port.',
            },
          },
        };
      }
      evals.push(
        ...buildEvaluationRows({
          proposalId,
          edit,
          baseline,
          candidate,
          preference,
          idFactory,
        }),
      );
      evaluatedEditIds.push(edit.editId);
    }
  } catch (error) {
    await restoreProposalState(input.store, proposalId, originalState);
    return {
      kind: 'outcome',
      outcome: { status: 'failed', proposalId, issue: runFailureIssue(proposalId, error) },
    };
  }
  return { kind: 'done', result: { evals, evaluatedEditIds } };
}

/**
 * Stores the evaluation rows and marks the proposal `ready` in one
 * conditional write, then builds the aggregate comparison. Restores the
 * original state if the store or the signal fails before the rows are
 * committed, and refuses to commit when a decision landed mid-run.
 *
 * @param input - Replay run inputs with its ports and signal.
 * @param target - Validated proposal, station and edit limit.
 * @param evaluated - Evaluation rows and edit ids from the run.
 * @returns The completed or failed outcome.
 */
async function storeEvaluation(
  input: RunReplayTestInput,
  target: ValidatedTarget,
  evaluated: EvaluatedEdits,
): Promise<ReplayTestOutcome> {
  const proposalId = target.proposal.id;
  if (signalAborted(input.signal)) {
    await restoreProposalState(input.store, proposalId, target.proposal.state);
    return { status: 'aborted', proposalId };
  }
  try {
    const committed = await input.store.commitProposalEvals(
      proposalId,
      evaluated.evals,
      input.signal,
    );
    if (!committed) {
      return await staleProposalStateOutcome(input, proposalId, target.editLimit);
    }
  } catch (error) {
    await restoreProposalState(input.store, proposalId, target.proposal.state);
    return { status: 'failed', proposalId, issue: runFailureIssue(proposalId, error) };
  }
  const readyProposal: ReplayProposalRow = { ...target.proposal, state: 'ready' };
  return {
    status: 'done',
    proposalId,
    proposal: readyProposal,
    station: target.station,
    editLimit: target.editLimit,
    evaluatedEditIds: evaluated.evaluatedEditIds,
    evals: evaluated.evals,
    comparison: compareReplayEvals(evaluated.evals),
  };
}

/**
 * Runs one replay test end to end: validates the proposal, selects the
 * last N approved edits of its format and station, drafts each edit with
 * and without the proposal, asks the judge for a preference, stores the
 * `proposal_evals` rows and marks the proposal `ready`. Aborts and port
 * failures restore the original proposal state and store no evaluations.
 *
 * @param input - Ports, proposal id, optional edit limit and cancellation.
 * @returns The completed run outcome.
 */
export async function runReplayTest(input: RunReplayTestInput): Promise<ReplayTestOutcome> {
  const { proposalId } = input;
  if (signalAborted(input.signal)) {
    return { status: 'aborted', proposalId };
  }
  const editLimit = input.editLimit ?? DEFAULT_REPLAY_EDIT_COUNT;
  const prepared = await prepareRun(input, proposalId, editLimit);
  if (prepared.kind === 'outcome') {
    return prepared.outcome;
  }
  const evaluated = await evaluateEdits(input, prepared.prepared.target, prepared.prepared.edits);
  if (evaluated.kind === 'outcome') {
    return evaluated.outcome;
  }
  return storeEvaluation(input, prepared.prepared.target, evaluated.result);
}
