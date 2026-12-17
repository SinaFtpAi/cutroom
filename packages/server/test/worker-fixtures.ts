import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { NodeKindRegistry, canonicalJson, executePlan, outputAssetKey } from '@cutwright/core';
import type {
  Asset,
  Logger,
  NodeContext,
  NodeKind,
  NodeSpec,
  Plan,
  PortType,
} from '@cutwright/core';
import { failureDecision } from '@cutwright/db';
import type { FailJobResult, JobPool, JobRow, ReclaimResult } from '@cutwright/db';

import type { WorkerJobExecutor, WorkerNodeOutcome, WorkerSchedulerPort } from '../src/index.js';

/**
 * Shared fixtures for the worker tests (P9.05): an in-memory scheduler
 * with the section 13 lease and retry rules, and a real
 * {@link executePlan} executor over two fake kinds, so resume behaviour
 * is proven by the executor's own persisted run state, not by a stub.
 */

/** Lease length the fake scheduler grants, in seconds (section 13). */
const FAKE_LEASE_SECONDS = 60;

/**
 * A controllable clock shared by a worker and its fake scheduler, so a
 * test can expire a lease by advancing time instead of waiting a minute.
 */
export interface FakeClock {
  /** Current fake instant. */
  nowMs: number;
  /**
   * Reads the fake instant as a Date.
   *
   * @returns The fake current time.
   */
  now: () => Date;
  /**
   * Advances the fake instant.
   *
   * @param milliseconds - Milliseconds to advance.
   */
  advance: (milliseconds: number) => void;
}

/**
 * Creates a fake clock starting at a fixed instant.
 *
 * @returns The clock.
 */
export function makeFakeClock(): FakeClock {
  const clock: FakeClock = {
    nowMs: Date.parse('2026-01-01T00:00:00.000Z'),
    now: () => new Date(clock.nowMs),
    advance: (milliseconds: number): void => {
      clock.nowMs += milliseconds;
    },
  };
  return clock;
}

/**
 * In-memory {@link WorkerSchedulerPort} implementing the section 13
 * lease, renew, complete, fail-with-backoff and reclaim rules over a
 * job map, so worker tests run without PostgreSQL. The live suite
 * (`worker-live.test.ts`) proves the same flows against the real
 * scheduler and database.
 */
export class FakeScheduler implements WorkerSchedulerPort {
  readonly #clock: FakeClock;
  readonly #jobs = new Map<string, JobRow>();
  /** Renewal counts per job id. */
  readonly renewalsByJobId = new Map<string, number>();
  /** Failure reasons recorded per job id, in call order. */
  readonly failReasonsByJobId = new Map<string, string[]>();
  /** Owners recorded by every claim, in order. */
  readonly claims: { jobId: string; owner: string }[] = [];

  /**
   * @param clock - The shared fake clock.
   */
  constructor(clock: FakeClock) {
    this.#clock = clock;
  }

  /**
   * Stores one job row for the worker to claim.
   *
   * @param job - The job row.
   */
  enqueue(job: JobRow): void {
    this.#jobs.set(job.id, { ...job });
  }

  /**
   * Reads one stored job.
   *
   * @param jobId - The job id.
   * @returns The stored row, when present.
   */
  storedJob(jobId: string): JobRow | undefined {
    const job = this.#jobs.get(jobId);
    return job === undefined ? undefined : { ...job };
  }

