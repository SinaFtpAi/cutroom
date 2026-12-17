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

  // 2. Pressure backoff: pressure time comes from observed ticks, both
  // blocked candidate kinds exist, claims during pressure are foreground
  // non-heavy work, and no forbidden claim lands while pressure is on.
  const observedPressureSeconds = observation.pressureTicks * observation.clockTickSeconds;
  const pressureClaims = observation.claims.filter((claim) => claim.pressureBlocked);
  const pressureViolations = pressureClaims.filter(
    (claim) => claim.pool === 'heavy' || claim.background,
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
      observedPressureSeconds >= SOAK_CONSTANTS.pressureHours * 3600 &&
        pressureClaims.length > 0 &&
        pressureViolations.length === 0 &&
        blockedHeavy > 0 &&
        blockedBackground > 0,
      `${String(observedPressureSeconds)} s pressure observed over ${String(observation.pressureTicks)} ticks, ${String(pressureClaims.length)} allowed foreground claims, ${String(pressureViolations.length)} forbidden claims, ${String(blockedHeavy)} heavy and ${String(blockedBackground)} background candidates held back.`,
      {
        pressureSeconds: observedPressureSeconds,
        pressureTicks: observation.pressureTicks,
        pressureClaims: pressureClaims.length,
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

  // 4. Memory caps: real server, worker and child-process peaks stay
  // under their caps; all three roles must have at least one sample.
  const memoryViolations = observation.memorySamples.filter(
    (sample) => sample.peakMb > sample.capMb,
  );
  const memoryRoles = new Set(observation.memorySamples.map((sample) => sample.role));
  const maxPeakMb = observation.memorySamples.reduce(
    (maximum, sample) => Math.max(maximum, sample.peakMb),
    0,
  );
  checks.push(
    check(
      'memory-caps',
      'No process over its memory cap',
      observation.memorySamples.length > 0 &&
        memoryRoles.has('server') &&
        memoryRoles.has('worker') &&
        memoryRoles.has('child') &&
        memoryViolations.length === 0,
      `${String(observation.memorySamples.length)} real process samples across ${String(memoryRoles.size)} roles, ${String(memoryViolations.length)} over cap, highest peak ${String(maxPeakMb)} MB.`,
      {
        samples: observation.memorySamples.length,
        roles: memoryRoles.size,
        overCap: memoryViolations.length,
        maxPeakMb,
      },
    ),
  );

  // 5. Disk reserve: real sampled free space never crossed the configured
  // reserve, real output bytes were written, and the server's admission
  // path both admitted work and refused an oversized request.
  const disk = observation.disk;
  checks.push(
    check(
      'disk-reserve',
      'Disk reserve never crossed',
      disk.samples > 0 &&
        disk.initialFreeBytes >= disk.reserveBytes &&
        disk.minFreeBytes >= disk.reserveBytes &&
        disk.outputsWrittenBytes > 0 &&
        disk.admissionChecks > 0 &&
        disk.admissionRefusals > 0,
      `${String(disk.samples)} free-space samples, minimum free ${String(disk.minFreeBytes)} bytes against reserve ${String(disk.reserveBytes)} bytes after ${String(disk.outputsWrittenBytes)} output bytes, ${String(disk.admissionChecks)} admissions checked and ${String(disk.admissionRefusals)} refused.`,
      {
        samples: disk.samples,
        minFreeBytes: disk.minFreeBytes,
        reserveBytes: disk.reserveBytes,
        outputsWrittenBytes: disk.outputsWrittenBytes,
        admissionChecks: disk.admissionChecks,
        admissionRefusals: disk.admissionRefusals,
      },
    ),
  );

  // 6. Fair share: every equal-priority project group (two or more
  // projects) stays within 20% of its own mean slot-time.
  const groups = new Map<string, typeof observation.projects>();
  for (const project of observation.projects) {
    const group = groups.get(project.priority) ?? [];
    group.push(project);
    groups.set(project.priority, group);
  }
  const fairGroups = [...groups.values()].filter((group) => group.length >= 2);
  let fairProjects = 0;
  let fairTotal = 0;
  let maxDeviation = 0;
  const groupEvidence: string[] = [];
  let fairGroupsPass = fairGroups.length > 0;
  for (const group of fairGroups) {
    const total = group.reduce((sum, project) => sum + project.slotSeconds, 0);
    const mean = total / group.length;
    const deviation =
      mean === 0
        ? 1
        : Math.max(...group.map((project) => Math.abs(project.slotSeconds - mean) / mean));
    fairProjects += group.length;
    fairTotal += total;
    maxDeviation = Math.max(maxDeviation, deviation);
    if (total <= 0 || deviation > SOAK_CONSTANTS.fairShareTolerance) {
      fairGroupsPass = false;
    }
    groupEvidence.push(
      `${group[0]?.priority ?? 'unknown'}: ${group.map((project) => `${project.name}=${String(project.slotSeconds)}s`).join(', ')} (${(deviation * 100).toFixed(1)}%)`,
    );
  }
  checks.push(
    check(
      'fair-share',
      'Equal-priority projects share slot-time within 20 percent',
      fairGroupsPass,
      `${String(fairGroups.length)} equal-priority groups, ${String(fairProjects)} projects: ${groupEvidence.join('; ')}; max deviation ${(maxDeviation * 100).toFixed(1)}%.`,
      {
        groups: fairGroups.length,
        projects: fairProjects,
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
        stream.restartProcessVerified &&
        stream.disconnects >= 1 &&
        stream.reconnects === stream.disconnects &&
        stream.missedEvents === 0 &&
        stream.resyncs === 0 &&
        stream.replayedEvents > 0,
      `${String(stream.disconnects)} disconnects, ${String(stream.reconnects)} reconnects, ${String(stream.replayedEvents)} replayed, ${String(stream.missedEvents)} missed, ${String(stream.resyncs)} resyncs, ${String(observation.serverRestarts)} server restart.`,
      {
        serverRestarts: observation.serverRestarts,
        restartProcessVerified: stream.restartProcessVerified,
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
      observation.apiMeasurement === 'during-soak' &&
        observation.apiLatenciesMs.length > 0 &&
        latencyP95 <= SOAK_CONSTANTS.apiP95LimitMs,
      `${String(observation.apiLatenciesMs.length)} ${observation.apiMeasurement} API requests, p95 ${latencyP95.toFixed(2)} ms (limit ${String(SOAK_CONSTANTS.apiP95LimitMs)} ms).`,
      {
        duringSoak: observation.apiMeasurement === 'during-soak',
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
    drafts: observation.drafts.length,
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
