import {
  computeFairShareDebts,
  selectNextQueuedJob,
  sortQueueJobs,
} from '../../packages/db/src/index.js';
import type { JobPool } from '../../packages/db/src/index.js';
import { computeQueueEtas } from '../../packages/server/src/index.js';

import { SoakEventStream } from './event-stream.js';
import type { OperatorDrillResult } from './operator-drill.js';
import {
  LEASE_SECONDS,
  NODES_PER_JOB,
  POOL_SLOTS,
  TICK_SECONDS,
  buildScenarioJobs,
  queueView,
  rollingSlotSeconds,
} from './scenario.js';
import type { SimJob } from './scenario.js';
import { SOAK_CONSTANTS } from './types.js';
import type {
  SoakBlockedCandidate,
  SoakClaimObservation,
  SoakJobObservation,
  SoakKillObservation,
  SoakObservation,
  SoakProjectObservation,
  SoakUrgentCheck,
} from './types.js';

/**
 * Deterministic 24-hour logical-clock simulation of the P14.04 soak
 * scenario: three projects, twenty fixture edits, five scripted
 * operators, fake agent drafts and media-node jobs on the real queue
 * ordering, pressure and ETA helpers, worker kills every two hours, one
 * server restart and two hours of host pressure. The scenario runs fast
 * enough for CI while exercising the real pure scheduler rules.
 */

/**
 * Collects one complete soak observation from the scripted operator
 * drill and the accelerated logical-clock scheduler run.
 *
 * @param input - Drill result plus the fixed logical start instant.
 * @returns The complete observation ready for the evaluator.
 */
