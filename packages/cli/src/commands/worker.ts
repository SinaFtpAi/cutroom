import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import {
  CutroomError,
  EXECUTOR_ARGUMENT_CODE,
  canonicalJson,
  executePlan,
  finding,
  loadRunState,
} from '@cutroom/core';
import type { Finding, NodeStatus, Plan, RunOutcome, RunState } from '@cutroom/core';
import { Scheduler, Worker, createDatabase } from '@cutroom/server';
import type {
  JobPool,
  WorkerExecutionContext,
  WorkerJobExecutor,
  WorkerNodeOutcome,
} from '@cutroom/server';

import type { CommandContext, CommandOutcome } from '../render.js';
import { locateEditTarget } from './lint.js';
import { runCommand } from './run.js';

/**
 * The `worker` command (P9.05): `cutroom worker --pool <name>
 * [--slots N]` claims jobs from one server pool and runs each
 * through the existing executor path (`runCommand` over
 * `executePlan`, the same code `cutroom run` uses) with the node's
 * declared memory cap honoured per job. Progress reaches stderr as
 * the frozen section 12 JSON events (throttled by the worker to one
 * per job every 0.5 s); SIGINT and SIGTERM abort the running job
 * through the CLI signal, release its lease cleanly and exit 130.
 */

/** Environment variable naming the server database URL (value never printed). */
const DATABASE_URL_ENV = 'CUTROOM_DATABASE_URL';

/** Finding code for a missing or invalid worker configuration (CR-E9603). */
const WORKER_CONFIG_CODE = 'CR-E9603';

/** Pools a worker process may claim from (architecture section 13). */
const WORKER_POOLS: readonly JobPool[] = ['heavy', 'render', 'light', 'agent'];

/**
 * Stable run id inside an edit folder, shared with the `run` command
 * so a worker attempt resumes the same persisted run state a CLI run
 * would (its `RUN_ID` in `run.ts`).
 */
const RUN_ID = 'run-current';

/**
 * Arguments for {@link workerCommand}: the pool and slot count as
 * parsed values, plus an owner override for tests.
 */
export interface WorkerCommandArgs {
  /** Pool name to claim from. */
  pool?: string;
  /** Jobs this worker runs at once. */
  slots?: number;
  /** Lease owner name; defaults to `worker-<pool>-<pid>`. */
  owner?: string;
}

/**
 * Tests whether a value is one of the frozen pool names.
 *
 * @param value - Candidate pool text.
 * @returns The pool, or undefined.
 */
function asPool(value: string | undefined): JobPool | undefined {
  return WORKER_POOLS.find((pool) => pool === value);
}

/**
 * Reads a string-keyed record from an unknown CLI result value.
 *
 * @param value - The unknown value.
 * @returns The record, or undefined.
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reads the node-status map (`{nodeId: status}`) a run outcome result
 * carries, when it carries one.
 *
 * @param result - The run command result value.
 * @returns Statuses by node id.
 */
function statusByNodeFromResult(result: unknown): ReadonlyMap<string, NodeStatus> {
  const statuses = new Map<string, NodeStatus>();
  const stateRecord = asRecord(asRecord(result)?.state);
  if (stateRecord === undefined) {
    return statuses;
  }
  const known: readonly NodeStatus[] = [
    'pending',
    'running',
    'done',
    'failed',
    'waiting-human',
    'skipped',
  ];
  for (const [nodeId, status] of Object.entries(stateRecord)) {
    if (typeof status === 'string' && (known as readonly string[]).includes(status)) {
      statuses.set(nodeId, status as NodeStatus);
    }
  }
  return statuses;
}

/**
 * Reads the cached node id list a run outcome result carries.
 *
 * @param result - The run command result value.
 * @returns Cached node ids.
 */
function cachedNodeIdsFromResult(result: unknown): ReadonlySet<string> {
  const summary = asRecord(asRecord(result)?.summary);
  const cached = summary?.cached;
  return new Set(
    Array.isArray(cached) ? cached.filter((item): item is string => typeof item === 'string') : [],
  );
}

/**
 * Loads the persisted run state of the edit a job payload names, for
 * node outcomes when the run failed before an outcome existed. Every
 * failure reads as no state: the mirror then reports the plan nodes
 * as pending, which is the honest resume starting point.
 *
 * @param context - Command context (cwd for relative payload paths).
 * @param editDir - Payload edit directory.
 * @returns The loaded state, or undefined.
 */
