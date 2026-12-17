import { SOAK_CONSTANTS, SOAK_ROW_CHECK_IDS } from './types.js';
import type { SoakCheckId, SoakCheckResult, SoakObservation, SoakReport } from './types.js';

/**
 * Pure row S evaluator and markdown renderer for the P14.04 soak test
 * (`plan/testing.md` section 9). Keeping evaluation separate from the
 * scenario runner means every check can be proven to fail on a seeded
 * violation in a fast unit test, and a real staging run produces the same
 * review shape.
 */

/**
 * Calculates the nearest-rank p95 latency in milliseconds.
 *
 * @param values - Latency samples in milliseconds.
 * @returns The p95 value, or 0 when there are no samples.
 */
export function p95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index] ?? 0;
}

/**
 * Builds one check result with a readable evidence line.
 *
 * @param id - Check id.
 * @param label - Human label.
 * @param pass - Whether the check passed.
 * @param evidence - Measurements and failure counts.
 * @param numbers - Structured numbers for the report.
 * @returns The check result.
 */
function check(
  id: SoakCheckId,
  label: string,
  pass: boolean,
  evidence: string,
  numbers: Record<string, number | boolean>,
): SoakCheckResult {
  return { id, label, pass, evidence, numbers };
}

/**
 * Evaluates every row S check from one raw soak observation.
 *
 * @param observation - Raw scenario facts collected by the soak runner.
 * @returns The checks, scenario numbers and overall verdict.
 */
