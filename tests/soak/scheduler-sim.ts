import { join } from 'node:path';

import {
  computeFairShareDebts,
  selectNextQueuedJob,
  sortQueueJobs,
} from '../../packages/db/src/index.js';
import type { JobPool } from '../../packages/db/src/index.js';
import { computeQueueEtas, systemDiskSpace } from '../../packages/server/src/index.js';

import { httpRequest, postAsOperator, parseHttpEnvelope } from './http-client.js';
import type { SoakEventStream } from './event-stream.js';
import {
  applyOperatorSetup,
  executeOperatorAction,
  operatorSetupPayload,
  sampleHealthOverHttp,
} from './operator-drill.js';
import type { OperatorScenarioState, PlannedOperatorAction } from './operator-drill.js';
import { readPeakRssMb, runJobChild, SoakWorkerProcess } from './process-memory.js';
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
import type { SoakServerProcess } from './server-process.js';
import { SOAK_CONSTANTS } from './types.js';
import type {
  SoakBlockedCandidate,
  SoakClaimObservation,
  SoakJobObservation,
  SoakKillObservation,
  SoakMemorySample,
  SoakObservation,
  SoakProjectObservation,
  SoakUrgentCheck,
} from './types.js';

/**
 * Deterministic 24-hour logical-clock soak run with real side effects:
 * a real child server process serves HTTP operator actions, typed SSE
 * reconnects and disk-admission probes; a real worker child process and
 * per-job child processes are measured for kernel peak RSS; and every
 * job output writes real bytes while `statfs` samples free space. The
 * pure scheduling rules remain the shipped helpers, with fair-share slot
 * accounting matching the SQL window exactly.
 */

/** Pressure duration checkpoint used for disk and API probes, in ticks. */
const PROBE_INTERVAL_TICKS = 60;
/** Disk admission probe interval, in ticks. */
const ADMISSION_PROBE_INTERVAL_TICKS = 180;

/**
 * Collects one complete soak observation from the prepared scenario
 * state, real server and worker child processes, and the real SSE client.
 *
 * @param input - Prepared scenario state, child processes, event stream and work folder.
 * @returns The complete observation ready for the evaluator.
 */
