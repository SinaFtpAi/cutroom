import { describe, expect, it } from 'vitest';

import {
  SOAK_ROW_CHECK_IDS,
  collectLocalSoakObservation,
  evaluateSoakReport,
  renderSoakMarkdown,
} from '../../tests/soak/index.js';
import type { SoakObservation } from '../../tests/soak/index.js';

/**
 * Copies one observation so a test can break one field without changing
 * the shared baseline collected by another test.
 *
 * @param observation - The observation to copy.
 * @returns A deep copy.
 */
function cloneObservation(observation: SoakObservation): SoakObservation {
  return structuredClone(observation);
}

/**
 * Finds one check result by id.
 *
 * @param report - The evaluated report.
 * @param id - Check id to find.
 * @returns The matching check.
 */
function checkById(
  report: ReturnType<typeof evaluateSoakReport>,
  id: (typeof SOAK_ROW_CHECK_IDS)[number],
): ReturnType<typeof evaluateSoakReport>['checks'][number] {
  const found = report.checks.find((check) => check.id === id);
  if (found === undefined) {
    throw new Error(`missing soak check ${id}`);
  }
  return found;
}

describe('soak harness (P14.04)', () => {
  let baselineReady: Promise<SoakObservation> | null = null;

  const getBaseline = async (): Promise<SoakObservation> => {
    baselineReady ??= collectLocalSoakObservation();
    return await baselineReady;
  };

  it('runs the accelerated 24-hour scenario and passes every row S check', async () => {
    const observation = await getBaseline();
    const report = evaluateSoakReport(observation);

    expect(report.checks.map((check) => check.id)).toEqual([...SOAK_ROW_CHECK_IDS]);
    expect(
      report.checks.every((check) => check.pass),
      JSON.stringify(report.checks, null, 2),
    ).toBe(true);
    expect(observation.projects).toHaveLength(3);
    expect(observation.operators).toHaveLength(5);
    expect(observation.edits).toHaveLength(20);
    expect(observation.simulatedHours).toBe(24);
    expect(observation.pressureSeconds).toBe(2 * 60 * 60);
    expect(observation.kills).toHaveLength(12);
    expect(observation.serverRestarts).toBe(1);
    expect(observation.eventStream.disconnects).toBeGreaterThanOrEqual(1);
    expect(observation.eventStream.reconnects).toBe(observation.eventStream.disconnects);
    expect(observation.jobs.length).toBeGreaterThan(100);
    expect(observation.jobs.some((job) => job.background)).toBe(true);
    expect(observation.jobs.some((job) => job.pool === 'heavy')).toBe(true);
    expect(observation.jobs.some((job) => job.kind === 'transcribe')).toBe(true);
    expect(observation.kills.some((kill) => kill.jobId !== null)).toBe(true);
    for (const operator of observation.operators) {
      const kinds = new Set(operator.actions.map((action) => action.kind));
      expect(kinds).toEqual(new Set(['hold', 'note', 'direct-change', 'approve']));
      expect(operator.actions.every((action) => action.atHour >= 0 && action.atHour < 24)).toBe(
        true,
      );
    }
    expect(observation.apiLatenciesMs.length).toBeGreaterThan(0);
    expect(renderSoakMarkdown(report)).toContain('P14.04 soak');
  }, 60_000);

  it('fails the lost/duplicated job check when a job is incomplete or completes twice', async () => {
    const observation = cloneObservation(await getBaseline());
    const first = observation.jobs[0];
    if (first === undefined) {
      throw new Error('baseline has no jobs');
    }
    first.completions = 2;
    expect(checkById(evaluateSoakReport(observation), 'no-job-lost-or-run-twice').pass).toBe(false);

    const second = cloneObservation(await getBaseline());
    const unfinished = second.jobs.find((job) => job.state === 'done');
    if (unfinished === undefined) {
      throw new Error('baseline has no done job');
    }
    unfinished.state = 'queued';
    expect(checkById(evaluateSoakReport(second), 'no-job-lost-or-run-twice').pass).toBe(false);
  });

  it('fails the pressure check when a heavy or background job claimed while blocked', async () => {
    const observation = cloneObservation(await getBaseline());
    observation.claims.push({
      atHour: 6.5,
      pool: 'heavy',
      background: false,
      pressureBlocked: true,
      workerId: 'worker-heavy-1',
      jobId: 'bad-heavy-claim',
    });
    expect(checkById(evaluateSoakReport(observation), 'pressure-backoff').pass).toBe(false);

    const background = cloneObservation(await getBaseline());
    background.claims.push({
      atHour: 6.5,
      pool: 'light',
      background: true,
      pressureBlocked: true,
      workerId: 'worker-light-1',
      jobId: 'bad-background-claim',
    });
    expect(checkById(evaluateSoakReport(background), 'pressure-backoff').pass).toBe(false);
  });

  it('fails the resume check when a killed job redoes a finished node', async () => {
    const observation = cloneObservation(await getBaseline());
    const killed = observation.jobs.find((job) => job.killed);
    if (killed === undefined) {
      throw new Error('baseline has no killed job');
    }
    const repeated = killed.nodeIds[0];
    if (repeated === undefined) {
      throw new Error('killed job has no nodes');
    }
    killed.nodeExecutions = [...killed.nodeExecutions, repeated];
    expect(checkById(evaluateSoakReport(observation), 'killed-worker-resume').pass).toBe(false);
  });

  it('fails the memory, disk, fairness and urgent checks on their violations', async () => {
    const memory = cloneObservation(await getBaseline());
    memory.memorySamples.push({ processId: 'process-over', capMb: 512, peakMb: 513 });
    expect(checkById(evaluateSoakReport(memory), 'memory-caps').pass).toBe(false);

    const disk = cloneObservation(await getBaseline());
    disk.disk.minFreeBytes = disk.disk.reserveBytes - 1;
    expect(checkById(evaluateSoakReport(disk), 'disk-reserve').pass).toBe(false);

    const fairness = cloneObservation(await getBaseline());
    const firstProject = fairness.projects[0];
    if (firstProject === undefined) {
      throw new Error('baseline has no projects');
    }
    firstProject.slotSeconds *= 2;
    expect(checkById(evaluateSoakReport(fairness), 'fair-share').pass).toBe(false);

    const urgent = cloneObservation(await getBaseline());
    urgent.urgentChecks.push({
      atHour: 1,
      pool: 'heavy',
      urgentWaiting: true,
      maxWaitingPriority: 3,
      claimedPriority: 1,
    });
    expect(checkById(evaluateSoakReport(urgent), 'urgent-next').pass).toBe(false);
  });

  it('fails the ETA check when too many jobs miss the 25 percent window', async () => {
    const observation = cloneObservation(await getBaseline());
    for (const job of observation.jobs) {
      job.etaSeconds = Math.max(1, (job.startedAtSeconds - job.createdAtSeconds) * 10 + 600);
    }
    expect(checkById(evaluateSoakReport(observation), 'eta-accuracy').pass).toBe(false);
  });

  it('fails the event reconnect and API latency checks on their violations', async () => {
    const reconnect = cloneObservation(await getBaseline());
    reconnect.eventStream.missedEvents = 1;
    expect(checkById(evaluateSoakReport(reconnect), 'event-stream-reconnect').pass).toBe(false);

    const latency = cloneObservation(await getBaseline());
    for (let index = 0; index < 10; index += 1) {
      latency.apiLatenciesMs.push(500);
    }
    expect(checkById(evaluateSoakReport(latency), 'api-p95').pass).toBe(false);
  });

  it('renders every row S check and its numbers into the review markdown', async () => {
    const report = evaluateSoakReport(await getBaseline());
    const markdown = renderSoakMarkdown(report);
    expect(markdown).toContain('# P14.04 soak test');
    for (const id of SOAK_ROW_CHECK_IDS) {
      expect(markdown).toContain(id);
    }
    expect(markdown).toContain('p95');
    expect(markdown).toContain('killed');
  });

  it('keeps the evaluate function pure (same input gives the same verdict)', async () => {
    const observation = cloneObservation(await getBaseline());
    const first = evaluateSoakReport(observation);
    const second = evaluateSoakReport(observation);
    expect(second).toEqual(first);
  });
});
