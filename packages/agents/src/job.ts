import { CutwrightError, finding } from '@cutwright/core';
import type { StationName } from '@cutwright/schema';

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
 * and the server). The runner drives renewal: while a job runs it calls
 * {@link AgentJobQueue.renew} every {@link AGENT_LEASE_RENEW_MS}, and a
 * lost lease (a cancelled job, or one handed to another worker) aborts
 * the run at once instead of letting it run on to `maxSeconds`.
 * `cutwright agents` (P12) is a thin loop over {@link runAgentJobs}; tests drive the same loop over an in-memory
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
  /**
   * Extends the lease of a job that is still running (section 13: the
   * lease lasts 60 s and the worker renews every 20 s), so a long job
   * is not handed to a second worker while the first still runs it.
   * Optional so a queue without leases (an in-memory test queue) needs
   * no stub; the database-backed queue must implement it.
   *
   * @param claimed - The leased job that is still running.
   * @returns `true` when the lease was extended; `false` when it is gone
   *   (the job was cancelled, or its lease expired and another worker may
   *   hold it), and the runner then aborts the run and never reports it.
   */
  renew?(claimed: ClaimedAgentJob): Promise<boolean>;
}

/**
 * How often the runner renews the lease of a running job, in
 * milliseconds: section 13's 20 s, a third of the 60 s lease, so two
 * renewals in a row can fail before the lease expires.
 */
export const AGENT_LEASE_RENEW_MS = 20_000;

/**
 * Renewal errors in a row after which the runner treats the lease as
 * lost: three missed 20 s renewals span the whole 60 s lease, so the
 * queue may already have handed the job to another worker.
 */
const AGENT_LEASE_MAX_RENEW_ERRORS = 3;

/**
 * Everything needed to build one {@link AgentJob}: the frozen contract
 * fields, with the MCP server optional because {@link buildAgentJob}
 * derives the standard `cutwright mcp --edit <sandbox> --scope <station>`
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
  /** MCP server command; defaults to `cutwright mcp` scoped to the station. */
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
 * command (`cutwright mcp --edit <sandboxDir> --scope <station>`, the
 * scope flag omitted when the job has no station). A caller-supplied
 * MCP command is kept unchanged.
 *
 * @param input - Job parts the caller settled (queue row and sandbox).
 * @returns The job an adapter's `run` receives.
 * @throws {CutwrightError} `CR-E1104` when a required field is empty or the
 *   time limit is not a positive number of seconds.
 */