async function loadPersistedRunState(
  context: CommandContext,
  editDir: string,
): Promise<RunState | undefined> {
  const located = locateEditTarget(resolve(context.cwd, editDir), 'run');
  if (!located.ok) {
    return undefined;
  }
  try {
    const state = await loadRunState(located.editDir, RUN_ID);
    return state ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Translates one progress line `runCommand` wrote to stderr into a
 * worker progress report. In JSON mode those lines are one JSON
 * object each: plan summaries are ignored here (the worker reports
 * node progress), frame events become section 12 reports, and node
 * start/end times are recorded for the mirrored node rows.
 *
 * @param text - The stderr text chunk.
 * @param ctx - The worker execution context.
 * @param nodeTimes - Start and end times by node id.
 */
function translateProgressText(
  text: string,
  ctx: WorkerExecutionContext,
  nodeTimes: Map<string, { startedAt?: string; endedAt?: string }>,
): void {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      continue;
    }
    const record = asRecord(parsed);
    const type = record?.type;
    const nodeId = record?.nodeId;
    if (
      typeof nodeId !== 'string' ||
      (type !== 'node-start' && type !== 'node-progress' && type !== 'node-end')
    ) {
      continue;
    }
    const times = nodeTimes.get(nodeId) ?? {};
    if (type === 'node-start') {
      times.startedAt = new Date().toISOString();
    }
    if (type === 'node-end') {
      times.endedAt = new Date().toISOString();
    }
    nodeTimes.set(nodeId, times);
    const framesDone = record?.framesDone;
    const framesTotal = record?.framesTotal;
    ctx.reportProgress({
      stage: nodeId,
      node: nodeId,
      phase: type,
      ...(typeof framesDone === 'number' ? { done: framesDone } : {}),
      ...(typeof framesTotal === 'number' ? { total: framesTotal } : {}),
      unit: 'frames',
    });
  }
}

/**
 * Builds the worker executor backed by the existing run path: a
 * claimed run job executes through {@link runCommand} (compile,
 * cache, locks, publication) in the payload's edit folder, with core
 * progress events translated to worker reports and the payload
 * memory cap enforced against each planned node's declared memory
 * before anything runs (the executor's own CR-E4305 refusal, so a
 * capped job becomes a finding and a failed job, never a dead
 * worker). Node outcomes for mirroring come from the executed plan
 * and its run state, falling back to the persisted state file a
 * failed or aborted run left behind.
 *
 * @param context - Command context (repo root, env, signal, executor override).
 * @returns The executor to hand to a {@link Worker}.
 */
export function createWorkerRunExecutor(context: CommandContext): WorkerJobExecutor {
  return async (_job, ctx) => {
    let capturedPlan: Plan | undefined;
    let capturedOutcome: RunOutcome | undefined;
    const nodeTimes = new Map<string, { startedAt?: string; endedAt?: string }>();
    const delegate = context.runExecutor ?? executePlan;
    const memoryCap = ctx.payload.memoryBudgetMb;
    const wrappedExecutor = async (plan: Plan, options: Parameters<typeof delegate>[1]) => {
      capturedPlan = plan;
      if (memoryCap !== undefined) {
        // The cap binds per node (one node runs at a time inside a
        // worker job at the CLI's jobs=1 below), mirroring the core
        // executor's own budget refusal with its finding code.
        let requiredMb = 0;
        let requiredNodeId = '';
        for (const node of plan.nodes) {
          const declaredMb = options.registry.get(node.kind)?.resources.memoryMb ?? 0;
          if (declaredMb > requiredMb) {
            requiredMb = declaredMb;
            requiredNodeId = node.id;
          }
        }
        if (requiredMb > memoryCap) {
          throw new CutroomError(
            finding(EXECUTOR_ARGUMENT_CODE, {
              message: `Node "${requiredNodeId}" declares ${String(requiredMb)} MB but the worker memory cap is ${String(memoryCap)} MB.`,
              hint: 'Raise the job memoryBudgetMb payload value, or free memory by using fewer worker slots.',
              data: { node: requiredNodeId, memoryMb: requiredMb, memoryBudgetMb: memoryCap },
              location: { node: requiredNodeId },
            }),
          );
        }
      }
      const outcome = await delegate(plan, options);
      capturedOutcome = outcome;
      return outcome;
    };
    const runContext: CommandContext = {
      ...context,
      signal: ctx.signal,
      json: true,
      runExecutor: wrappedExecutor,
      writeErr: (text) => {
        translateProgressText(text, ctx, nodeTimes);
      },
    };
    const outcome = await runCommand(
      {
        path: ctx.payload.editDir,
        // One node at a time inside a job: the worker's slots already
        // bound total concurrency, so node parallelism stays at 1.
        jobs: 1,
        ...(ctx.payload.until === undefined ? {} : { until: ctx.payload.until }),
      },
      runContext,
    );
    const findings: Finding[] = [...outcome.findings];
    const statuses = statusByNodeFromResult(outcome.result);
    const cachedNodeIds = cachedNodeIdsFromResult(outcome.result);
    const persistedState =
      capturedOutcome?.state ?? (await loadPersistedRunState(context, ctx.payload.editDir));
    const nodes: WorkerNodeOutcome[] = (capturedPlan?.nodes ?? []).map((node) => {
      const status = statuses.get(node.id) ?? persistedState?.nodes[node.id]?.status ?? 'pending';
      const times = nodeTimes.get(node.id);
      return {
        nodeId: node.id,
        kind: node.kind,
        status,
        cacheHit: cachedNodeIds.has(node.id),
        ...(times?.startedAt === undefined ? {} : { startedAt: times.startedAt }),
        ...(times?.endedAt === undefined ? {} : { endedAt: times.endedAt }),
        peakMb: null,
      };
    });
    const planHash =
      capturedPlan === undefined
        ? ''
        : createHash('sha256')
            .update(canonicalJson({ nodes: capturedPlan.nodes, edges: capturedPlan.edges }))
            .digest('hex');
    return {
      runId: RUN_ID,
      planHash,
      nodes,
      findings,
      ...(outcome.exitCode === 3 ? { waiting: true } : {}),
    };
  };
}

