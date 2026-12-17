import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  SOAK_ROW_CHECK_IDS,
  collectLocalSoakObservation,
  evaluateSoakReport,
  renderSoakMarkdown,
  runEventStreamRestartProbe,
} from '../../tests/soak/index.js';
import {
  STAGING_PASSWORD,
  buildStagingSetupPayload,
  buildStagingSoakResult,
  planStagingJobs,
  renderStagingMarkdown,
  stagingConfigFromEnv,
} from '../../tests/soak/staging.js';
import { httpRequest, loginOperator } from '../../tests/soak/http-client.js';
import { SoakServerProcess } from '../../tests/soak/server-process.js';
import { makeSimJob, rollingSlotSeconds, slotSecondsFromRuns } from '../../tests/soak/scenario.js';
import type { SoakObservation } from '../../tests/soak/index.js';
import type { SoakSetupResult } from '../../tests/soak/protocol.js';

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
    expect(observation.apiMeasurement).toBe('during-soak');
    expect(observation.pressureTicks).toBeGreaterThan(0);
    expect(observation.pressureSeconds).toBe(
      observation.pressureTicks * observation.clockTickSeconds,
    );
    expect(observation.disk.samples).toBeGreaterThan(0);
    expect(observation.disk.admissionChecks).toBeGreaterThan(0);
    expect(observation.disk.admissionRefusals).toBeGreaterThan(0);
    expect(observation.disk.outputsWrittenBytes).toBeGreaterThan(0);
    expect(observation.drafts).toHaveLength(20);
    expect(observation.drafts.every((draft) => draft.adapter === 'fake')).toBe(true);
    expect(observation.memorySamples.some((sample) => sample.role === 'server')).toBe(true);
    expect(observation.memorySamples.some((sample) => sample.role === 'worker')).toBe(true);
    expect(observation.memorySamples.filter((sample) => sample.role === 'child').length).toBe(
      observation.jobs.length,
    );
    expect(observation.eventStream.restartProcessVerified).toBe(true);
    const executedHours = new Set<number>();
    let delayedActions = 0;
    for (const operator of observation.operators) {
      for (const action of operator.actions) {
        expect(action.executedAtHour).toBeGreaterThanOrEqual(action.atHour);
        expect(action.executedAtHour).toBeLessThan(action.atHour + 0.1);
        executedHours.add(Math.floor(action.executedAtHour));
        if (action.delayMs > 0) {
          delayedActions += 1;
        }
      }
    }
    expect(executedHours.size).toBeGreaterThanOrEqual(10);
    expect(delayedActions).toBe(80);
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

    const vacuous = cloneObservation(await getBaseline());
    vacuous.claims = vacuous.claims
      .filter((claim) => !claim.pressureBlocked)
      .concat(
        vacuous.claims
          .filter((claim) => claim.pressureBlocked)
          .map((claim) => ({ ...claim, pressureBlocked: false })),
      );
    expect(checkById(evaluateSoakReport(vacuous), 'pressure-backoff').pass).toBe(false);

    const noCandidates = cloneObservation(await getBaseline());
    noCandidates.blockedCandidates = [];
    expect(checkById(evaluateSoakReport(noCandidates), 'pressure-backoff').pass).toBe(false);

    const noTicks = cloneObservation(await getBaseline());
    noTicks.pressureTicks = 0;
    expect(checkById(evaluateSoakReport(noTicks), 'pressure-backoff').pass).toBe(false);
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
    memory.memorySamples.push({
      processId: 'process-over',
      role: 'child',
      capMb: 512,
      peakMb: 513,
    });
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

    const secondGroup = cloneObservation(await getBaseline());
    secondGroup.projects.push(
      {
        id: 'high-a',
        name: 'High A',
        priority: 'high',
        edits: 1,
        slotSeconds: 1000,
      },
      {
        id: 'high-b',
        name: 'High B',
        priority: 'high',
        edits: 1,
        slotSeconds: 4000,
      },
    );
    expect(checkById(evaluateSoakReport(secondGroup), 'fair-share').pass).toBe(false);

    const missingRoles = cloneObservation(await getBaseline());
    missingRoles.memorySamples = missingRoles.memorySamples.filter(
      (sample) => sample.role === 'child',
    );
    expect(checkById(evaluateSoakReport(missingRoles), 'memory-caps').pass).toBe(false);

    const noAdmission = cloneObservation(await getBaseline());
    noAdmission.disk.admissionRefusals = 0;
    expect(checkById(evaluateSoakReport(noAdmission), 'disk-reserve').pass).toBe(false);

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

    const unverified = cloneObservation(await getBaseline());
    unverified.eventStream.restartProcessVerified = false;
    expect(checkById(evaluateSoakReport(unverified), 'event-stream-reconnect').pass).toBe(false);

    const drillOnly = cloneObservation(await getBaseline());
    drillOnly.apiMeasurement = 'drill-only';
    expect(checkById(evaluateSoakReport(drillOnly), 'api-p95').pass).toBe(false);

    const latency = cloneObservation(await getBaseline());
    latency.apiLatenciesMs = latency.apiLatenciesMs.map(() => 500);
    expect(checkById(evaluateSoakReport(latency), 'api-p95').pass).toBe(false);
  });

  it('replays across a real server process restart and fails when the persistent log is lost', async () => {
    const persistentDir = await mkdtemp(join(tmpdir(), 'cutwright-soak-sse-'));
    const wipedDir = await mkdtemp(join(tmpdir(), 'cutwright-soak-sse-wiped-'));
    try {
      const kept = await runEventStreamRestartProbe({
        dataDir: persistentDir,
        eventLogPath: join(persistentDir, 'events.jsonl'),
      });
      expect(kept.disconnects).toBe(1);
      expect(kept.reconnects).toBe(1);
      expect(kept.restartProcessVerified).toBe(true);
      expect(kept.replayedEvents).toBeGreaterThan(0);
      expect(kept.missedEvents).toBe(0);
      expect(kept.resyncs).toBe(0);

      const wiped = await runEventStreamRestartProbe({
        dataDir: wipedDir,
        eventLogPath: join(wipedDir, 'events.jsonl'),
        wipePersistentLog: true,
      });
      expect(wiped.restartProcessVerified).toBe(true);
      expect(wiped.replayedEvents).toBe(0);
      expect(wiped.missedEvents + wiped.resyncs).toBeGreaterThan(0);
    } finally {
      await rm(persistentDir, { recursive: true, force: true });
      await rm(wipedDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses the staging runner unless explicitly confirmed on the staging VM', () => {
    expect(() =>
      stagingConfigFromEnv({
        NODE_ENV: 'test',
      }),
    ).toThrow(/CUTWRIGHT_SOAK_STAGING=1/u);
    expect(() =>
      stagingConfigFromEnv({
        CUTWRIGHT_SOAK_STAGING: '1',
      }),
    ).toThrow(/CUTWRIGHT_SOAK_FACTORY_CONFIG/u);
    const config = stagingConfigFromEnv({
      CUTWRIGHT_SOAK_STAGING: '1',
      CUTWRIGHT_SOAK_FACTORY_CONFIG: '/etc/cutwright/factory.yaml',
      CUTWRIGHT_DATABASE_URL: 'postgres://cutwright@127.0.0.1:1/cutwright',
      CUTWRIGHT_SOAK_HOURS: '24',
    });
    expect(config.durationHours).toBe(24);
    expect(config.stagingConfirmed).toBe(true);
  });

  it('creates staging stations and fake drafts through the server station service', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cutwright-soak-staging-setup-'));
    const editDir = join(dir, 'fixture-edit');
    await mkdir(editDir, { recursive: true });
    await writeFile(
      join(editDir, 'edit.yaml'),
      [
        'version: 1',
        'kind: reel',
        'preset: demo-en/reel',
        'title: Staging fixture edit',
        'sources:',
        '  - id: A',
        '    path: footage/host.mp4',
        'script: script.yaml',
        'takes:',
        '  from: auto',
        'segments:',
        '  - id: L01',
        '    source: A',
        '    in: 0.0',
        '    out: 2.4',
        'export:',
        '  - reel',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(join(editDir, 'script.yaml'), 'scenes: []\n', 'utf8');
    const payload = buildStagingSetupPayload([editDir]);
    expect(payload.projects).toHaveLength(3);
    expect(payload.operatorNames).toHaveLength(5);
    expect(payload.edits).toHaveLength(1);
    expect(payload.edits[0]?.kind).toBe('reel');
    expect(payload.edits[0]?.sourceEditDir).toBe(editDir);
    expect(payload.password).toBe(STAGING_PASSWORD);
    const server = new SoakServerProcess({
      dataDir: join(dir, 'server'),
      eventLogPath: join(dir, 'events.jsonl'),
    });
    await server.start();
    try {
      const setup = await server.setup(payload);
      expect(setup.operators).toHaveLength(5);
      expect(setup.projects).toHaveLength(3);
      expect(setup.edits).toHaveLength(1);
      expect(setup.drafts).toHaveLength(1);
      expect(setup.drafts[0]?.adapter).toBe('fake');
      expect(setup.drafts[0]?.stationsQueued).toBe(7);
      // The local soak password is not the staging password, so default login fails.
      await expect(loginOperator(server.baseUrl, 'operator-1')).rejects.toThrow(
        /operator login failed/u,
      );
      const session = await loginOperator(server.baseUrl, 'operator-1', STAGING_PASSWORD);
      const edit = setup.edits[0];
      if (edit === undefined) {
        throw new Error('staging setup created no edit');
      }
      const stations = await httpRequest(server.baseUrl, 'GET', `/api/edits/${edit.id}/stations`, {
        session,
      });
      expect(stations.statusCode).toBe(200);
      const parsed = JSON.parse(stations.bodyText) as {
        result?: { stations?: { name?: string; state?: string }[] };
      };
      expect(parsed.result?.stations).toHaveLength(7);
      expect(parsed.result?.stations?.[0]?.name).toBe('script');
      expect(parsed.result?.stations?.[0]?.state).toBe('awaiting-approval');
    } finally {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('replays SSE events across a real restart with the staging password', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cutwright-soak-sse-staging-'));
    try {
      const observation = await runEventStreamRestartProbe({
        dataDir: join(dir, 'server'),
        eventLogPath: join(dir, 'events.jsonl'),
        password: STAGING_PASSWORD,
      });
      expect(observation.disconnects).toBe(1);
      expect(observation.reconnects).toBe(1);
      expect(observation.restartProcessVerified).toBe(true);
      expect(observation.replayedEvents).toBeGreaterThan(0);
      expect(observation.missedEvents).toBe(0);
      expect(observation.resyncs).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('plans every fixture edit through queue jobs and evaluates staged media coverage', async () => {
    const fixtureDirs = Array.from({ length: 20 }, (_value, index) =>
      join('/tmp', `staging-edit-${String(index + 1)}`),
    );
    const payload = buildStagingSetupPayload(fixtureDirs);
    const setup: SoakSetupResult = {
      operators: payload.operatorNames.map((name, index) => ({
        id: `operator-${String(index + 1)}`,
        name,
      })),
      projects: payload.projects.map((project) => ({
        ...project,
        edits: payload.edits.filter((edit) => edit.projectId === project.id).length,
      })),
      edits: payload.edits.map((edit) => ({
        id: edit.id,
        projectId: edit.projectId,
        title: edit.title,
        stationId: `station-${edit.id}`,
        stationsQueued: 7,
      })),
      drafts: payload.edits.map((edit) => ({
        editId: edit.id,
        stationId: `station-${edit.id}`,
        station: 'script',
        adapter: 'fake',
        stationsQueued: 7,
      })),
    };
    const plans = planStagingJobs(setup, payload, 24);
    const runPlans = plans.filter((plan) => plan.kind === 'run');
    expect(runPlans).toHaveLength(20);
    expect(new Set(runPlans.map((plan) => plan.editId)).size).toBe(20);
    expect(plans.filter((plan) => plan.priority === 3)).toHaveLength(3);
    expect(plans.some((plan) => plan.background)).toBe(true);
    expect(plans.some((plan) => plan.pool === 'heavy' && !plan.background)).toBe(true);

    const observation = cloneObservation(await getBaseline());
    observation.environment = 'staging-vm';
    const mediaRuns = Array.from({ length: 24 }, (_value, index) => ({
      edit: `/fixture/edit-${String((index % 20) + 1).padStart(2, '0')}`,
      status: 0,
      peakMb: 64,
      seconds: 1.5,
    }));
    const extras = {
      workerKills: observation.kills.length,
      serverRestarts: observation.serverRestarts,
      mediaRuns,
      memory: observation.memorySamples.map((sample) => ({
        label: sample.processId,
        peakMb: sample.peakMb,
        capMb: sample.capMb,
      })),
      minFreeBytes: observation.disk.minFreeBytes,
      apiLatenciesMs: observation.apiLatenciesMs,
      drafts: 20,
      fakeDrafts: 20,
      completedAtIso: '2026-12-17T12:00:00.000Z',
    };
    const result = buildStagingSoakResult(observation, extras);
    expect(result.report).toEqual(evaluateSoakReport(observation));
    const markdown = renderStagingMarkdown(result);
    expect(markdown).toContain('# P14.04 soak test');
    expect(markdown).toContain('## Findings');
    expect(markdown).toContain('## Row S checks');
    expect(markdown).toContain('- Verdict: approve');
    expect(markdown).toContain('No findings.');
    for (const id of SOAK_ROW_CHECK_IDS) {
      expect(markdown).toContain(id);
    }
    expect(markdown).not.toContain('| FAIL |');

    const missingCoverage = buildStagingSoakResult(observation, {
      ...extras,
      mediaRuns: mediaRuns.filter((_run, index) => index !== 0).slice(0, 19),
    });
    const missingMarkdown = renderStagingMarkdown(missingCoverage);
    expect(missingMarkdown).toContain('- Verdict: changes');
    expect(missingMarkdown).toContain('media coverage');

    const failedCheckObservation = cloneObservation(observation);
    failedCheckObservation.disk.admissionRefusals = 0;
    const failedMarkdown = renderStagingMarkdown(
      buildStagingSoakResult(failedCheckObservation, extras),
    );
    expect(failedMarkdown).toContain('[blocker] disk-reserve');
    expect(failedMarkdown).toContain('| FAIL |');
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

/**
 * Waits for a spawned throwaway PostgreSQL container to accept connections.
 *
 * @param name - Container name.
 * @returns True when ready before the timeout.
 */
function waitForPostgres(name: string): boolean {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    // The image entrypoint starts a temporary init server on the Unix
    // socket before restarting on TCP; probe the final TCP server so the
    // schema write never races the bootstrap shutdown.
    const check = spawnSync(
      'docker',
      [
        'exec',
        '-e',
        'PGPASSWORD=soak',
        name,
        'psql',
        '-h',
        '127.0.0.1',
        '-U',
        'postgres',
        '-d',
        'soak',
        '-c',
        'select 1',
      ],
      {
        encoding: 'utf8',
      },
    );
    if (check.status === 0) {
      return true;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  return false;
}

describe('fair-share SQL differential (P14.04)', () => {
  const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

  it.skipIf(!dockerAvailable)(
    'matches projectSlotSeconds on real PostgreSQL run rows',
    () => {
      const container = `cutwright-soak-slot-${String(process.pid)}`;
      const started = spawnSync(
        'docker',
        [
          'run',
          '--rm',
          '-d',
          '--name',
          container,
          '-e',
          'POSTGRES_PASSWORD=soak',
          '-e',
          'POSTGRES_DB=soak',
          '-p',
          '127.0.0.1::5432',
          'postgres:17-alpine',
        ],
        { encoding: 'utf8' },
      );
      expect(started.status, started.stderr).toBe(0);
      try {
        expect(waitForPostgres(container)).toBe(true);
        const portResult = spawnSync('docker', ['port', container, '5432/tcp'], {
          encoding: 'utf8',
        });
        const mapped = /:(\d+)\s*$/mu.exec(portResult.stdout.trim());
        if (mapped?.[1] === undefined) {
          throw new Error(`could not read mapped postgres port: ${portResult.stdout}`);
        }
        const databaseUrl = `postgres://postgres:soak@127.0.0.1:${mapped[1]}/soak`;
        const nowIso = '2026-12-17T12:00:00.000Z';
        const schemaSql = `
          create table jobs (id text primary key, pool text not null, project_id text not null);
          create table runs (id text primary key, job_id text not null, started_at timestamptz not null, ended_at timestamptz);
          insert into jobs values ('j1','heavy','p1'),('j2','heavy','p1'),('j3','heavy','p2'),('j4','render','p3');
          insert into runs values
            ('r1','j1', '${nowIso}'::timestamptz - interval '2 hours', '${nowIso}'::timestamptz - interval '30 minutes'),
            ('r2','j2', '${nowIso}'::timestamptz - interval '30 minutes', '${nowIso}'::timestamptz - interval '10 minutes'),
            ('r3','j3', '${nowIso}'::timestamptz - interval '20 minutes', null),
            ('r4','j4', '${nowIso}'::timestamptz - interval '5 minutes', '${nowIso}'::timestamptz - interval '4 minutes');
        `;
        const applied = spawnSync(
          'docker',
          [
            'exec',
            '-i',
            container,
            'psql',
            '-U',
            'postgres',
            '-d',
            'soak',
            '-v',
            'ON_ERROR_STOP=1',
          ],
          { input: schemaSql, encoding: 'utf8' },
        );
        expect(applied.status, applied.stderr).toBe(0);

        const probe = spawnSync(
          process.execPath,
          [
            '--experimental-transform-types',
            '--no-warnings',
            'tests/soak/child-bootstrap.mjs',
            'slot-sql-probe.ts',
            databaseUrl,
            nowIso,
            'heavy',
          ],
          { cwd: join(process.cwd()), encoding: 'utf8' },
        );
        expect(probe.status, probe.stderr).toBe(0);
        const sqlSlots = JSON.parse(probe.stdout.trim()) as Record<string, number>;
        expect(sqlSlots).toEqual({ p1: 1200, p2: 1200 });

        const nowSeconds = Math.floor(Date.parse(nowIso) / 1000);
        const pureSlots = slotSecondsFromRuns(
          [
            {
              pool: 'heavy',
              projectId: 'p1',
              startedAtSeconds: nowSeconds - 7200,
              endedAtSeconds: nowSeconds - 1800,
            },
            {
              pool: 'heavy',
              projectId: 'p1',
              startedAtSeconds: nowSeconds - 1800,
              endedAtSeconds: nowSeconds - 600,
            },
            {
              pool: 'heavy',
              projectId: 'p2',
              startedAtSeconds: nowSeconds - 1200,
              endedAtSeconds: null,
            },
            {
              pool: 'render',
              projectId: 'p3',
              startedAtSeconds: nowSeconds - 300,
              endedAtSeconds: nowSeconds - 240,
            },
          ],
          'heavy',
          nowSeconds,
        );
        expect(Object.fromEntries(pureSlots)).toEqual(sqlSlots);

        const doneJob = makeSimJob({
          id: 'sim-done',
          projectId: 'p1',
          editId: 'edit-1',
          pool: 'heavy',
          kind: 'transcribe',
          stageName: 'transcribe',
          priority: 1,
          background: false,
          createdAtSeconds: nowSeconds - 1800,
          durationSeconds: 300,
          memoryCapMb: 512,
          outputMb: 1,
        });
        doneJob.state = 'done';
        doneJob.startedAtSeconds = nowSeconds - 1800;
        doneJob.finishedAtSeconds = nowSeconds - 600;
        const leasedJob = makeSimJob({
          id: 'sim-leased',
          projectId: 'p2',
          editId: 'edit-2',
          pool: 'heavy',
          kind: 'transcribe',
          stageName: 'transcribe',
          priority: 1,
          background: false,
          createdAtSeconds: nowSeconds - 1200,
          durationSeconds: 300,
          memoryCapMb: 512,
          outputMb: 1,
        });
        leasedJob.state = 'leased';
        leasedJob.startedAtSeconds = nowSeconds - 1200;
        const simulated = rollingSlotSeconds([doneJob, leasedJob], 'heavy', nowSeconds);
        expect(Object.fromEntries(simulated)).toEqual({ p1: 1200, p2: 1200 });
      } finally {
        spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
      }
    },
    60_000,
  );
});
