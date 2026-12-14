import { CutroomError, finding } from '@cutroom/core';
import type { StationName } from '@cutroom/schema';

import type {
  AgentAdapter,
  AgentJob,
  AgentJobBundle,
  AgentMcpServer,
  AgentResult,
  AgentRole,
} from './adapter.js';
import { validateAgentResult } from './result.js';

/**
 * The agent-pool job path (`plan/architecture.md` sections 13 and 14):
 * build one {@link AgentJob}, claim leased jobs from the `agent` pool
 * through the {@link AgentJobQueue} port, run them on an adapter under
 * their time limit, validate the result, and complete or fail the job.
 *
 * The queue port is this package's side of the P9 job queue: the server
 * implements it over the `jobs` table (claim with `SKIP LOCKED`, lease
 * renewal, attempts and backoff are section 13's, owned by `packages/db`
 * and the server). `cutroom agents` (P12) is a thin loop over
 * {@link runAgentJobs}; tests drive the same loop over an in-memory
 * queue, which is the test server the P12.01 done-when names until the
 * P9 server exists.
 */

/**
 * One leased agent-pool job: its `jobs.id`, the ready-to-run agent job,
 * and how many times the queue has already tried it (section 13).
 */
export interface ClaimedAgentJob {
  /** The `jobs` row id this claim leased. */
  jobId: string;
  /** The agent job built from the row's payload and sandbox. */
  job: AgentJob;
  /** Attempts already made, as `jobs.attempts` counts them. */
  attempts: number;
}

/**
 * The server side of the agent pool, as the runner needs it. Each method
 * maps to one section 13 queue operation; the runner never touches SQL.
 */
export interface AgentJobQueue {
  /**
   * Leases the next queued agent job for `owner`, or returns `null` when
   * the pool holds no job that may run now.
   *
   * @param owner - Lease owner name (the runner's identity).
   * @returns The claimed job, or `null` when nothing is claimable.
   */
  claim(owner: string): Promise<ClaimedAgentJob | null>;
  /**
   * Stores a successful adapter result and marks the job done.
   *
   * @param claimed - The leased job that finished.
   * @param result - The validated result to store.
   */
  complete(claimed: ClaimedAgentJob, result: AgentResult): Promise<void>;
  /**
   * Records why a job failed; the queue decides retry or failure from
   * its attempt count (section 13).
   *
   * @param claimed - The leased job that failed.
   * @param reason - One sentence naming the failure.
   */
  fail(claimed: ClaimedAgentJob, reason: string): Promise<void>;
}

/**
 * Everything needed to build one {@link AgentJob}: the frozen contract
 * fields, with the MCP server optional because {@link buildAgentJob}
 * derives the standard `cutroom mcp --edit <sandbox> --scope <station>`
 * command when the caller does not name one.
 */
export interface AgentJobInput {
  /** Job id, echoed into `agent_runs` by the server. */
  id: string;
  /** What the job is for. */
  role: AgentRole;
  /** The station being drafted or revised; set for `station` jobs. */
  station?: StationName;
  /** Temp copy of the edit's text files; the only writable place. */
  sandboxDir: string;
  /** Everything the agent reads in its sandbox. */
  bundle: AgentJobBundle;
  /** MCP server command; defaults to `cutroom mcp` scoped to the station. */
  mcp?: AgentMcpServer;
  /** Model id from the ladder step. */
  model: string;
  /** Account name from the ladder step; never a credential. */
  account: string;
  /** Hard time limit in seconds; the runner aborts after it. */
  maxSeconds: number;
}

/**
 * Builds one frozen-contract agent job, filling the standard MCP server
 * command (`cutroom mcp --edit <sandboxDir> --scope <station>`, the
 * scope flag omitted when the job has no station). A caller-supplied
 * MCP command is kept unchanged.
 *
 * @param input - Job parts the caller settled (queue row and sandbox).
 * @returns The job an adapter's `run` receives.
 * @throws {CutroomError} `CR-E1104` when a required field is empty or the
 *   time limit is not a positive number of seconds.
 */
export function buildAgentJob(input: AgentJobInput): AgentJob {
  const invalid = (message: string): CutroomError => {
    const jobFinding = finding('CR-E1104', {
      message,
      hint: 'Fix the agent job input named in the finding.',
    });
    return new CutroomError(jobFinding);
  };
  if (input.id.trim() === '') {
    throw invalid('Agent job id is empty.');
  }
  if (input.sandboxDir.trim() === '') {
    throw invalid('Agent job sandboxDir is empty.');
  }
  if (input.model.trim() === '') {
    throw invalid('Agent job model is empty.');
  }
  if (input.account.trim() === '') {
    throw invalid('Agent job account is empty.');
  }
  if (!Number.isFinite(input.maxSeconds) || input.maxSeconds <= 0) {
    throw invalid('Agent job maxSeconds must be a positive number of seconds.');
  }
  const mcp: AgentMcpServer = input.mcp ?? {
    command: 'cutroom',
    args: [
      'mcp',
      '--edit',
      input.sandboxDir,
      ...(input.station === undefined ? [] : ['--scope', input.station]),
    ],
  };
  return {
    id: input.id,
    role: input.role,
    ...(input.station === undefined ? {} : { station: input.station }),
    sandboxDir: input.sandboxDir,
    bundle: input.bundle,
    mcp,
    model: input.model,
    account: input.account,
    maxSeconds: input.maxSeconds,
  };
}