/**
 * Runs `cutroom worker --pool <name> [--slots N]`: validates the
 * pool, slots and database configuration (the URL is read by env
 * name only, never printed), then claims jobs until the command
 * signal (SIGTERM or SIGINT from `main`) fires, at which point the
 * running job releases cleanly and the outcome exits 130.
 *
 * @param args - Pool, slots and owner.
 * @param context - Run context.
 * @returns The worker summary outcome, or the validation findings.
 */
export async function workerCommand(
  args: WorkerCommandArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'worker';
  const pool = asPool(args.pool);
  if (pool === undefined) {
    return {
      command,
      findings: [
        finding('CR-E8001', {
          message: `Worker pool "${args.pool ?? ''}" is not a known pool (heavy, render, light, agent).`,
          hint: 'Pass a pool such as --pool heavy, --pool render, --pool light or --pool agent.',
          data: { pool: args.pool ?? null },
        }),
      ],
    };
  }
  const slots = args.slots ?? 1;
  if (!Number.isInteger(slots) || slots < 1) {
    return {
      command,
      findings: [
        finding('CR-E8001', {
          message: `Worker slots must be a positive whole number; got ${String(slots)}.`,
          hint: 'Pass --slots with a whole number such as 1 or 2.',
          data: { slots },
        }),
      ],
    };
  }
  const databaseUrl = context.env[DATABASE_URL_ENV];
  if (databaseUrl === undefined || databaseUrl.trim() === '') {
    return {
      command,
      findings: [
        finding(WORKER_CONFIG_CODE, {
          message: `Worker database URL is not set: set ${DATABASE_URL_ENV} to the PostgreSQL URL in the server environment.`,
          hint: 'Set the environment variable named CUTROOM_DATABASE_URL (its value stays in the server env file), then run the worker again.',
          data: { env: DATABASE_URL_ENV },
        }),
      ],
    };
  }
  // Worker claims, lease renewals and run mirrors may wait behind locks
  // longer than a health probe; query timeouts are opt-in, so keep them
  // disabled explicitly here instead of inheriting a probe-sized bound.
  const database = createDatabase(databaseUrl, {
    poolSize: Math.max(2, slots + 2),
    queryTimeoutMillis: 0,
  });
  try {
    const scheduler = new Scheduler({ database, slotsByPool: { [pool]: slots } });
    const worker = new Worker({
      pool,
      owner: args.owner ?? `worker-${pool}-${String(process.pid)}`,
      slots,
      scheduler,
      executor: createWorkerRunExecutor(context),
      database,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      onProgress: (event) => {
        context.writeErr?.(`${JSON.stringify(event)}\n`);
      },
      onJobEvent: (event) => {
        context.writeErr?.(`${JSON.stringify(event)}\n`);
      },
    });
    const summary = await worker.run();
    return {
      command,
      result: {
        pool,
        slots,
        jobs: summary.outcomes.map((item) => ({ job: item.jobId, outcome: item.outcome })),
      },
      findings: summary.outcomes.flatMap((item) => item.findings),
      ...(context.signal?.aborted === true ? { exitCode: 130 } : {}),
    };
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  } finally {
    await database.destroy().catch(() => undefined);
  }
}
