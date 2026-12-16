import { DEFAULT_REPLAY_EDIT_COUNT, REPLAY_SPEC_INVALID_CODE } from './types.js';
import type { ReplayIssue } from './types.js';

/**
 * Replay job payload (P13.06; `plan/factory.md` section 4a): replay tests
 * run as background work in the agent pool, so they take idle slots only
 * and pause when station work arrives or the host is under pressure.
 */

/** One queued replay-test job payload, mirroring the server `jobs` queue entry. */
export interface ReplayJob {
  /** Pool the job queues in; replay re-runs station agents. */
  pool: 'agent';
  /** Job kind the scheduler and worker route by. */
  kind: 'replay-test';
  /** Background work runs only on idle slots and pauses for foreground jobs. */
  background: true;
  /** Proposal the job evaluates, echoed at the top level like learning jobs. */
  proposalId: string;
  /** Structured payload the worker reads. */
  payload: {
    /** Proposal id to replay. */
    proposalId: string;
    /** How many recent approved edits to replay. */
    editLimit: number;
  };
}

/** Result of building one replay job payload. */
export type ReplayJobBuildResult = { ok: true; job: ReplayJob } | { ok: false; issue: ReplayIssue };

/**
 * Whether a number is a whole positive edit limit.
 *
 * @param value - Candidate edit limit.
 * @returns True for integers at or above 1.
 */
function isPositiveWholeNumber(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

/**
 * Builds the background agent-pool job for one proposal's replay test.
 * Rejects a blank proposal id or an edit limit that is not a whole number
 * above zero so the queue never receives a job that cannot run.
 *
 * @param proposalId - Proposal id to replay.
 * @param editLimit - Number of recent approved edits to replay; default 5.
 * @returns Either the job payload or a `CR-E9803` validation issue.
 */
export function buildReplayJob(
  proposalId: string,
  editLimit: number = DEFAULT_REPLAY_EDIT_COUNT,
): ReplayJobBuildResult {
  const trimmedProposalId = proposalId.trim();
  if (trimmedProposalId === '') {
    return {
      ok: false,
      issue: {
        code: REPLAY_SPEC_INVALID_CODE,
        path: 'proposalId',
        message: 'The replay job needs a proposal id.',
        hint: 'Pass the id of a stored proposal to replay.',
      },
    };
  }
  if (!isPositiveWholeNumber(editLimit)) {
    return {
      ok: false,
      issue: {
        code: REPLAY_SPEC_INVALID_CODE,
        path: 'editLimit',
        message: `The replay job needs a whole edit limit above 0; got ${String(editLimit)}.`,
        hint: 'Pass a positive whole number of approved edits to replay, or omit it to use the default 5.',
      },
    };
  }
  return {
    ok: true,
    job: {
      pool: 'agent',
      kind: 'replay-test',
      background: true,
      proposalId: trimmedProposalId,
      payload: { proposalId: trimmedProposalId, editLimit },
    },
  };
}