export function evaluateSoakReport(observation: SoakObservation): SoakReport {
  const checks: SoakCheckResult[] = [];

  // 1. No job lost or run twice: every job settled done once.
  const notDone = observation.jobs.filter((job) => job.state !== 'done');
  const duplicated = observation.jobs.filter((job) => job.completions !== 1);
  checks.push(
    check(
      'no-job-lost-or-run-twice',
      'No job lost or run twice',
      observation.jobs.length > 0 && notDone.length === 0 && duplicated.length === 0,
      `${String(observation.jobs.length)} jobs, ${String(notDone.length)} not done, ${String(duplicated.length)} with a wrong completion count.`,
      {
        totalJobs: observation.jobs.length,
        notDone: notDone.length,
        wrongCompletions: duplicated.length,
      },
    ),
  );

  // 2. Pressure backoff: no heavy or background claim while blocked.
  const pressureViolations = observation.claims.filter(
    (claim) => claim.pressureBlocked && (claim.pool === 'heavy' || claim.background),
  );
  const blockedHeavy = observation.blockedCandidates.filter(
    (candidate) => candidate.pool === 'heavy',
  ).length;
  const blockedBackground = observation.blockedCandidates.filter(
    (candidate) => candidate.background,
  ).length;
  checks.push(
    check(
      'pressure-backoff',
      'No heavy or background claim during pressure',
      observation.pressureSeconds >= SOAK_CONSTANTS.pressureHours * 3600 &&
        pressureViolations.length === 0,
      `${String(observation.pressureSeconds)} s pressure simulated, ${String(pressureViolations.length)} forbidden claims, ${String(blockedHeavy)} heavy and ${String(blockedBackground)} background candidates held back.`,
      {
        pressureSeconds: observation.pressureSeconds,
        forbiddenClaims: pressureViolations.length,
        blockedHeavyCandidates: blockedHeavy,
        blockedBackgroundCandidates: blockedBackground,
      },
    ),
  );

  // 3. Killed workers: every killed job resumed, each finished node ran once.
  const killedJobs = observation.jobs.filter((job) => job.killed);
  let duplicateNodeExecutions = 0;
  let missingNodeExecutions = 0;
  for (const job of killedJobs) {
    const counts = new Map<string, number>();
    for (const nodeId of job.nodeExecutions) {
      counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
    }
    for (const nodeId of job.nodeIds) {
      const count = counts.get(nodeId) ?? 0;
      if (count === 0) {
        missingNodeExecutions += 1;
      }
      if (count > 1) {
        duplicateNodeExecutions += count - 1;
      }
    }
  }
  const expectedKills = Math.floor(
    observation.simulatedHours / SOAK_CONSTANTS.workerKillIntervalHours,
  );
  const killedJobsDone = killedJobs.filter((job) => job.state === 'done').length;
  checks.push(
    check(
      'killed-worker-resume',
      'Every killed job resumed without redoing finished nodes',
      observation.kills.length >= expectedKills &&
        killedJobs.length > 0 &&
        killedJobsDone === killedJobs.length &&
        duplicateNodeExecutions === 0 &&
        missingNodeExecutions === 0,
      `${String(observation.kills.length)} worker kills (${String(expectedKills)} expected), ${String(killedJobs.length)} killed jobs, ${String(killedJobsDone)} done, ${String(duplicateNodeExecutions)} repeated nodes, ${String(missingNodeExecutions)} missing nodes.`,
      {
        kills: observation.kills.length,
        expectedKills,
        killedJobs: killedJobs.length,
        killedJobsDone,
        duplicateNodeExecutions,
        missingNodeExecutions,
      },
    ),
  );

  // 4. Memory caps: no measured process peak above its declared cap.
  const memoryViolations = observation.memorySamples.filter(
    (sample) => sample.peakMb > sample.capMb,
  );
  const maxPeakMb = observation.memorySamples.reduce(
    (maximum, sample) => Math.max(maximum, sample.peakMb),
    0,
  );
  checks.push(
    check(
      'memory-caps',
      'No process over its memory cap',
      observation.memorySamples.length > 0 && memoryViolations.length === 0,
      `${String(observation.memorySamples.length)} process samples, ${String(memoryViolations.length)} over cap, highest peak ${String(maxPeakMb)} MB.`,
      {
        samples: observation.memorySamples.length,
        overCap: memoryViolations.length,
        maxPeakMb,
      },
    ),
  );

  // 5. Disk reserve: free disk never crossed the configured reserve.
  checks.push(
    check(
      'disk-reserve',
      'Disk reserve never crossed',
      observation.disk.initialFreeBytes >= observation.disk.reserveBytes &&
        observation.disk.minFreeBytes >= observation.disk.reserveBytes,
      `minimum free ${String(observation.disk.minFreeBytes)} bytes against reserve ${String(observation.disk.reserveBytes)} bytes after ${String(observation.disk.outputsWrittenBytes)} output bytes.`,
      {
        minFreeBytes: observation.disk.minFreeBytes,
        reserveBytes: observation.disk.reserveBytes,
        outputsWrittenBytes: observation.disk.outputsWrittenBytes,
      },
    ),
  );

  // 6. Fair share: the largest equal-priority project group stays within 20%.
  const groups = new Map<string, typeof observation.projects>();
  for (const project of observation.projects) {
    const group = groups.get(project.priority) ?? [];
    group.push(project);
    groups.set(project.priority, group);
  }
  const fairGroup =
    [...groups.values()]
      .filter((group) => group.length >= 2)
      .sort((left, right) => right.length - left.length)[0] ?? [];
  const fairTotal = fairGroup.reduce((sum, project) => sum + project.slotSeconds, 0);
  const fairMean = fairGroup.length === 0 ? 0 : fairTotal / fairGroup.length;
  const maxDeviation =
    fairMean === 0
      ? 1
      : Math.max(
          ...fairGroup.map((project) => Math.abs(project.slotSeconds - fairMean) / fairMean),
        );
  checks.push(
    check(
      'fair-share',
      'Equal-priority projects share slot-time within 20 percent',
      fairGroup.length >= 2 && fairTotal > 0 && maxDeviation <= SOAK_CONSTANTS.fairShareTolerance,
      `${String(fairGroup.length)} equal-priority projects, slot-second shares ${fairGroup.map((project) => `${project.name}=${String(project.slotSeconds)}s`).join(', ')}, max deviation ${(maxDeviation * 100).toFixed(1)}%.`,
      {
        projects: fairGroup.length,
        totalSlotSeconds: fairTotal,
        maxDeviationFraction: Number(maxDeviation.toFixed(4)),
      },
    ),
  );

  // 7. Urgent work: every urgent job claimed ahead of lower-priority waiting work.
  const urgentViolations = observation.urgentChecks.filter(
    (sample) =>
      sample.urgentWaiting && sample.maxWaitingPriority === 3 && sample.claimedPriority < 3,
  );
  const urgentContention = observation.urgentChecks.filter(
    (sample) => sample.urgentWaiting && sample.maxWaitingPriority === 3,
  ).length;
  const urgentJobs = observation.jobs.filter((job) => job.priority === 3).length;
  checks.push(
    check(
      'urgent-next',
      'Every urgent job claimed next',
      urgentJobs > 0 && urgentContention > 0 && urgentViolations.length === 0,
      `${String(urgentJobs)} urgent jobs, ${String(urgentContention)} contested claims with urgent work waiting, ${String(urgentViolations.length)} violations.`,
      {
        urgentJobs,
        urgentContention,
        violations: urgentViolations.length,
      },
    ),
  );

  // 8. ETA: estimates within 25% of actual queue wait for at least 90% of jobs.
  const etaSamples = observation.jobs.filter(
    (job) => job.state === 'done' && job.startedAtSeconds >= job.createdAtSeconds,
  );
  let etaWithin = 0;
  for (const job of etaSamples) {
    const actualWait = job.startedAtSeconds - job.createdAtSeconds;
    if (job.etaSeconds === null) {
      continue;
    }
    const tolerance = Math.max(
      actualWait * SOAK_CONSTANTS.etaTolerance,
      observation.clockTickSeconds,
    );
    if (Math.abs(job.etaSeconds - actualWait) <= tolerance) {
      etaWithin += 1;
    }
  }
  const etaFraction = etaSamples.length === 0 ? 0 : etaWithin / etaSamples.length;
  checks.push(
    check(
      'eta-accuracy',
      'ETA within 25 percent for 90 percent of jobs',
      etaSamples.length > 0 && etaFraction >= SOAK_CONSTANTS.etaPassFraction,
      `${String(etaWithin)} of ${String(etaSamples.length)} jobs within 25 percent (${(etaFraction * 100).toFixed(1)}%).`,
      {
        samples: etaSamples.length,
        withinTolerance: etaWithin,
        fraction: Number(etaFraction.toFixed(4)),
      },
    ),
  );

  // 9. Event stream reconnect: every disconnect reconnected with no missed event.
  const stream = observation.eventStream;
  checks.push(
    check(
      'event-stream-reconnect',
      'Event streams reconnect',
      observation.serverRestarts >= SOAK_CONSTANTS.serverRestarts &&
        stream.disconnects >= 1 &&
        stream.reconnects === stream.disconnects &&
        stream.missedEvents === 0 &&
        stream.resyncs === 0 &&
        stream.replayedEvents > 0,
      `${String(stream.disconnects)} disconnects, ${String(stream.reconnects)} reconnects, ${String(stream.replayedEvents)} replayed, ${String(stream.missedEvents)} missed, ${String(stream.resyncs)} resyncs, ${String(observation.serverRestarts)} server restart.`,
      {
        serverRestarts: observation.serverRestarts,
        disconnects: stream.disconnects,
        reconnects: stream.reconnects,
        replayedEvents: stream.replayedEvents,
        missedEvents: stream.missedEvents,
        resyncs: stream.resyncs,
      },
    ),
  );

  // 10. API latency during the soak stays under the 300 ms p95 budget.
  const latencyP95 = p95(observation.apiLatenciesMs);
  checks.push(
    check(
      'api-p95',
      'API p95 under 300 ms during the soak',
      observation.apiLatenciesMs.length > 0 && latencyP95 <= SOAK_CONSTANTS.apiP95LimitMs,
      `${String(observation.apiLatenciesMs.length)} API requests, p95 ${latencyP95.toFixed(2)} ms (limit ${String(SOAK_CONSTANTS.apiP95LimitMs)} ms).`,
      {
        requests: observation.apiLatenciesMs.length,
        p95Ms: Number(latencyP95.toFixed(2)),
        limitMs: SOAK_CONSTANTS.apiP95LimitMs,
      },
    ),
  );

  const ordered = SOAK_ROW_CHECK_IDS.map((id) => {
    const found = checks.find((candidate) => candidate.id === id);
    if (found === undefined) {
      throw new Error(`soak check ${id} was not evaluated`);
    }
    return found;
  });
  const passed = ordered.every((result) => result.pass);
  const scenarioNumbers = {
    projects: observation.projects.length,
    operators: observation.operators.length,
    edits: observation.edits.length,
    jobs: observation.jobs.length,
    kills: observation.kills.length,
    serverRestarts: observation.serverRestarts,
    pressureSeconds: observation.pressureSeconds,
    operatorActions: observation.operators.reduce(
      (sum, operator) => sum + operator.actions.length,
      0,
    ),
  };
  return {
    observation,
    checks: ordered,
    passed,
    numbers: scenarioNumbers,
  };
}