/**
 * Options for one runner pass over the agent pool.
 */
export interface RunAgentJobsOptions {
  /** Lease owner name passed to every claim. */
  owner: string;
  /** The agent pool to claim from and report back to. */
  queue: AgentJobQueue;
  /** Adapter every claimed job runs on. */
  adapter: AgentAdapter;
  /** Caller cancellation; stops claiming and aborts the running job. */
  signal?: AbortSignal;
  /** Stop after this many claimed jobs; unset means drain the pool. */
  maxJobs?: number;
}

/**
 * Counts from one runner pass, so `cutroom agents` and tests can report
 * exactly what the loop did.
 */
export interface AgentRunSummary {
  /** Jobs claimed (and therefore finished one way or the other). */
  claimed: number;
  /** Jobs completed with a valid `changed` or `no-change` result. */
  completed: number;
  /** Jobs failed back to the queue (thrown, invalid, or `failed`). */
  failed: number;
}

/**
 * What one claim-and-run produced: the claimed job, plus its result on
 * completion or the one-sentence failure reason on failure. Exactly one
 * of `result` and `failure` is set.
 */
export interface AgentJobRunOutcome {
  /** The leased job that ran. */
  claimed: ClaimedAgentJob;
  /** The validated result, when the job completed. */
  result?: AgentResult;
  /** Why the job failed, when it did not complete. */
  failure?: string;
}

/**
 * Describes a thrown adapter error in one sentence for the queue: a
 * {@link CutroomError} contributes its finding code and message, any
 * other error its message, so the stored reason is actionable either way.
 *
 * @param error - Error the adapter threw.
 * @returns One-sentence failure reason.
 */
function failureReasonOf(error: unknown): string {
  if (error instanceof CutroomError) {
    return `${error.finding.code}: ${error.finding.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'The agent adapter failed without a message.';
}

/**
 * Runs one claimed job under its own time limit: the adapter signal
 * aborts when the caller aborts or when `job.maxSeconds` passes, and the
 * timer is always cleared so a finished job leaks no timer.
 *
 * @param adapter - Adapter to run.
 * @param job - The claimed job to run.
 * @param callerSignal - Caller cancellation, when given.
 * @returns The adapter result, unvalidated.
 */
async function runAdapterWithTimeout(
  adapter: AgentAdapter,
  job: AgentJob,
  callerSignal: AbortSignal | undefined,
): Promise<AgentResult> {
  const controller = new AbortController();
  const abortFromCaller = (): void => {
    controller.abort();
  };
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      controller.abort();
    } else {
      callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort();
  }, job.maxSeconds * 1000);
  try {
    return await adapter.run(job, controller.signal);
  } finally {
    clearTimeout(timer);
    if (callerSignal !== undefined) {
      callerSignal.removeEventListener('abort', abortFromCaller);
    }
  }
}

/**
 * Claims one agent-pool job, runs it, validates its result, and reports
 * the outcome back to the queue. A thrown adapter error, an invalid
 * result, or an agent-reported `failed` outcome fails the job (the queue
 * retries per section 13); a valid `changed` or `no-change` result
 * completes it. One bad job never stops the loop that calls this.
 *
 * @param options - Owner, queue, adapter, signal and job cap.
 * @returns The run outcome, or `null` when nothing was claimable (or the
 *   caller signal had already aborted, so nothing was claimed).
 */
export async function claimAndRunOneAgentJob(
  options: RunAgentJobsOptions,
): Promise<AgentJobRunOutcome | null> {
  if (options.signal?.aborted === true) {
    return null;
  }
  const claimed = await options.queue.claim(options.owner);
  if (claimed === null) {
    return null;
  }
  let result: AgentResult;
  try {
    result = await runAdapterWithTimeout(options.adapter, claimed.job, options.signal);
  } catch (error) {
    const failure = failureReasonOf(error);
    await options.queue.fail(claimed, failure);
    return { claimed, failure };
  }
  const problems = validateAgentResult(result);
  if (problems.length > 0) {
    const failure = `Invalid agent result: ${problems.join(' ')}`;
    await options.queue.fail(claimed, failure);
    return { claimed, failure };
  }
  if (result.outcome === 'failed') {
    await options.queue.fail(claimed, result.summary);
    return { claimed, failure: result.summary };
  }
  await options.queue.complete(claimed, result);
  return { claimed, result };
}

/**
 * Drains the agent pool through {@link claimAndRunOneAgentJob} until the
 * queue has nothing claimable, `maxJobs` jobs ran, or the caller signal
 * aborts. This loop is what `cutroom agents` runs (with slots from
 * `factory.yaml` added by the CLI in P12.02 onward).
 *
 * @param options - Owner, queue, adapter, signal and job cap.
 * @returns How many jobs were claimed, completed and failed.
 */
export async function runAgentJobs(options: RunAgentJobsOptions): Promise<AgentRunSummary> {
  const summary: AgentRunSummary = { claimed: 0, completed: 0, failed: 0 };
  while (options.maxJobs === undefined || summary.claimed < options.maxJobs) {
    const outcome = await claimAndRunOneAgentJob(options);
    if (outcome === null) {
      break;
    }
    summary.claimed += 1;
    if (outcome.result !== undefined) {
      summary.completed += 1;
    } else {
      summary.failed += 1;
    }
  }
  return summary;
}
