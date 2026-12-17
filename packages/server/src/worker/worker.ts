import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { CutwrightError, EXECUTOR_INTERRUPTED_CODE, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { JOB_LEASE_RENEW_SECONDS, JOB_LEASE_SECONDS } from '@cutwright/db';
import type { DatabaseConnection, FailJobResult, JobPool, JobRow } from '@cutwright/db';

import {
  ALIGN_AFTER_PICKS,
  INTAKE_JOB_KINDS,
  INTAKE_JOB_POOLS,
  type IntakeJob,
  type IntakeService,
} from '../intake/index.js';

import { createDatabaseJobReleaser, createDatabaseRunMirror, fallbackPlanHash } from './mirror.js';
import type { JobReleaser, RunMirrorPort, WorkerNodeOutcome } from './mirror.js';
import { ProgressThrottle } from './progress.js';
import type { WorkerJobStreamEvent, WorkerProgressEvent, WorkerProgressInput } from './progress.js';

/**
 * The pool worker (P9.05, `plan/architecture.md` sections 12 and 13):
 * claims jobs from one pool through the scheduler, runs each through
 * an injected executor (the CLI wires the existing plan executor),
 * renews the lease while it runs, mirrors the attempt into `runs`
 * and `run_nodes`, and settles the job exactly once: done, failed or
 * retry through the scheduler's failure rules, released untouched
 * on shutdown, or abandoned to its new owner when the lease is lost.
 * A job failure, a memory-cap refusal and a mirror failure all
 * become findings on the job outcome; none of them kills the worker,
 * which keeps claiming unless its stop signal fires.
 */

/** Finding code for an invalid worker setting or job payload (CR-E9603). */
export const WORKER_INVALID_CODE = 'CR-E9603' as const;

/** Finding code for a failed run-state mirror (CR-E9604). */
export const WORKER_MIRROR_CODE = 'CR-E9604' as const;

/** Finding code for an executor failure with no code of its own. */
const WORKER_JOB_FAILED_CODE = 'CR-E4304' as const;

/**
 * Boundary schema for a run job's payload (section 11 jsonb is a trust
 * boundary, so it parses here like file data does): the edit folder
 * the executor runs, plus the optional station, plan bound, memory
 * cap and edit version a producer may name. Unknown producer keys
 * stay tolerated (`looseObject`) so older producers keep working.
 */
export const WorkerJobPayloadSchema = z.looseObject({
  editDir: z.string().min(1),
  station: z.string().min(1).optional(),
  until: z.string().min(1).optional(),
  memoryBudgetMb: z.number().positive().optional(),
  editVersionId: z.uuid().optional(),
});

/**
 * A parsed run job payload.
 */
export type WorkerJobPayload = z.infer<typeof WorkerJobPayloadSchema>;

/**
 * The scheduler surface a worker needs. `Scheduler` satisfies it
 * structurally; tests substitute an in-memory fake with the same
 * section 13 rules.
 */
export interface WorkerSchedulerPort {
  /**
   * Claims the next job in a pool for this worker.
   *
   * @param pool - The pool.
   * @param owner - The worker's stable name.
   * @returns The leased job, or null when nothing is claimable.
   */
  claimNext(pool: JobPool, owner: string): Promise<JobRow | null>;
  /**
   * Renews a lease before it expires.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @returns True when the lease was extended.
   */
  renewLease(jobId: string, owner: string): Promise<boolean>;
  /**
   * Marks a leased job done.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @returns True when completed.
   */
  completeJob(jobId: string, owner: string): Promise<boolean>;
  /**
   * Reports a failure: the job backs off and retries, or fails for
   * good on its third failure with a grouped issue event.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @param reason - Why the try failed.
   * @returns The retry, failed or not-owned outcome.
   */
  failJob(jobId: string, owner: string, reason?: string): Promise<FailJobResult>;
}

/**
 * What an executor receives for one claimed job.
 */
export interface WorkerExecutionContext {
  /** Aborts when the worker shuts down or loses the lease. */
  signal: AbortSignal;
  /** Jobs this worker runs at once (its slots). */
  slots: number;
  /** The parsed job payload. */
  payload: WorkerJobPayload;
  /** Payload memory cap in megabytes, when the job names one. */
  memoryBudgetMb?: number;
  /**
   * Reports progress for the stream, throttled to one event per job
   * every 0.5 s by the worker.
   *
   * @param input - The progress report.
   */
  reportProgress(input: WorkerProgressInput): void;
}

/**
 * What an executor returns for one job: enough to mirror the attempt
 * (`runs` plus `run_nodes`) and to settle it. Error-severity findings
 * fail the job through the scheduler's retry rules while still
 * mirroring its nodes; `waiting` marks a human-gate stop, which
 * releases the job back to the queue untouched.
 */
export interface WorkerExecutionResult {
  /** Executor run id (the edit-local run folder name). */
  runId?: string;
  /** SHA-256 hex of the executed plan. */
  planHash?: string;
  /** Node outcomes in plan order. */
  nodes: WorkerNodeOutcome[];
  /** Findings the execution raised. */
  findings?: readonly Finding[];
  /** True when the run stopped at a human gate. */
  waiting?: boolean;
}

/**
 * Runs one claimed job. The CLI supplies the implementation backed by
 * the existing plan executor; tests supply fixtures over the same
 * executor.
 */
export type WorkerJobExecutor = (
  job: JobRow,
  ctx: WorkerExecutionContext,
) => Promise<WorkerExecutionResult>;

/**
 * How one job settled under a worker.
 */
export type WorkerJobOutcomeKind = 'done' | 'failed' | 'retry' | 'released' | 'lease-lost';

/**
 * The recorded outcome of one job attempt, returned by
 * {@link Worker.run} in completion order.
 */
export interface WorkerJobOutcome {
  /** Job id. */
  jobId: string;
  /** How the attempt settled. */
  outcome: WorkerJobOutcomeKind;
  /** Findings raised on the way, including failures and mirror errors. */
  findings: Finding[];
  /** Executor run id, when the executor named one. */
  runId?: string;
}

/**
 * Summary of one {@link Worker.run} loop: every settled attempt.
 */
export interface WorkerSummary {
  /** Settled attempts in completion order. */
  outcomes: WorkerJobOutcome[];
}

/**
 * Worker construction. Exactly one of `mirror` and `database` is
 * needed for run-state mirroring (the database implies both the
 * mirror and the releaser); with neither, mirroring is skipped and a
 * shutdown release reports lease-lost instead of requeuing.
 */
export interface WorkerOptions {
  /** Pool this worker claims from. */
  pool: JobPool;
  /** Stable lease owner name; defaults to a generated worker name. */
  owner?: string;
  /** Jobs run at once; defaults to 1. Must be a positive whole number. */
  slots?: number;
  /** Claim, lease and outcome authority (the scheduler). */
  scheduler: WorkerSchedulerPort;
  /** Runs one claimed job through the existing executor. */
  executor: WorkerJobExecutor;
  /** Mirror port; defaults to the database mirror when `database` is set. */
  mirror?: RunMirrorPort;
  /** Database for the default mirror and releaser. */
  database?: DatabaseConnection;
  /** Clean-release function; defaults to the database releaser. */
  releaseJob?: JobReleaser;
  /** Progress sink for the frozen section 12 events. */
  onProgress?: (event: WorkerProgressEvent) => void;
  /** Job-state sink for settle events. */
  onJobEvent?: (event: WorkerJobStreamEvent) => void;
  /** Stop signal (SIGTERM in the CLI); aborts running jobs into a release. */
  signal?: AbortSignal;
  /** Idle poll interval in milliseconds; defaults to 1000. */
  pollIntervalMs?: number;
  /** Lease renewal interval in milliseconds; defaults to 20 s (section 13). */
  renewIntervalMs?: number;
  /**
   * Lease length in milliseconds, as granted by a claim (section 13:
   * 60 s). A renewal that throws is transient until this deadline
   * passes since the last successful renewal; defaults to 60 s.
   */
  leaseMs?: number;
  /** Progress throttle interval in milliseconds; defaults to 500. */
  progressIntervalMs?: number;
  /** Clock for mirror times and progress derivation. */
  now?: () => Date;
  /** Run id factory; defaults to random UUIDs. */
  idFactory?: () => string;
  /**
   * Intake service to notify when an intake job (ingest, proxy or
   * transcribe) fails for good through the scheduler (audit M1): the
   * worker converts the job row to the intake job shape and forwards
   * the terminal finding, so the uploader is notified from the same
   * settle path that fails the job. Unset workers report nothing.
   */
  intake?: IntakeService;
}

/** One node as progress reports have described it so far. */
interface TrackedNode {
  /** Node id. */
  nodeId: string;
  /** Whether a start (or any report) was seen. */
  started: boolean;
  /** Whether an end report was seen. */
  ended: boolean;
}

/**
 * Builds the CR-E9603 error for an invalid worker setting or payload.
 *
 * @param message - What is wrong, naming the offending field.
 * @returns The error to throw or report as a finding.
 */
function workerInvalidFinding(message: string, data: Record<string, unknown>): Finding {
  return finding(WORKER_INVALID_CODE, {
    message: `Worker job or configuration is invalid: ${message}`,
    hint: 'Fix the named job payload field or worker setting, then requeue the job.',
    data,
  });
}

/**
 * Sleeps until the interval passes or the signal fires.
 *
 * @param milliseconds - Delay in milliseconds.
 * @param signal - Stop signal that cuts the sleep short.
 * @returns Resolves when the delay ends or the signal fires.
 */
function sleepUnlessAborted(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true || milliseconds <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Maps a scheduler failure result onto the worker outcome vocabulary.
 *
 * @param result - The scheduler's fail outcome.
 * @returns The worker outcome kind.
 */
function outcomeFromFailure(result: FailJobResult): WorkerJobOutcomeKind {
  if (result.outcome === 'failed') {
    return 'failed';
  }
  if (result.outcome === 'retry') {
    return 'retry';
  }
  return 'lease-lost';
}

/**
 * Maps a worker outcome onto the frozen job-state stream state.
 *
 * @param outcome - How the job settled.
 * @returns The stream state, or null when no event should be sent
 *   (a lease-lost job belongs to its new owner, who sends the event).
 */
function streamStateFor(outcome: WorkerJobOutcomeKind): WorkerJobStreamEvent['state'] | null {
  if (outcome === 'done') {
    return 'done';
  }
  if (outcome === 'failed') {
    return 'failed';
  }
  if (outcome === 'retry' || outcome === 'released') {
    return 'queued';
  }
  return null;
}

/**
 * Converts one claimed job row to the intake job shape
 * {@link IntakeService.jobFailed} consumes, or undefined when the row
 * is not an intake job: run jobs (kind `run`, an `editDir` payload)
 * and intake rows missing their upload facts have nothing to notify
 * (audit M1). The uploader, upload id and media hash ride the payload
 * intake queued them with; the pool is the intake pool for the kind.
 *
 * @param job - The claimed job row that terminally failed.
 * @returns The intake job, or undefined for a non-intake row.
 */
function intakeJobFromRow(job: JobRow): IntakeJob | undefined {
  if (job.edit_id === null || !(INTAKE_JOB_KINDS as readonly string[]).includes(job.kind)) {
    return undefined;
  }
  const kind = job.kind as IntakeJob['kind'];
  const payload: Record<string, unknown> = job.payload;
  const { uploadId, uploaderId, mediaSha256 } = payload;
  if (
    typeof uploadId !== 'string' ||
    uploadId === '' ||
    typeof uploaderId !== 'string' ||
    uploaderId === '' ||
    typeof mediaSha256 !== 'string' ||
    mediaSha256 === ''
  ) {
    return undefined;
  }
  return {
    id: job.id,
    editId: job.edit_id,
    projectId: job.project_id ?? '',
    pool: INTAKE_JOB_POOLS[kind],
    kind,
    priorityRank: job.priority,
    deadline: job.deadline instanceof Date ? job.deadline : null,
    state: 'failed',
    payload: {
      uploadId,
      uploaderId,
      mediaSha256,
      ...(payload.align === ALIGN_AFTER_PICKS ? { align: ALIGN_AFTER_PICKS } : {}),
    },
  };
}

/**
 * A pool worker: one process claiming jobs from one pool and running
 * them through the injected executor under lease renewals, progress
 * throttling and run-state mirroring. {@link Worker.run} loops until
 * its stop signal fires; on shutdown, running jobs abort through the
 * executor (which persists finished nodes for the resume) and their
 * leases release cleanly back to the queue. Failures never stop the
 * loop: a failed job is reported, settled through the scheduler and
 * the worker claims the next one.
 */
export class Worker {
  readonly #pool: JobPool;
  readonly #owner: string;
  readonly #slots: number;
  readonly #scheduler: WorkerSchedulerPort;
  readonly #executor: WorkerJobExecutor;
  readonly #mirror: RunMirrorPort | undefined;
  readonly #releaseJob: JobReleaser | undefined;
  readonly #onProgress: ((event: WorkerProgressEvent) => void) | undefined;
  readonly #onJobEvent: ((event: WorkerJobStreamEvent) => void) | undefined;
  readonly #signal: AbortSignal | undefined;
  readonly #pollIntervalMs: number;
  readonly #renewIntervalMs: number;
  readonly #leaseMs: number;
  readonly #progressIntervalMs: number;
  readonly #now: () => Date;
  readonly #idFactory: () => string;
  readonly #intake: IntakeService | undefined;

  /**
   * @param options - Pool, scheduler, executor and sinks.
   * @throws {CutwrightError} CR-E9603 when slots is not a positive whole number.
   */
  constructor(options: WorkerOptions) {
    const slots = options.slots ?? 1;
    if (!Number.isInteger(slots) || slots < 1) {
      throw new CutwrightError(
        workerInvalidFinding(`slots must be a positive whole number, got ${String(slots)}.`, {
          slots,
        }),
      );
    }
    this.#pool = options.pool;
    this.#owner = options.owner ?? `worker-${options.pool}-${randomUUID().slice(0, 8)}`;
    this.#slots = slots;
    this.#scheduler = options.scheduler;
    this.#executor = options.executor;
    this.#mirror =
      options.mirror ??
      (options.database === undefined ? undefined : createDatabaseRunMirror(options.database));
    this.#releaseJob =
      options.releaseJob ??
      (options.database === undefined ? undefined : createDatabaseJobReleaser(options.database));
    this.#onProgress = options.onProgress;
    this.#onJobEvent = options.onJobEvent;
    this.#signal = options.signal;
    this.#pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.#renewIntervalMs = options.renewIntervalMs ?? JOB_LEASE_RENEW_SECONDS * 1000;
    const leaseMs = options.leaseMs ?? JOB_LEASE_SECONDS * 1000;
    if (!Number.isFinite(leaseMs) || leaseMs < 1) {
      throw new CutwrightError(
        workerInvalidFinding(`leaseMs must be a positive number, got ${String(leaseMs)}.`, {
          leaseMs,
        }),
      );
    }
    this.#leaseMs = leaseMs;
    this.#progressIntervalMs = options.progressIntervalMs ?? 500;
    this.#now = options.now ?? ((): Date => new Date());
    this.#idFactory = options.idFactory ?? ((): string => randomUUID());
    this.#intake = options.intake;
  }

  /**
   * The lease owner name this worker claims under.
   *
   * @returns The owner name.
   */
  get owner(): string {
    return this.#owner;
  }

  /**
   * Claims and runs jobs until the stop signal fires, then releases
   * every running job and returns the settled outcomes. Claim errors
   * (a database hiccup) pause one poll interval and retry: a worker
   * daemon must not die on a transient failure, only on shutdown.
   *
   * @returns Every settled attempt, in completion order.
   */
  async run(): Promise<WorkerSummary> {
    const outcomes: WorkerJobOutcome[] = [];
    const active = new Set<Promise<void>>();
    const record = (outcome: WorkerJobOutcome): void => {
      outcomes.push(outcome);
    };
    while (!this.#stopAborted()) {
      while (active.size < this.#slots && !this.#stopAborted()) {
        let job: JobRow | null;
        try {
          job = await this.#scheduler.claimNext(this.#pool, this.#owner);
        } catch {
          await sleepUnlessAborted(this.#pollIntervalMs, this.#signal);
          continue;
        }
        if (job === null) {
          break;
        }
        const task: Promise<void> = this.#processJob(job, record).catch(() => undefined);
        const tracked: Promise<void> = task.then(
          () => {
            active.delete(tracked);
          },
          () => {
            active.delete(tracked);
          },
        );
        active.add(tracked);
      }
      if (active.size === 0) {
        await sleepUnlessAborted(this.#pollIntervalMs, this.#signal);
        continue;
      }
      // Race the running jobs against one poll interval (audit #5b
      // M1): when a claim just returned null, a free slot must keep
      // polling for newly queued work instead of starving until the
      // longest running job finishes.
      await Promise.race([...active, sleepUnlessAborted(this.#pollIntervalMs, this.#signal)]);
    }
    // Shutdown: per-job controllers abort with the stop signal (wired
    // in #processJob), so settling here waits for clean releases.
    await Promise.all([...active]);
    return { outcomes };
  }

  /**
   * Whether the stop signal has fired.
   *
   * @returns True when the worker is shutting down.
   */
  #stopAborted(): boolean {
    return this.#signal?.aborted === true;
  }

  /**
   * Runs one claimed job to a settled outcome. Every path records
   * exactly one outcome; nothing here throws back into {@link Worker.run}.
   *
   * @param job - The leased job.
   * @param record - Outcome recorder.
   */
  async #processJob(job: JobRow, record: (outcome: WorkerJobOutcome) => void): Promise<void> {
    const parsedPayload = WorkerJobPayloadSchema.safeParse(job.payload);
    const problems: string[] = [];
    if (!parsedPayload.success) {
      for (const issue of parsedPayload.error.issues) {
        const pathText = issue.path.join('.');
        problems.push(`${pathText === '' ? 'payload' : pathText} (${issue.code})`);
      }
    }
    if (job.edit_id === null) {
      problems.push('edit_id is missing');
    }
    if (!parsedPayload.success || job.edit_id === null) {
      const payloadFinding = workerInvalidFinding(
        `job "${job.id}" payload is invalid: ${problems.join('; ')}.`,
        { job: job.id, pool: job.pool, kind: job.kind },
      );
      const outcomeKind = await this.#failJob(job, payloadFinding);
      this.#emitJobEvent(job.id, outcomeKind);
      record({ jobId: job.id, outcome: outcomeKind, findings: [payloadFinding] });
      return;
    }
    const payload = parsedPayload.data;
    const editId = job.edit_id;
    const findings: Finding[] = [];
    const runId = this.#idFactory();
    const startedAt = this.#now();
    const controller = new AbortController();
    const onStopAbort = (): void => {
      controller.abort(this.#signal?.reason);
    };
    if (this.#stopAborted()) {
      controller.abort(this.#signal?.reason);
    } else {
      this.#signal?.addEventListener('abort', onStopAbort, { once: true });
    }

    // Held in an object so the renewal timer's assignment is visible
    // to the settle path after the executor awaits (a plain boolean
    // assignment inside a closure reads as always-false there).
    const leaseLostRef = { lost: false };
    const trackedNodes = new Map<string, TrackedNode>();
    let lastStartedNodeId: string | undefined;
    const trackProgress = (input: WorkerProgressInput): void => {
      const nodeId = input.node ?? input.stage;
      const existing = trackedNodes.get(nodeId) ?? {
        nodeId,
        started: false,
        ended: false,
      };
      existing.started = true;
      if (input.phase === 'node-start' || input.phase === 'start') {
        lastStartedNodeId = nodeId;
      }
      if (input.phase === 'node-end' || input.phase === 'end') {
        existing.ended = true;
      }
      trackedNodes.set(nodeId, existing);
      lastStartedNodeId ??= nodeId;
    };
    const throttle = new ProgressThrottle({
      jobId: job.id,
      editId,
      ...(payload.station === undefined ? {} : { station: payload.station }),
      intervalMs: this.#progressIntervalMs,
      now: this.#now,
      startedAtMs: startedAt.getTime(),
      emit: (event) => {
        this.#onProgress?.(event);
      },
    });

    // Lease deadline tracking (audit #5b M2): the claim granted the
    // lease at job start, so `lastRenewedAtMs` starts there and moves
    // only on a successful renewal. A thrown renewal (one transient
    // database error) retries on the next tick; the job aborts only
    // when a renewal reports the lease gone, or when errors persist
    // past the last successful renewal plus the lease length.
    const leaseState = { lastRenewedAtMs: startedAt.getTime() };
    const markLeaseLost = (): void => {
      leaseLostRef.lost = true;
      controller.abort();
    };
    const renewTimer = setInterval(() => {
      void (async (): Promise<void> => {
        let renewed: boolean;
        try {
          renewed = await this.#scheduler.renewLease(job.id, this.#owner);
        } catch {
          if (this.#now().getTime() >= leaseState.lastRenewedAtMs + this.#leaseMs) {
            markLeaseLost();
          }
          return;
        }
        if (!renewed) {
          markLeaseLost();
          return;
        }
        leaseState.lastRenewedAtMs = this.#now().getTime();
      })();
    }, this.#renewIntervalMs);

    const mirrorTrackedNodes = (unfinishedStatus: 'pending' | 'failed'): WorkerNodeOutcome[] =>
      [...trackedNodes.values()].map((tracked) => ({
        nodeId: tracked.nodeId,
        kind: tracked.nodeId,
        status: tracked.ended
          ? ('done' as const)
          : unfinishedStatus === 'failed' && tracked.nodeId === lastStartedNodeId
            ? ('failed' as const)
            : ('pending' as const),
      }));

    try {
      const result = await this.#executor(job, {
        signal: controller.signal,
        slots: this.#slots,
        payload,
        ...(payload.memoryBudgetMb === undefined ? {} : { memoryBudgetMb: payload.memoryBudgetMb }),
        reportProgress: (input) => {
          trackProgress(input);
          throttle.report(input);
        },
      });
      throttle.flush();
      const resultFindings = [...(result.findings ?? [])];
      findings.push(...resultFindings);
      const planHash =
        result.planHash !== undefined && /^[0-9a-f]{64}$/.test(result.planHash)
          ? result.planHash
          : fallbackPlanHash({ kind: job.kind, editId, payload });
      await this.#mirrorRun(
        {
          runId,
          editId,
          jobId: job.id,
          editVersionId: payload.editVersionId ?? null,
          planHash,
          startedAt,
          endedAt: this.#now(),
          nodes: result.nodes.length > 0 ? result.nodes : mirrorTrackedNodes('pending'),
        },
        findings,
      );
      const runIdField = result.runId === undefined ? {} : { runId: result.runId };

      if (result.waiting === true) {
        const outcomeKind = await this.#releaseOrLeaseLost(job.id);
        this.#emitJobEvent(job.id, outcomeKind);
        record({ jobId: job.id, outcome: outcomeKind, findings, ...runIdField });
        return;
      }
      // The CLI executor reports an interrupt as a returned CR-E4306
      // finding (runCommand catches it) instead of throwing, so the
      // clean shutdown release must be decided from findings too;
      // otherwise a SIGTERM would count an attempt and back off.
      const interrupted = resultFindings.some((item) => item.code === EXECUTOR_INTERRUPTED_CODE);
      if (interrupted) {
        if (leaseLostRef.lost) {
          record({ jobId: job.id, outcome: 'lease-lost', findings, ...runIdField });
          return;
        }
        if (this.#stopAborted()) {
          const outcomeKind = await this.#releaseOrLeaseLost(job.id);
          this.#emitJobEvent(job.id, outcomeKind);
          record({ jobId: job.id, outcome: outcomeKind, findings, ...runIdField });
          return;
        }
      }
      const errorFinding = resultFindings.find((item) => item.severity === 'error');
      if (errorFinding !== undefined) {
        const outcomeKind = await this.#failJob(job, errorFinding);
        this.#emitJobEvent(job.id, outcomeKind);
        record({ jobId: job.id, outcome: outcomeKind, findings, ...runIdField });
        return;
      }
      const completed = await this.#scheduler.completeJob(job.id, this.#owner).catch(() => false);
      if (!completed) {
        record({ jobId: job.id, outcome: 'lease-lost', findings, ...runIdField });
        return;
      }
      this.#emitJobEvent(job.id, 'done');
      record({ jobId: job.id, outcome: 'done', findings, ...runIdField });
    } catch (error) {
      throttle.flush();
      const jobFinding =
        error instanceof CutwrightError
          ? error.finding
          : finding(WORKER_JOB_FAILED_CODE, {
              message: `Job "${job.id}" failed: ${error instanceof Error ? error.message : String(error)}`,
              hint: 'Open the job in the Queue page for its failure reason, fix the cause, then requeue it if it is still needed.',
              data: { job: job.id, kind: job.kind },
            });
      findings.push(jobFinding);
      const interrupted =
        jobFinding.code === EXECUTOR_INTERRUPTED_CODE || controller.signal.aborted;
      const shuttingDown = this.#stopAborted();
      await this.#mirrorRun(
        {
          runId,
          editId,
          jobId: job.id,
          editVersionId: payload.editVersionId ?? null,
          planHash: fallbackPlanHash({ kind: job.kind, editId, payload }),
          startedAt,
          endedAt: this.#now(),
          nodes: mirrorTrackedNodes(interrupted ? 'pending' : 'failed'),
        },
        findings,
      );
      if (leaseLostRef.lost) {
        record({ jobId: job.id, outcome: 'lease-lost', findings });
        return;
      }
      if (shuttingDown && interrupted) {
        const outcomeKind = await this.#releaseOrLeaseLost(job.id);
        this.#emitJobEvent(job.id, outcomeKind);
        record({ jobId: job.id, outcome: outcomeKind, findings });
        return;
      }
      const outcomeKind = await this.#failJob(job, jobFinding);
      this.#emitJobEvent(job.id, outcomeKind);
      record({ jobId: job.id, outcome: outcomeKind, findings });
    } finally {
      clearInterval(renewTimer);
      this.#signal?.removeEventListener('abort', onStopAbort);
    }
  }

  /**
   * Releases a lease, classifying a refused release as lease-lost: a
   * release can only be refused when another owner now holds the job.
   *
   * @param jobId - The leased job.
   * @returns The settled outcome kind.
   */
  async #releaseOrLeaseLost(jobId: string): Promise<WorkerJobOutcomeKind> {
    if (this.#releaseJob === undefined) {
      return 'lease-lost';
    }
    const released = await this.#releaseJob(jobId, this.#owner).catch(() => false);
    return released ? 'released' : 'lease-lost';
  }

  /**
   * Fails a job through the scheduler, mapping a throwing scheduler
   * (database down) onto lease-lost so the new owner's claim, not
   * this worker's, decides the job next. A terminal `failed` outcome
   * also reports to intake (audit M1), so a failed intake job stops
   * its siblings and notifies its uploader from this settle path; a
   * `retry` outcome changes nothing in intake, exactly as the
   * scheduler intends for a job that will run again.
   *
   * @param job - The leased job row.
   * @param failureFinding - The finding that failed the job.
   * @returns The settled outcome kind.
   */
  async #failJob(job: JobRow, failureFinding: Finding): Promise<WorkerJobOutcomeKind> {
    const reason = `${failureFinding.code}: ${failureFinding.message}`;
    const result: FailJobResult = await this.#scheduler
      .failJob(job.id, this.#owner, reason)
      .catch(() => ({ outcome: 'not-owned', jobId: job.id }));
    if (result.outcome === 'failed') {
      await this.#reportIntakeFailure(job, failureFinding);
    }
    return outcomeFromFailure(result);
  }

  /**
   * Forwards one terminally failed job to intake, when this worker
   * carries an intake service and the row is an intake job. A
   * notification failure (for example an unregistered finding code)
   * is swallowed: the job already settled through the scheduler, and
   * failing the worker loop over a secondary report would lose the
   * settled outcome the caller still has to record (audit M1).
   *
   * @param job - The job row the scheduler just failed for good.
   * @param failureFinding - The finding that failed the job.
   */
  async #reportIntakeFailure(job: JobRow, failureFinding: Finding): Promise<void> {
    if (this.#intake === undefined) {
      return;
    }
    const intakeJob = intakeJobFromRow(job);
    if (intakeJob === undefined) {
      return;
    }
    try {
      await this.#intake.jobFailed(intakeJob, { outcome: 'failed', finding: failureFinding });
    } catch {
      // Intake reporting is secondary to the settled job outcome.
    }
  }

  /**
   * Mirrors one settled attempt, converting a mirror failure into a
   * CR-E9604 finding on the outcome instead of losing the job
   * outcome: the job still settles, and the finding says the run
   * record is missing.
   *
   * @param record - The run record to mirror.
   * @param findings - Outcome findings the failure joins.
   */
  async #mirrorRun(
    record: Parameters<RunMirrorPort['recordRun']>[0],
    findings: Finding[],
  ): Promise<void> {
    if (this.#mirror === undefined) {
      return;
    }
    try {
      await this.#mirror.recordRun(record);
    } catch (error) {
      findings.push(
        finding(WORKER_MIRROR_CODE, {
          message: `Worker could not mirror run state for job "${record.jobId}": ${error instanceof Error ? error.message : String(error)}`,
          hint: 'Check the database connection, then read the job outcome in the Queue page; the run record can be rebuilt from the edit run state.',
          data: { job: record.jobId, run: record.runId },
        }),
      );
    }
  }

  /**
   * Emits the frozen job-state event for a settle, except lease-lost
   * (the new owner emits the eventual event).
   *
   * @param jobId - The settled job.
   * @param outcome - How it settled.
   */
  #emitJobEvent(jobId: string, outcome: WorkerJobOutcomeKind): void {
    const state = streamStateFor(outcome);
    if (state === null) {
      return;
    }
    this.#onJobEvent?.({ type: 'job', job: jobId, state });
  }
}