export function buildAgentJob(input: AgentJobInput): AgentJob {
  const invalid = (message: string): CutwrightError => {
    const jobFinding = finding('CR-E1104', {
      message,
      hint: 'Fix the agent job input named in the finding.',
    });
    return new CutwrightError(jobFinding);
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
    command: 'cutwright',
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
  /**
   * Lease renewal interval in milliseconds; {@link AGENT_LEASE_RENEW_MS}
   * by default. Tests pass a few milliseconds.
   */
  leaseRenewMs?: number;
  /**
   * How long to wait for an adapter to settle after its timeout
   * abort, in milliseconds; {@link AGENT_TIMEOUT_GRACE_MS} capped by
   * the job limit (at least 250 ms) by default. Tests pass a short
   * grace so a stuck adapter fails fast.
   */
  timeoutGraceMs?: number;
}

/**
 * Counts from one runner pass, so `cutwright agents` and tests can report
 * exactly what the loop did.
 */
export interface AgentRunSummary {
  /** Jobs claimed (and therefore finished one way or the other). */
  claimed: number;
  /** Jobs completed with a valid `changed` or `no-change` result. */
  completed: number;
  /** Jobs failed back to the queue (thrown, invalid, or `failed`). */
  failed: number;
  /** Jobs aborted because their lease was lost; never reported to the queue. */
  leaseLost: number;
}

/**
 * What one claim-and-run produced: the claimed job, plus its result on
 * completion or the one-sentence failure reason on failure. Exactly one
 * of `result` and `failure` is set; `leaseLost` marks a failure that
 * was never reported to the queue because the lease was gone.
 */
export interface AgentJobRunOutcome {
  /** The leased job that ran. */
  claimed: ClaimedAgentJob;
  /** The validated result, when the job completed. */
  result?: AgentResult;
  /** Why the job failed, when it did not complete. */
  failure?: string;
  /** Set when the run was aborted because its lease was lost. */
  leaseLost?: true;
}

/**
 * Describes a thrown adapter error in one sentence for the queue: a
 * {@link CutwrightError} contributes its finding code and message, any
 * other error its message, so the stored reason is actionable either way.
 *
 * @param error - Error the adapter threw.
 * @returns One-sentence failure reason.
 */
function failureReasonOf(error: unknown): string {
  if (error instanceof CutwrightError) {
    return `${error.finding.code}: ${error.finding.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'The agent adapter failed without a message.';
}

/**
 * How long the runner waits for an adapter to settle after a timeout
 * abort, in milliseconds, before it gives up waiting. The adapter
 * contract is to stop its process tree on abort; the grace only
 * bounds a misbehaving adapter, it never replaces the wait.
 */
export const AGENT_TIMEOUT_GRACE_MS = 5_000;

/**
 * Runs one claimed job under its own hard time limit and lease guard.
 * When `job.maxSeconds` passes, the adapter signal aborts and the runner
 * waits for the adapter to settle (bounded by `timeoutGraceMs`) before
 * reporting the timeout so no surviving writer races the output check.
 * A lost lease aborts the adapter signal and rejects at once. A caller
 * abort is forwarded to the adapter signal. Timers and listeners are
 * always cleared, so a finished job leaks none.
 *
 * @param adapter - Adapter to run.
 * @param job - The claimed job to run.
 * @param callerSignal - Caller cancellation, when given.
 * @param leaseLostSignal - Aborts when the job's lease is lost.
 * @param timeoutGraceMs - Settle grace after a timeout abort.
 * @returns The adapter result, unvalidated.
 * @throws {Error} When the job runs past `job.maxSeconds` or loses its
 *   lease, or whatever the adapter throws.
 */
async function runAdapterWithTimeout(
  adapter: AgentAdapter,
  job: AgentJob,
  callerSignal: AbortSignal | undefined,
  leaseLostSignal: AbortSignal,
  timeoutGraceMs: number,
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
  // `Promise.resolve().then` turns a synchronous adapter throw into a
  // rejection, so it reaches the queue as a failure like any other.
  // The settled wrapper folds that rejection into a plain value, so a
  // late adapter rejection after the grace bound elapses can never
  // surface as an unhandled rejection and crash the runner process.
  type AdapterOutcome =
    { kind: 'value'; value: AgentResult } | { kind: 'error'; error: unknown } | { kind: 'timeout' };
  const adapterSettled: Promise<AdapterOutcome> = Promise.resolve()
    .then(() => adapter.run(job, controller.signal))
    .then(
      (value): AdapterOutcome => ({ kind: 'value', value }),
      (error: unknown): AdapterOutcome => ({ kind: 'error', error }),
    );
  const timeoutError = (): Error =>
    new Error(`The agent job ran past its ${String(job.maxSeconds)} second limit.`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutOutcome = new Promise<AdapterOutcome>((resolveTimeout) => {
    timer = setTimeout(() => {
      controller.abort();
      resolveTimeout({ kind: 'timeout' });
    }, job.maxSeconds * 1000);
  });
  let rejectOnLeaseLost: (() => void) | undefined;
  const leaseLost = new Promise<never>((_resolve, reject) => {
    rejectOnLeaseLost = () => {
      controller.abort();
      reject(new Error('The agent job lost its lease.'));
    };
    leaseLostSignal.addEventListener('abort', rejectOnLeaseLost, { once: true });
  });
  try {
    const firstOutcome = await Promise.race([adapterSettled, timeoutOutcome, leaseLost]);
    clearTimeout(timer);
    if (firstOutcome.kind === 'value') {
      return firstOutcome.value;
    }
    if (firstOutcome.kind === 'error') {
      // A plain adapter failure (or a caller abort the adapter
      // answered by settling): the adapter already settled, so there
      // is nothing left to wait for.
      throw firstOutcome.error;
    }
    // The timeout fired while the adapter may still be running: wait
    // for it to actually settle, bounded by the grace, so no writer
    // outlives this call into the output check. The reported failure
    // stays the timeout either way.
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceElapsed = new Promise<'grace-elapsed'>((resolveGrace) => {
      graceTimer = setTimeout(() => {
        resolveGrace('grace-elapsed');
      }, timeoutGraceMs);
    });
    try {
      await Promise.race([adapterSettled, graceElapsed]);
    } finally {
      clearTimeout(graceTimer);
    }
    throw timeoutError();
  } finally {
    clearTimeout(timer);
    if (rejectOnLeaseLost !== undefined) {
      leaseLostSignal.removeEventListener('abort', rejectOnLeaseLost);
    }
    if (callerSignal !== undefined) {
      callerSignal.removeEventListener('abort', abortFromCaller);
    }
  }
}

/**
 * Renews the lease of one running job on a fixed interval until the
 * returned stop function is called. One failed renewal is not fatal:
 * the next tick retries, and the 60 s lease outlives two missed
 * renewals. A renewal answering `false` (job cancelled, lease taken),
 * or {@link AGENT_LEASE_MAX_RENEW_ERRORS} errors in a row, aborts
 * `leaseLost`, which stops the run. When the queue has no `renew`,
 * nothing is scheduled.
 *
 * @param queue - The agent pool holding the lease.
 * @param claimed - The leased job that is running.
 * @param intervalMs - Milliseconds between renewals.
 * @param leaseLost - Aborted once the lease is known to be lost.
 * @returns A function that stops renewing.
 */
function startLeaseRenewal(
  queue: AgentJobQueue,
  claimed: ClaimedAgentJob,
  intervalMs: number,
  leaseLost: AbortController,
): () => void {
  const renew = queue.renew?.bind(queue);
  if (renew === undefined) {
    return () => undefined;
  }
  let stopped = false;
  let renewing = false;
  let errorsInRow = 0;
  const interval = setInterval(() => {
    // One renewal at a time: a slow store must not stack overlapping
    // calls whose late answers would miscount errors in a row.
    if (renewing) {
      return;
    }
    renewing = true;
    // A rejected renewal is caught on purpose: an unhandled rejection
    // would crash the whole runner process.
    void renew(claimed)
      .then(
        (held) => {
          errorsInRow = 0;
          return held;
        },
        () => {
          errorsInRow += 1;
          return errorsInRow < AGENT_LEASE_MAX_RENEW_ERRORS;
        },
      )
      .then((stillHeld) => {
        renewing = false;
        // An answer landing after the run settled changes nothing.
        if (!stillHeld && !stopped) {
          clearInterval(interval);
          leaseLost.abort();
        }
      });
  }, intervalMs);
  return () => {
    stopped = true;
    clearInterval(interval);
  };
}

/**
 * Claims one agent-pool job, runs it, validates its result, and reports
 * the outcome back to the queue. A thrown adapter error, an invalid
 * result, or an agent-reported `failed` outcome fails the job (the queue
 * retries per section 13); a valid `changed` or `no-change` result
 * completes it. A run whose lease was lost is aborted and reported to
 * neither `complete` nor `fail`: the job is no longer this runner's, and
 * the queue already cancelled it or handed it on. One bad job never
 * stops the loop that calls this.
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
  const leaseLost = new AbortController();
  const stopRenewing = startLeaseRenewal(
    options.queue,
    claimed,
    options.leaseRenewMs ?? AGENT_LEASE_RENEW_MS,
    leaseLost,
  );
  const leaseLostOutcome = (): AgentJobRunOutcome => ({
    claimed,
    failure: 'The agent job lost its lease, so its outcome was not reported.',
    leaseLost: true,
  });
  try {
    // Renewal stops as soon as the run settles, before the outcome is
    // reported, so no renewal races the queue's complete or fail.
    result = await runAdapterWithTimeout(
      options.adapter,
      claimed.job,
      options.signal,
      leaseLost.signal,
      options.timeoutGraceMs ??
        Math.min(AGENT_TIMEOUT_GRACE_MS, Math.max(250, claimed.job.maxSeconds * 1000)),
    ).finally(stopRenewing);
  } catch (error) {
    if (leaseLost.signal.aborted) {
      return leaseLostOutcome();
    }
    const failure = failureReasonOf(error);
    await options.queue.fail(claimed, failure);
    return { claimed, failure };
  }
  // The adapter can settle in the same tick the lease is found lost;
  // the job is still not this runner's to report.
  if (leaseLost.signal.aborted) {
    return leaseLostOutcome();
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
 * aborts. This loop is what `cutwright agents` runs (with slots from
 * `factory.yaml` added by the CLI in P12.02 onward).
 *
 * @param options - Owner, queue, adapter, signal and job cap.
 * @returns How many jobs were claimed, completed and failed.
 */
export async function runAgentJobs(options: RunAgentJobsOptions): Promise<AgentRunSummary> {
  const summary: AgentRunSummary = { claimed: 0, completed: 0, failed: 0, leaseLost: 0 };
  while (options.maxJobs === undefined || summary.claimed < options.maxJobs) {
    const outcome = await claimAndRunOneAgentJob(options);
    if (outcome === null) {
      break;
    }
    summary.claimed += 1;
    if (outcome.result !== undefined) {
      summary.completed += 1;
    } else if (outcome.leaseLost === true) {
      summary.leaseLost += 1;
    } else {
      summary.failed += 1;
    }
  }
  return summary;
}