export async function collectSoakObservationFromDrill(input: {
  drill: OperatorScenarioState;
  startIso: string;
  server: SoakServerProcess;
  eventStream: SoakEventStream;
  workDir: string;
}): Promise<SoakObservation> {
  const { drill, startIso, server, eventStream, workDir } = input;
  const originMs = Date.parse(startIso);
  const setup = buildScenarioJobs(drill);
  const { projects, edits, jobs } = setup;
  const kills: SoakKillObservation[] = [];
  const claims: SoakClaimObservation[] = [];
  const blockedCandidates: SoakBlockedCandidate[] = [];
  const urgentChecks: SoakUrgentCheck[] = [];
  const apiLatenciesMs: number[] = [];
  const blockedCandidateLogged = new Set<string>();
  const killedJobIds = new Set<string>();
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const diskProvider = systemDiskSpace(workDir);
  const initialFreeBytes = await diskProvider.freeBytes();
  let minFreeBytes = initialFreeBytes;
  let diskSamples = 1;
  let outputsWrittenBytes = 0;
  let admissionChecks = 0;
  let admissionRefusals = 0;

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
  let pressureTicks = 0;
  let serverRestarts = 0;
  let restarted = false;

  const pendingActions: PlannedOperatorAction[] = [...drill.actions].sort(
    (left, right) => left.atHour - right.atHour,
  );
  const workerProcess = new SoakWorkerProcess();
  const workerPid = await workerProcess.start();
  const seededSampleJob = jobs[0];
  const progressProjectId = projects[0]?.id ?? jobById.values().next().value?.projectId ?? '';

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

  /**
   * Runs the one real server-process restart, rebuilds in-memory app
   * state through setup, and reconnects SSE with `Last-Event-ID` against
   * the persistent event log. Events published after disconnect must all
   * replay; a failed replay is reported as missed events/resync.
   */
  const restartServerProcess = async (): Promise<void> => {
    const baseline = await eventStream.disconnect();
    const gapEvent = {
      type: 'progress',
      job: seededSampleJob?.id ?? 'soak-gap-job',
      edit: seededSampleJob?.editId ?? 'soak-gap-edit',
      node: 'gap-node',
      stage: 'running',
      unit: 'frames',
    };
    const gapSeq = await server.publishProgress(progressProjectId, gapEvent);
    eventStream.notePublished(gapSeq);
    const pids = await server.restart();
    serverRestarts += 1;
    eventStream.setRestartVerified(pids.before > 0 && pids.after > 0 && pids.before !== pids.after);
    const nextSetup = await server.setup(operatorSetupPayload());
    await applyOperatorSetup(drill, server.baseUrl, nextSetup);
    const nextSeq = await server.publishProgress(progressProjectId, {
      ...gapEvent,
      node: 'gap-node-after-restart',
    });
    eventStream.notePublished(nextSeq);
    const latestSeq = await server.latestEventSeq();
    await eventStream.reconnect(baseline, latestSeq);
  };

  /**
   * Executes due operator actions and periodic real HTTP probes for this
   * tick, keeping all API latency samples inside the soak window.
   *
   * @param tick - Logical tick index.
   * @param current - Logical seconds.
   */
  const runScheduledTraffic = async (tick: number, current: number): Promise<void> => {
    const currentHour = current / 3600;
    while (pendingActions.length > 0 && (pendingActions[0]?.atHour ?? Infinity) <= currentHour) {
      const action = pendingActions.shift();
      if (action === undefined) {
        break;
      }
      await executeOperatorAction({
        baseUrl: server.baseUrl,
        state: drill,
        action,
        currentHour,
        latencies: apiLatenciesMs,
      });
    }
    if (tick > 0 && tick % PROBE_INTERVAL_TICKS === 0) {
      minFreeBytes = Math.min(minFreeBytes, await diskProvider.freeBytes());
      diskSamples += 1;
    }
    const owner = drill.operators[0];
    const ownerSession = owner === undefined ? undefined : drill.sessions.get(owner.id);
    if (ownerSession === undefined) {
      return;
    }
    if (tick > 0 && tick % 180 === 0) {
      await sampleHealthOverHttp(server.baseUrl, ownerSession, apiLatenciesMs);
    }
    if (tick > 0 && tick % ADMISSION_PROBE_INTERVAL_TICKS === 0) {
      const edit = drill.edits[tick % Math.max(drill.edits.length, 1)];
      if (edit !== undefined) {
        const small = await postAsOperator(server.baseUrl, ownerSession, '/api/uploads', {
          editId: edit.id,
          bytesExpected: 4096,
        });
        if (small.envelope.ok) {
          admissionChecks += 1;
          apiLatenciesMs.push(small.latencyMs);
        }
        const freeNow = await diskProvider.freeBytes();
        const oversized = await httpRequest(server.baseUrl, 'POST', '/api/uploads', {
          session: ownerSession,
          payload: {
            editId: edit.id,
            bytesExpected: freeNow - SOAK_CONSTANTS.diskReserveBytes + 1,
          },
        });
        if (oversized.statusCode === 507) {
          const envelope = parseHttpEnvelope(oversized.bodyText);
          if (envelope.findings?.some((finding) => finding.code === 'CR-E9613') === true) {
            admissionChecks += 1;
            admissionRefusals += 1;
          }
        }
        apiLatenciesMs.push(oversized.latencyMs);
      }
    }
  };

  try {
    let claimCounter = 0;
    const tickCount = Math.floor(durationSeconds / TICK_SECONDS) + 1;
    for (let tick = 0; tick < tickCount; tick += 1) {
      const current = tick * TICK_SECONDS;
      const now = new Date(originMs + current * 1000);
      if (current === restartSeconds && !restarted) {
        restarted = true;
        await restartServerProcess();
      }
      expireDeadLeases(current);
      const debtsByPool = refreshEtas(current);
      const pressureBlocked = current >= pressureStartSeconds && current < pressureEndSeconds;
      if (pressureBlocked) {
        pressureTicks += 1;
      }
      await runScheduledTraffic(tick, current);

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
        const seq = await server.publishJob(chosen.projectId, {
          type: 'job',
          job: chosen.id,
          edit: chosen.editId,
          pool: chosen.pool,
          state: 'leased',
        });
        eventStream.notePublished(seq);
      }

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
          const outputPath = join(workDir, 'outputs', `${job.id}.bin`);
          const child = await runJobChild({
            outputPath,
            bytes: Math.max(1024, Math.min(16_384, job.memoryCapMb)),
            capMb: job.memoryCapMb,
          });
          job.peakMb = child.peakMb;
          outputsWrittenBytes += child.bytesWritten;
          const seq = await server.publishJob(job.projectId, {
            type: 'job',
            job: job.id,
            edit: job.editId,
            pool: job.pool,
            state: 'done',
          });
          eventStream.notePublished(seq);
        }
      }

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

      // Keep the live SSE stream exercised between restart checkpoints.
      if (tick > 0 && tick % 720 === 0) {
        const sampleJob =
          jobs.find((job) => job.state === 'leased') ??
          jobs.find((job) => job.state === 'queued') ??
          jobs[0];
        if (sampleJob !== undefined) {
          const seq = await server.publishProgress(sampleJob.projectId, {
            type: 'progress',
            job: sampleJob.id,
            edit: sampleJob.editId,
            node: sampleJob.nodeIds[0] ?? 'n1',
            stage: 'running',
            unit: 'frames',
          });
          eventStream.notePublished(seq);
          await eventStream.waitForSeq(seq, 250);
        }
      }
    }

    minFreeBytes = Math.min(minFreeBytes, await diskProvider.freeBytes());
    diskSamples += 1;
    const serverPeakMb = readPeakRssMb(server.pid);
    const workerPeakMb = readPeakRssMb(workerPid);
    const eventStreamObservation = await eventStream.finish();
    const memorySamples: SoakMemorySample[] = [
      {
        processId: `server-${String(server.pid)}`,
        role: 'server',
        capMb: SOAK_CONSTANTS.serverCapMb,
        peakMb: serverPeakMb,
      },
      {
        processId: `worker-${String(workerPid)}`,
        role: 'worker',
        capMb: SOAK_CONSTANTS.workerCapMb,
        peakMb: workerPeakMb,
      },
      ...jobs.map((job, index) => ({
        processId: `job-${job.id}-${String(index)}`,
        role: 'child' as const,
        capMb: job.memoryCapMb,
        peakMb: job.peakMb,
      })),
    ];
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
      pressureSeconds: pressureTicks * TICK_SECONDS,
      pressureTicks,
      serverRestarts,
      projects: projectObservations,
      operators: drill.operators,
      edits,
      drafts: drill.drafts,
      jobs: observationJobs,
      kills,
      claims,
      blockedCandidates,
      urgentChecks,
      memorySamples,
      disk: {
        initialFreeBytes,
        minFreeBytes,
        reserveBytes: SOAK_CONSTANTS.diskReserveBytes,
        outputsWrittenBytes,
        samples: diskSamples,
        admissionChecks,
        admissionRefusals,
      },
      eventStream: eventStreamObservation,
      apiLatenciesMs,
      apiMeasurement: 'during-soak',
      clockTickSeconds: TICK_SECONDS,
    };
  } finally {
    await workerProcess.stop();
  }
}