export async function collectSoakObservationFromDrill(input: {
  drill: OperatorDrillResult;
  startIso: string;
}): Promise<SoakObservation> {
  const { drill, startIso } = input;
  const originMs = Date.parse(startIso);
  const { projects, edits, jobs } = buildScenarioJobs(drill);
  const kills: SoakKillObservation[] = [];
  const claims: SoakClaimObservation[] = [];
  const blockedCandidates: SoakBlockedCandidate[] = [];
  const urgentChecks: SoakUrgentCheck[] = [];
  const blockedCandidateLogged = new Set<string>();
  const killedJobIds = new Set<string>();
  const jobById = new Map(jobs.map((job) => [job.id, job]));

  const durationSeconds = SOAK_CONSTANTS.durationHours * 3600;
  const pressureStartSeconds = SOAK_CONSTANTS.pressureStartHour * 3600;
  const pressureEndSeconds = pressureStartSeconds + SOAK_CONSTANTS.pressureHours * 3600;
  const restartSeconds = 12 * 3600;
  const killHours = new Set<number>(
    Array.from(
      { length: SOAK_CONSTANTS.durationHours / SOAK_CONSTANTS.workerKillIntervalHours },
      (_value, index) => (index + 1) * SOAK_CONSTANTS.workerKillIntervalHours,
    ),
  );

  const eventStream = new SoakEventStream({
    operatorId: drill.operators[0]?.id ?? 'operator-1',
    projectIds: projects.map((project) => project.id),
    originMs,
    restartSeconds,
  });
  await eventStream.start();

  const liveLeaseCount = (pool: JobPool, currentSeconds: number): number =>
    jobs.filter(
      (job) =>
        job.pool === pool &&
        job.state === 'leased' &&
        (!job.dead ||
          (job.leaseExpiresAtSeconds !== null && job.leaseExpiresAtSeconds > currentSeconds)),
    ).length;

  /**
   * Expires dead-worker leases and returns their jobs to the queue with
   * completed node progress preserved.
   *
   * @param current - Logical now in seconds.
   */
  const expireDeadLeases = (current: number): void => {
    for (const job of jobs) {
      if (
        job.state === 'leased' &&
        job.dead &&
        job.leaseExpiresAtSeconds !== null &&
        job.leaseExpiresAtSeconds <= current
      ) {
        job.state = 'queued';
        job.dead = false;
        job.leaseExpiresAtSeconds = null;
        job.notBeforeSeconds = current;
        job.attemptProgressSeconds = job.completedNodes * (job.durationSeconds / NODES_PER_JOB);
      }
    }
  };

  /**
   * Refreshes queued ETAs for every pool before claims, using the same
   * frozen ordering and queue-ETA helpers the server scheduler uses.
   *
   * @param current - Logical now in seconds.
   * @returns Fair-share debts per pool.
   */
  const refreshEtas = (current: number): Map<JobPool, Map<string, number>> => {
    const debtsByPool = new Map<JobPool, Map<string, number>>();
    for (const pool of Object.keys(POOL_SLOTS) as JobPool[]) {
      const queued = jobs.filter(
        (job) => job.pool === pool && job.state === 'queued' && job.createdAtSeconds <= current,
      );
      const activeProjects = new Set(queued.map((job) => job.projectId).filter(Boolean));
      const debts = computeFairShareDebts(rollingSlotSeconds(jobs, pool, current), activeProjects);
      debtsByPool.set(pool, debts);
      const orderedViews = sortQueueJobs(
        queued.map((job) => queueView(job, originMs)),
        debts,
      );
      const orderedJobs = orderedViews
        .map((view) => jobById.get(view.id))
        .filter((job): job is SimJob => job !== undefined);
      const etas = computeQueueEtas(orderedJobs, POOL_SLOTS[pool], (job) => job.durationSeconds);
      for (const job of queued) {
        // Record the ETA shown when the job first enters the queue; later
        // refreshes are remaining-time snapshots, not the initial promise.
        job.etaSeconds ??= etas.get(job.id) ?? null;
      }
    }
    return debtsByPool;
  };

  /**
   * Records a claimable heavy or background job held back by pressure.
   *
   * @param views - Queued views for the pool.
   * @param pool - Pool being claimed.
   * @param now - Logical clock as a Date.
   * @param debts - Fair-share debts for the pool.
   * @param current - Logical now in seconds.
   */
  const recordBlockedCandidate = (
    views: ReturnType<typeof queueView>[],
    pool: JobPool,
    now: Date,
    debts: Map<string, number>,
    current: number,
  ): void => {
    const unblocked = selectNextQueuedJob(views, {
      pool,
      now,
      fairShareDebt: debts,
      pressureBlocked: false,
    }).job;
    if (
      unblocked !== undefined &&
      (pool === 'heavy' || unblocked.background) &&
      !blockedCandidateLogged.has(unblocked.id)
    ) {
      blockedCandidateLogged.add(unblocked.id);
      blockedCandidates.push({
        atHour: current / 3600,
        jobId: unblocked.id,
        pool,
        background: unblocked.background,
        kind: unblocked.kind,
      });
    }
  };

  let claimCounter = 0;
  const tickCount = Math.floor(durationSeconds / TICK_SECONDS) + 1;
  for (let tick = 0; tick < tickCount; tick += 1) {
    const current = tick * TICK_SECONDS;
    const now = new Date(originMs + current * 1000);
    await eventStream.handleTick(tick, current);
    expireDeadLeases(current);
    const debtsByPool = refreshEtas(current);
    const pressureBlocked = current >= pressureStartSeconds && current < pressureEndSeconds;

    // Consider one claim per pool per tick, keeping each queue's ETA fresh.
    for (const pool of Object.keys(POOL_SLOTS) as JobPool[]) {
      if (liveLeaseCount(pool, current) >= POOL_SLOTS[pool]) {
        continue;
      }
      const queued = jobs.filter((job) => job.pool === pool && job.state === 'queued');
      if (queued.length === 0) {
        continue;
      }
      const debts = debtsByPool.get(pool) ?? new Map<string, number>();
      const views = queued.map((job) => queueView(job, originMs));
      if (pressureBlocked) {
        recordBlockedCandidate(views, pool, now, debts, current);
      }
      const chosenView = selectNextQueuedJob(views, {
        pool,
        now,
        fairShareDebt: debts,
        pressureBlocked,
      }).job;
      if (chosenView === undefined) {
        continue;
      }
      const chosen = jobById.get(chosenView.id);
      if (chosen === undefined) {
        continue;
      }
      const foregroundWaiting = views.filter(
        (view) =>
          view.pool === pool &&
          view.state === 'queued' &&
          !view.background &&
          new Date(view.notBefore).getTime() <= now.getTime(),
      );
      const maxWaitingPriority = foregroundWaiting.reduce(
        (maximum, view) => Math.max(maximum, view.priority),
        0,
      );
      urgentChecks.push({
        atHour: current / 3600,
        pool,
        urgentWaiting: maxWaitingPriority === 3,
        maxWaitingPriority,
        claimedPriority: chosen.priority,
      });

      claimCounter += 1;
      const workerId = `${pool}-worker-${String(((claimCounter - 1) % POOL_SLOTS[pool]) + 1)}`;
      chosen.state = 'leased';
      chosen.leaseOwners.push(workerId);
      chosen.leaseExpiresAtSeconds = current + LEASE_SECONDS;
      chosen.dead = false;
      if (chosen.startedAtSeconds < 0) {
        chosen.startedAtSeconds = current;
      }
      chosen.attemptProgressSeconds =
        chosen.completedNodes * (chosen.durationSeconds / NODES_PER_JOB);
      claims.push({
        atHour: current / 3600,
        pool,
        background: chosen.background,
        pressureBlocked,
        workerId,
        jobId: chosen.id,
      });
      await eventStream.publishJobState(chosen, 'leased');
    }

    // Advance every live leased job; a job finishes when its last node does.
    for (const job of jobs) {
      if (job.state !== 'leased' || job.dead) {
        continue;
      }
      job.attemptProgressSeconds += TICK_SECONDS;
      const nodeDuration = job.durationSeconds / NODES_PER_JOB;
      while (
        job.completedNodes < job.nodeIds.length &&
        job.attemptProgressSeconds >= (job.completedNodes + 1) * nodeDuration
      ) {
        const nodeId = job.nodeIds[job.completedNodes];
        if (nodeId !== undefined) {
          job.nodeExecutions.push(nodeId);
        }
        job.completedNodes += 1;
      }
      if (job.completedNodes >= job.nodeIds.length) {
        job.state = 'done';
        job.finishedAtSeconds = current;
        job.completions += 1;
        job.leaseExpiresAtSeconds = null;
        await eventStream.publishJobState(job, 'done');
      }
    }

    // Kill one worker every two hours; choose a running job so the job's
    // lease expires and it resumes from its finished nodes.
    const hour = current / 3600;
    if (Number.isInteger(hour) && killHours.has(hour)) {
      const victim =
        jobs.find((job) => job.state === 'leased' && !job.dead && !killedJobIds.has(job.id)) ??
        jobs.find((job) => job.state === 'leased' && !job.dead);
      if (victim === undefined) {
        kills.push({ atHour: hour, workerId: 'idle-worker', jobId: null });
      } else {
        killedJobIds.add(victim.id);
        victim.killed = true;
        victim.dead = true;
        victim.leaseExpiresAtSeconds = current + LEASE_SECONDS;
        kills.push({
          atHour: hour,
          workerId: victim.leaseOwners.at(-1) ?? `${victim.pool}-worker-1`,
          jobId: victim.id,
        });
      }
    }

    const sampleJob =
      jobs.find((job) => job.state === 'leased') ??
      jobs.find((job) => job.state === 'queued') ??
      jobs[0];
    await eventStream.finishTick(tick, sampleJob);
  }

  const streamResult = eventStream.finish();

  // Convert the mutable jobs to plain observation rows and compute disk
  // usage from their outputs; the reserve stays untouched throughout.
  const initialFreeBytes = 120_000_000_000;
  const reserveBytes = 50_000_000_000;
  const outputsWrittenBytes = jobs
    .filter((job) => job.state === 'done')
    .reduce((sum, job) => sum + job.outputBytes, 0);
  const observationJobs: SoakJobObservation[] = jobs.map((job) => ({
    id: job.id,
    projectId: job.projectId,
    editId: job.editId,
    pool: job.pool,
    kind: job.kind,
    priority: job.priority,
    background: job.background,
    createdAtSeconds: job.createdAtSeconds,
    startedAtSeconds: job.startedAtSeconds < 0 ? job.createdAtSeconds : job.startedAtSeconds,
    finishedAtSeconds: job.finishedAtSeconds,
    state: job.state,
    leaseOwners: job.leaseOwners,
    nodeIds: job.nodeIds,
    nodeExecutions: job.nodeExecutions,
    completions: job.completions,
    peakMb: job.peakMb,
    memoryCapMb: job.memoryCapMb,
    etaSeconds: job.etaSeconds,
    killed: job.killed,
  }));
  const projectObservations: SoakProjectObservation[] = projects.map((project) => ({
    id: project.id,
    name: project.name,
    priority: project.priority,
    edits: project.editCount,
    slotSeconds: jobs
      .filter((job) => job.projectId === project.id && job.state === 'done')
      .reduce((sum, job) => sum + job.durationSeconds, 0),
  }));

  return {
    environment: 'local-accelerated',
    startedAtIso: startIso,
    simulatedHours: SOAK_CONSTANTS.durationHours,
    pressureSeconds: SOAK_CONSTANTS.pressureHours * 3600,
    serverRestarts: streamResult.serverRestarts,
    projects: projectObservations,
    operators: drill.operators,
    edits: edits.filter((edit) => drill.edits.some((candidate) => candidate.id === edit.id)),
    jobs: observationJobs,
    kills,
    claims,
    blockedCandidates,
    urgentChecks,
    memorySamples: jobs.map((job, index) => ({
      processId: `node-${job.id}-${String(index)}`,
      capMb: job.memoryCapMb,
      peakMb: job.peakMb,
    })),
    disk: {
      initialFreeBytes,
      minFreeBytes: initialFreeBytes - outputsWrittenBytes,
      reserveBytes,
      outputsWrittenBytes,
    },
    eventStream: streamResult.eventStream,
    apiLatenciesMs: drill.apiLatenciesMs,
    clockTickSeconds: TICK_SECONDS,
  };
}