  /**
   * Forces every lease to be expired at the fake now, simulating a
   * worker that died without renewing (the kill in the resume test).
   */
  expireAllLeases(): void {
    for (const job of this.#jobs.values()) {
      if (job.state === 'leased') {
        job.lease_expires_at = new Date(this.#clock.nowMs - 1000);
      }
    }
  }

  /**
   * Claims the oldest due queued job in the pool after reclaiming
   * expired leases, mirroring `Scheduler.claimNext`.
   *
   * @param pool - The pool.
   * @param owner - The claiming worker.
   * @returns The leased job, or null.
   */
  async claimNext(pool: JobPool, owner: string): Promise<JobRow | null> {
    await this.reclaimExpiredLeases();
    const now = this.#clock.now();
    const candidates = [...this.#jobs.values()]
      .filter(
        (job) =>
          job.pool === pool && job.state === 'queued' && job.not_before.getTime() <= now.getTime(),
      )
      .sort((left, right) => left.created_at.getTime() - right.created_at.getTime());
    const next = candidates[0];
    if (next === undefined) {
      return null;
    }
    next.state = 'leased';
    next.lease_owner = owner;
    next.lease_expires_at = new Date(now.getTime() + FAKE_LEASE_SECONDS * 1000);
    this.claims.push({ jobId: next.id, owner });
    return { ...next };
  }

  /**
   * Renews a live lease owned by the caller.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @returns True when renewed.
   */
  renewLease(jobId: string, owner: string): Promise<boolean> {
    const job = this.#jobs.get(jobId);
    if (
      job?.state !== 'leased' ||
      job.lease_owner !== owner ||
      job.lease_expires_at === null ||
      job.lease_expires_at.getTime() <= this.#clock.nowMs
    ) {
      return Promise.resolve(false);
    }
    job.lease_expires_at = new Date(this.#clock.nowMs + FAKE_LEASE_SECONDS * 1000);
    this.renewalsByJobId.set(jobId, (this.renewalsByJobId.get(jobId) ?? 0) + 1);
    return Promise.resolve(true);
  }

  /**
   * Marks a leased job done for its owner.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @returns True when completed.
   */
  completeJob(jobId: string, owner: string): Promise<boolean> {
    const job = this.#jobs.get(jobId);
    if (job?.state !== 'leased' || job.lease_owner !== owner) {
      return Promise.resolve(false);
    }
    job.state = 'done';
    job.lease_owner = null;
    job.lease_expires_at = null;
    return Promise.resolve(true);
  }

  /**
   * Applies the section 13 failure decision for the owning worker.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @param reason - Why the try failed.
   * @returns The retry or failed outcome.
   */
  failJob(jobId: string, owner: string, reason?: string): Promise<FailJobResult> {
    const reasons = this.failReasonsByJobId.get(jobId) ?? [];
    reasons.push(reason ?? '');
    this.failReasonsByJobId.set(jobId, reasons);
    const job = this.#jobs.get(jobId);
    if (job?.state !== 'leased' || job.lease_owner !== owner) {
      return Promise.resolve({ outcome: 'not-owned', jobId });
    }
    const decision = failureDecision(job.attempts, this.#clock.now());
    job.attempts = decision.attempts;
    job.lease_owner = null;
    job.lease_expires_at = null;
    if (decision.state === 'queued') {
      job.state = 'queued';
      job.not_before = decision.notBefore;
      return Promise.resolve({
        outcome: 'retry',
        jobId,
        attempts: decision.attempts,
        retryDelaySeconds: decision.retryDelaySeconds,
        notBefore: decision.notBefore,
      });
    }
    job.state = 'failed';
    return Promise.resolve({
      outcome: 'failed',
      jobId,
      attempts: decision.attempts,
      issueId: 'fake-issue',
    });
  }

  /**
   * Returns every expired lease to the queue with the failure decision.
   *
   * @returns The requeued and finally-failed job ids.
   */
  reclaimExpiredLeases(): Promise<ReclaimResult> {
    const result: ReclaimResult = { requeuedJobIds: [], failedJobIds: [] };
    for (const job of this.#jobs.values()) {
      if (
        job.state !== 'leased' ||
        job.lease_expires_at === null ||
        job.lease_expires_at.getTime() > this.#clock.nowMs
      ) {
        continue;
      }
      const decision = failureDecision(job.attempts, this.#clock.now());
      job.attempts = decision.attempts;
      job.lease_owner = null;
      job.lease_expires_at = null;
      if (decision.state === 'queued') {
        job.state = 'queued';
        job.not_before = decision.notBefore;
        result.requeuedJobIds.push(job.id);
      } else {
        job.state = 'failed';
        result.failedJobIds.push(job.id);
      }
    }
    return Promise.resolve(result);
  }

  /**
   * Releases a lease back to the queue without counting an attempt:
   * the clean SIGTERM path.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @returns True when released.
   */
  releaseJob(jobId: string, owner: string): Promise<boolean> {
    const job = this.#jobs.get(jobId);
    if (job?.state !== 'leased' || job.lease_owner !== owner) {
      return Promise.resolve(false);
    }
    job.state = 'queued';
    job.lease_owner = null;
    job.lease_expires_at = null;
    return Promise.resolve(true);
  }
}

/**
 * Options for {@link makePlanExecutor}.
 */
export interface PlanExecutorOptions {
  /** Memory either kind declares; the cap test declares more than the budget. */
  memoryMb?: number;
  /** How the second node behaves on its first execution. */
  secondNode?: 'complete' | 'block-until-abort-first' | 'gate-first' | 'block-until-abort';
  /** Gate the second node's first execution waits on (`gate-first`). */
  gate?: Promise<void>;
  /** Execution counters keyed by node id, shared across worker attempts. */
  executions: Map<string, number>;
  /** Clock for node start and end times in the outcome. */
  now?: () => Date;
}

/** Silent logger handed to the fixture executor. */
const silentLogger: Logger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

/**
 * Builds one fake node kind writing one `.bin` output per execution.
 *
 * @param kind - Kind name to register.
 * @param inputs - Declared input ports.
 * @param outputs - Declared output ports.
 * @param memoryMb - Declared memory.
 * @param executions - Shared execution counter per node id.
 * @param onExecute - Per-execution hook (blocking, abort behaviour).
 * @returns The fake kind.
 */
function fakeKind(
  kind: string,
  inputs: Record<string, PortType>,
  outputs: Record<string, PortType>,
  memoryMb: number,
  executions: Map<string, number>,
  onExecute: (ctx: NodeContext<unknown>, nodeId: string, run: number) => Promise<void>,
): NodeKind<unknown, Record<string, PortType>> {
  return {
    kind,
    version: '1',
    params: z.unknown(),
    inputs,
    outputs,
    resources: { memoryMb },
    deterministic: true,
    async execute(ctx: NodeContext<unknown>): Promise<Record<string, Asset>> {
      const paramsRecord =
        typeof ctx.params === 'object' && ctx.params !== null
          ? (ctx.params as { nodeId?: unknown })
          : {};
      const nodeId = typeof paramsRecord.nodeId === 'string' ? paramsRecord.nodeId : kind;
      const runNumber = (executions.get(nodeId) ?? 0) + 1;
      executions.set(nodeId, runNumber);
      await onExecute(ctx, nodeId, runNumber);
      const assets: Record<string, Asset> = {};
      for (const portName of Object.keys(outputs)) {
        const outputPath = join(ctx.tmpDir, `${portName}.bin`);
        await writeFile(outputPath, `${kind}:${nodeId}:${String(runNumber)}\n`, 'utf8');
        assets[portName] = {
          key: outputAssetKey(nodeId, portName),
          type: outputs[portName] ?? 'video',
          path: outputPath,
          sha256: createHash('sha256')
            .update(`${kind}:${nodeId}:${String(runNumber)}`)
            .digest('hex'),
          bytes: 1,
          producedBy: { node: nodeId, kind, kindVersion: '1', inputs: [] },
        };
      }
      return assets;
    },
  };
}

/**
 * Creates a scratch edit directory for one worker test job.
 *
 * @returns The directory.
 */
export async function makeEditDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'cutwright-worker-edit-'));
}

/**
 * Builds a worker executor that runs a fixed two-node plan (`first`
 * then `second`) through the real core executor in the job payload's
 * edit directory, under one stable run id, so a second worker attempt
 * resumes the persisted state exactly as a restarted worker would.
 * Node progress is forwarded to the worker progress reporter, and the
 * payload memory cap becomes the executor budget, which is how the
 * memory-cap test reaches the executor's own refusal.
 *
 * @param options - Kind memory, second-node behaviour and counters.
 * @returns The executor to hand to a worker.
 */
export function makePlanExecutor(options: PlanExecutorOptions): WorkerJobExecutor {
  const memoryMb = options.memoryMb ?? 64;
  const now = options.now ?? ((): Date => new Date());
  const startedAtByNode = new Map<string, string>();
  const endedAtByNode = new Map<string, string>();
  const firstKind = fakeKind(
    'fake-first',
    { source: 'video' },
    { out: 'video' },
    memoryMb,
    options.executions,
    () => Promise.resolve(),
  );
  const secondKind = fakeKind(
    'fake-second',
    { input: 'video' },
    { out: 'video' },
    memoryMb,
    options.executions,
    async (ctx, _nodeId, runNumber) => {
      ctx.log.info('frame progress', { framesDone: 5, framesTotal: 10 });
      ctx.log.info('frame progress', { framesDone: 10, framesTotal: 10 });
      if (options.secondNode === 'block-until-abort' || runNumber === 1) {
        if (options.secondNode === 'gate-first' && runNumber === 1 && options.gate !== undefined) {
          await options.gate;
          return;
        }
        if (
          options.secondNode === 'block-until-abort-first' ||
          options.secondNode === 'block-until-abort'
        ) {
          await new Promise<void>((_resolvePromise, rejectPromise) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                rejectPromise(new Error('second node aborted'));
              },
              { once: true },
            );
          });
        }
      }
    },
  );
  const registry = new NodeKindRegistry([firstKind, secondKind]);
  const plan: Plan = {
    nodes: [
      {
        id: 'first',
        kind: 'fake-first',
        params: { nodeId: 'first' },
        inputs: { source: 'source-a' },
      },
      {
        id: 'second',
        kind: 'fake-second',
        params: { nodeId: 'second' },
        inputs: { input: outputAssetKey('first', 'out') },
      },
    ] satisfies NodeSpec<unknown>[],
    edges: [['first', 'second']],
    targets: ['second'],
  };
  const planHash = createHash('sha256')
    .update(canonicalJson({ nodes: plan.nodes, edges: plan.edges }))
    .digest('hex');
  const sourceAsset: Asset = {
    key: 'source-a',
    type: 'video',
    path: 'source-a',
    sha256: 'a'.repeat(64),
    bytes: 0,
    producedBy: { node: 'external', kind: 'external', kindVersion: '1', inputs: [] },
  };

  return async (job, ctx) => {
    const executionsBefore = new Map(options.executions);
    const editDir = ctx.payload.editDir;
    await mkdir(join(editDir, 'work'), { recursive: true });
    const outcome = await executePlan(plan, {
      registry,
      editDir,
      workDir: join(editDir, 'work'),
      inputAssets: { 'source-a': sourceAsset },
      jobs: 1,
      memoryBudgetMb: ctx.memoryBudgetMb ?? 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      signal: ctx.signal,
      runId: 'worker-run',
      progress: {
        emit: (event): void => {
          if (event.type === 'node-start') {
            startedAtByNode.set(event.nodeId, now().toISOString());
          }
          if (event.type === 'node-end') {
            endedAtByNode.set(event.nodeId, now().toISOString());
          }
          ctx.reportProgress({
            stage: event.nodeId,
            node: event.nodeId,
            phase: event.type,
            ...(event.framesDone === undefined ? {} : { done: event.framesDone }),
            ...(event.framesTotal === undefined ? {} : { total: event.framesTotal }),
            unit: 'frames',
          });
        },
      },
    });
    const nodes: WorkerNodeOutcome[] = plan.nodes.map((node) => {
      const record = outcome.state.nodes[node.id];
      const executedNow =
        (options.executions.get(node.id) ?? 0) > (executionsBefore.get(node.id) ?? 0);
      const startedAt = startedAtByNode.get(node.id);
      const endedAt = endedAtByNode.get(node.id);
      return {
        nodeId: node.id,
        kind: node.kind,
        status: record?.status ?? 'pending',
        cacheHit: !executedNow && record?.status === 'done',
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(endedAt === undefined ? {} : { endedAt }),
        peakMb: null,
      };
    });
    return { runId: 'worker-run', planHash, nodes, findings: outcome.findings };
  };
}
