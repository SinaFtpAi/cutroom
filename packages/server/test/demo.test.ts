import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EditSchema, STATION_NAMES, loadYamlWithSchema } from '@cutwright/schema';
import type { Actor, StationName, StationState } from '@cutwright/schema';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildAgentJob,
  createFakeAdapter,
  createSandbox,
  disposeSandbox,
} from '../../agents/src/index.js';
import {
  InMemoryStationStore,
  createServerApp,
  demoKindFolder,
  draftStation,
  loadDemoSource,
  materializeDemoWorkspace,
  seedDemoInstance,
} from '../src/index.js';
import type {
  SeededDemo,
  ServerApp,
  StationAgentAttemptOutcome,
  StationAgentAttemptRequest,
  StationAgentRunRecord,
  StationDrafterPorts,
  StationTransitionRecord,
} from '../src/index.js';

/** Repository root, derived from this test file location (`packages/server/test/`). */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
/** Repository demo source folder. */
const demoDir = join(repoRoot, 'demo');
/** Fixed account id used as creator, author and approver in tests. */
const OWNER_ID = 'demo-owner';
/** Temp folders created by these tests, removed after each one. */
const tempDirs: string[] = [];
/** Apps created by these tests, closed after each one. */
const apps: ServerApp[] = [];

/**
 * Creates a temp folder under the OS temp directory and tracks it for
 * cleanup.
 *
 * @param prefix - Folder name prefix.
 * @returns Absolute temp folder path.
 */
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Builds one clean server app with its own station store, so the demo
 * seed starts from an empty instance and each test stays isolated.
 *
 * @returns The app and its shared station store.
 */
function makeCleanApp(): { app: ServerApp; store: InMemoryStationStore } {
  const store = new InMemoryStationStore();
  const app = createServerApp({ stationStore: store });
  apps.push(app);
  return { app, store };
}

/**
 * Counts calls and builds deterministic ids for the scripted station
 * loop.
 */
interface Counter {
  next: () => number;
}

/**
 * Creates a simple incrementing counter starting at 1.
 *
 * @returns The counter.
 */
function makeCounter(): Counter {
  let value = 0;
  return {
    next: () => {
      value += 1;
      return value;
    },
  };
}

/**
 * Runs the demo reel for one creator language through every station of
 * its format line with the deterministic fake adapter:
 * - a fresh edit enters the line through the real StationService;
 * - each station draft runs `draftStation` with a sandbox and a fake
 *   adapter scenario from `demo/agent-scenarios/<station>.yaml`;
 * - the output check validates and stores the agent's changed version;
 * - after awaiting-approval, the test records the person's approval;
 * - the loop asserts every station of the line ended approved.
 *
 * @param app - Clean seeded app.
 * @param store - Shared station store of the app.
 * @param seeded - Seed summary answering project, format and workspace data.
 * @param workspaceDir - Materialized demo workspace holding the source edit.
 * @param creator - `demo-en` or `demo-fa`.
 * @returns The edit id and the approved station names in line order.
 */
async function runDemoReelThroughStations(
  app: ServerApp,
  store: InMemoryStationStore,
  seeded: SeededDemo,
  workspaceDir: string,
  creator: 'demo-en' | 'demo-fa',
): Promise<{ editId: string; approved: StationName[]; versionCount: number }> {
  const project = seeded.projects.find((candidate) => candidate.key === 'demo-reels');
  const format = seeded.formats.find(
    (candidate) => candidate.creatorId === creator && candidate.kind === 'reel',
  );
  if (project === undefined || format === undefined) {
    throw new Error(`Demo seed is missing the reel project or format for ${creator}.`);
  }
  const source = loadDemoSource(demoDir);
  const formatSource = source.formats.find(
    (candidate) => candidate.creator === creator && candidate.kind === 'reel',
  );
  const editSource = source.edits.find(
    (candidate) =>
      candidate.creator === creator &&
      candidate.kind === 'reel' &&
      candidate.slug === '01-language-basics',
  );
  if (formatSource === undefined || editSource === undefined) {
    throw new Error(`Demo source is missing the reel format or edit for ${creator}.`);
  }
  const editId = `0193b0c4-7a2e-7c3d-8f00-${creator === 'demo-en' ? '000000000101' : '000000000102'}`;
  const title = creator === 'demo-en' ? 'Demo reel (English)' : 'Demo reel (Persian)';
  await app.projectService.createEdit({
    id: editId,
    projectId: project.id,
    title,
    formatId: format.id,
    createdBy: OWNER_ID,
  });
  await app.stationService.createEditStations({
    editId,
    projectId: project.id,
    title,
    kind: 'reel',
    presetStations: format.stations,
    formatId: format.id,
    spec: { ...editSource.spec, title },
    authorId: OWNER_ID,
  });

  const sourceEditDir = join(
    workspaceDir,
    'creators',
    creator,
    demoKindFolder('reel'),
    '01-language-basics',
  );
  // The bundle is built from the demo format's own playbook and preset,
  // so a broken demo preset or playbook fails the station draft here.
  const playbookText = formatSource.playbookText;
  const preset = formatSource.preset as unknown as Record<string, unknown>;
  const runs: StationAgentRunRecord[] = [];
  const issues: unknown[] = [];
  const transitions: StationTransitionRecord[] = [];
  const counters = { job: makeCounter(), event: makeCounter(), version: makeCounter() };

  const runAgentAttempt = async (
    request: StationAgentAttemptRequest,
  ): Promise<StationAgentAttemptOutcome> => {
    const sandbox = await createSandbox({
      sourceEditDir: request.sourceEditDir,
      contents: request.bundle,
    });
    try {
      const adapter = createFakeAdapter({
        scenarioPath: join(demoDir, 'agent-scenarios', `${request.station}.yaml`),
      });
      const job = buildAgentJob({
        id: request.runId,
        role: 'station',
        station: request.station,
        sandboxDir: sandbox.dir,
        bundle: sandbox.bundle,
        model: request.agent.model,
        account: request.agent.account ?? 'demo-account',
        maxSeconds: request.agent.maxSeconds,
      });
      const result = await adapter.run(job, request.signal ?? new AbortController().signal);
      expect(result.outcome, `fake adapter for ${request.station}`).toBe('changed');
      expect(result.changedFiles).toEqual(['edit.yaml']);
      const editText = await readFile(join(sandbox.dir, 'edit.yaml'), 'utf8');
      const loaded = loadYamlWithSchema(editText, EditSchema, {
        file: join(sandbox.dir, 'edit.yaml'),
        env: {},
        envAllowedKeyPaths: [],
      });
      if (!loaded.ok) {
        return {
          summary: result.summary,
          seconds: 0.01,
          inputBundleSha256: sandbox.inputBundleSha256,
          reportEvents: [],
          verdict: { status: 'lint-failed', findings: [] },
        };
      }
      const versionId = `${editId}-v${String(counters.version.next())}`;
      await store.saveVersion({
        id: versionId,
        editId: request.editId,
        parentId: request.parentVersionId,
        specSha256: createHash('sha256').update(editText, 'utf8').digest('hex'),
        spec: loaded.data,
        author: `agent:${request.runId}` as Actor,
        reason: result.summary,
        createdAt: '2026-12-15T10:00:00.000Z',
      });
      const edit = await store.getEdit(request.editId);
      if (edit !== undefined) {
        edit.latestVersionId = versionId;
        await store.saveEdit(edit);
      }
      return {
        summary: result.summary,
        seconds: 0.01,
        inputBundleSha256: sandbox.inputBundleSha256,
        reportEvents: result.reportEvents,
        ...(result.tokensIn === undefined ? {} : { tokensIn: result.tokensIn }),
        ...(result.tokensOut === undefined ? {} : { tokensOut: result.tokensOut }),
        verdict: {
          status: 'accepted',
          changedFiles: result.changedFiles,
          versionId,
          lintFindings: [],
        },
      };
    } finally {
      await disposeSandbox(sandbox);
    }
  };

  const ports: StationDrafterPorts = {
    queue: {
      enqueueAgentJob: (payload) => {
        expect(payload.pool).toBe('agent');
        return Promise.resolve({ jobId: `job-${String(counters.job.next())}` });
      },
    },
    runAgentAttempt,
    store: {
      applyStationTransition: async (transition) => {
        transitions.push(transition);
        const station = await store.getStation(transition.stationId);
        if (station === undefined) {
          throw new Error(`missing station ${transition.stationId}`);
        }
        station.state = transition.toState;
        station.draftVersionId = transition.draftVersionId;
        station.rounds = transition.rounds;
        await store.saveStation(station);
        await store.appendEvent({
          id: `event-${String(counters.event.next())}`,
          stationId: transition.stationId,
          fromState: transition.fromState,
          toState: transition.toState,
          event: transition.event,
          actor: transition.actor,
          reason: transition.reason,
          changedRanges: transition.changedRanges,
          at: transition.at,
        });
      },
      recordAgentRun: (record) => {
        runs.push(record);
        return Promise.resolve();
      },
      recordIssueEvent: (event) => {
        issues.push(event);
        return Promise.resolve();
      },
    },
    render: {
      renderDraft: (input) =>
        Promise.resolve({ outputHashes: { [input.station]: `hash-${input.station}` } }),
    },
    runChecks: () => Promise.resolve([]),
    now: () => '2026-12-15T10:00:00.000Z',
  };

  const approved: StationName[] = [];
  for (const stationName of format.stations) {
    const stations = await store.listStationsForEdit(editId);
    const station = stations.find((candidate) => candidate.name === stationName);
    if (station === undefined) {
      throw new Error(`missing station ${stationName}`);
    }
    const edit = await store.getEdit(editId);
    if (edit === undefined) {
      throw new Error(`missing edit ${editId}`);
    }
    const outcome = await draftStation(
      {
        stationId: station.id,
        editId,
        station: station.name,
        state: station.state === 'queued' ? 'queued' : station.state,
        rounds: station.rounds,
        sourceEditDir,
        parentVersionId: edit.latestVersionId,
        draftVersionId: station.draftVersionId,
        skillText: 'demo station skill',
        playbookText,
        preset,
        formatId: format.id,
        agent: { adapter: 'fake', model: 'fake-model', account: 'demo-account', maxSeconds: 30 },
      },
      ports,
    );
    expect(
      outcome.status,
      `draft outcome for ${stationName}: ${outcome.status === 'agent-failed' ? outcome.summary : outcome.status}`,
    ).toBe('awaiting-approval');
    if (outcome.status !== 'awaiting-approval') {
      throw new Error(`station ${stationName} did not reach awaiting-approval`);
    }
    const drafted = await store.getStation(station.id);
    if (drafted === undefined) {
      throw new Error(`missing drafted station ${stationName}`);
    }
    drafted.state = 'approved';
    drafted.approvedVersionId = outcome.versionId;
    drafted.outputHashes = outcome.outputHashes ?? {};
    await store.saveStation(drafted);
    await store.appendEvent({
      id: `event-${String(counters.event.next())}`,
      stationId: drafted.id,
      fromState: 'awaiting-approval',
      toState: 'approved',
      event: 'approve',
      actor: `user:${OWNER_ID}` as Actor,
      reason: 'Demo test approval.',
      changedRanges: null,
      at: '2026-12-15T10:00:00.000Z',
    });
    approved.push(stationName);
  }

  expect(issues).toEqual([]);
  expect(runs).toHaveLength(format.stations.length);
  for (const run of runs) {
    expect(run.adapter).toBe('fake');
    expect(run.outcome).toBe('changed');
    expect(run.outputVersionId).not.toBeNull();
  }
  expect(transitions.length).toBeGreaterThan(0);
  for (const stationName of format.stations) {
    const station = (await store.listStationsForEdit(editId)).find(
      (candidate) => candidate.name === stationName,
    );
    expect(station?.state).toBe<StationState>('approved');
  }
  const versions = await store.listVersionsForEdit(editId);
  expect(versions).toHaveLength(format.stations.length + 1);
  return {
    editId,
    approved,
    versionCount: versions.length,
  };
}

describe('demo workspace (P11.13)', () => {
  it('loads the demo source with two creators, six formats and seven waiting edits', () => {
    const source = loadDemoSource(demoDir);
    expect(source.workspace.name).toBe('demo');
    expect(source.creators).toEqual(['demo-en', 'demo-fa']);
    expect(source.formats.map((format) => `${format.creator}/${format.kind}`)).toEqual([
      'demo-en/reel',
      'demo-en/story',
      'demo-en/youtube',
      'demo-fa/reel',
      'demo-fa/story',
      'demo-fa/youtube',
    ]);
    expect(source.projects).toHaveLength(3);
    expect(source.edits).toHaveLength(7);
    const stations = source.projects.flatMap((project) => project.edits.map((ref) => ref.station));
    expect([...stations].sort()).toEqual([...STATION_NAMES].sort());
    for (const format of source.formats) {
      expect(format.preset.creator?.id).toBe(format.creator);
      expect(format.playbookText).toContain(`# ${format.creator} ${format.kind} playbook`);
      expect(format.rubricText.trim().length).toBeGreaterThan(0);
    }
  });

  it('materializes a clean, lintable demo workspace with small synthetic footage', async () => {
    const targetDir = join(makeTempDir('cutwright-demo-materialize-'), 'demo-workspace');
    const materialized = materializeDemoWorkspace({
      demoDir,
      targetDir,
      workspaceName: 'demo-workspace',
      generateFootage: true,
    });
    expect(materialized.workspaceFile).toBe(join(targetDir, 'cutwright.workspace.yaml'));
    expect(materialized.creators).toEqual(['demo-en', 'demo-fa']);
    expect(materialized.formats).toHaveLength(6);
    expect(materialized.projects).toHaveLength(3);
    expect(materialized.edits).toHaveLength(7);
    for (const edit of materialized.edits) {
      const stats = await stat(edit.footageFile);
      expect(stats.size).toBeGreaterThan(0);
      expect(stats.size).toBeLessThan(50 * 1024 * 1024);
    }
    const projectsText = await readFile(
      join(targetDir, '.cutwright', 'demo-projects.yaml'),
      'utf8',
    );
    expect(projectsText).toContain('demo-reels');
    expect(await readFile(join(targetDir, 'SOURCES.md'), 'utf8')).toContain('CC0 1.0');
    expect(
      (await readFile(join(targetDir, 'formats', 'demo-en', 'reel', 'rubric.md'), 'utf8')).trim()
        .length,
    ).toBeGreaterThan(0);
  });

  it('seeds a clean instance with two creators, six formats, three projects and one edit per station', async () => {
    const { app } = makeCleanApp();
    const seeded = await seedDemoInstance(app, { demoDir, ownerId: OWNER_ID });
    expect(seeded.creators).toEqual(['demo-en', 'demo-fa']);
    expect(seeded.formats).toHaveLength(6);
    expect(seeded.projects).toHaveLength(3);
    expect(seeded.edits).toHaveLength(7);
    expect(new Set(seeded.edits.map((edit) => edit.waitingAt))).toEqual(new Set(STATION_NAMES));

    const formats = await app.versionService.listFormats();
    expect(formats).toHaveLength(6);
    for (const format of formats) {
      expect(format.currentVersionId).not.toBeNull();
      const versions = await app.versionService.listFormatVersions(format.id);
      expect(versions).toHaveLength(1);
      expect(versions[0]?.playbook).toContain('playbook');
      expect((versions[0]?.rubric ?? '').trim().length).toBeGreaterThan(0);
    }
    const projects = await app.projectService.listProjectsForUser(OWNER_ID);
    expect(projects.map((project) => project.name)).toEqual([
      'Demo reels',
      'Demo stories',
      'Demo channel',
    ]);
    const projectEdits = await app.projectService.listEditsForUser(OWNER_ID);
    expect(projectEdits).toHaveLength(7);

    const waitingStations = new Set<string>();
    for (const edit of seeded.edits) {
      const stations = await app.stationService.listStationsForEdit(edit.id);
      const targetIndex = stations.findIndex((station) => station.name === edit.waitingAt);
      expect(targetIndex).toBeGreaterThanOrEqual(0);
      stations.forEach((station, index) => {
        if (index < targetIndex) {
          expect(station.state, `${edit.title} ${station.name}`).toBe('approved');
        } else if (index === targetIndex) {
          expect(station.state, `${edit.title} ${station.name}`).toBe('awaiting-approval');
          waitingStations.add(station.name);
          expect(station.id).toBe(edit.waitingStationId);
        } else {
          expect(station.state, `${edit.title} ${station.name}`).toBe('queued');
        }
      });
      const version = await app.stationService.latestVersion(edit.id);
      expect(version.spec.title).toBe(edit.title);
    }
    expect(waitingStations).toEqual(new Set(STATION_NAMES));
  }, 30_000);

  it('takes the demo reel through every station with the fake adapter in English and Persian', async () => {
    const { app, store } = makeCleanApp();
    const seeded = await seedDemoInstance(app, { demoDir, ownerId: OWNER_ID });
    const workspaceDir = join(makeTempDir('cutwright-demo-workspace-'), 'demo');
    materializeDemoWorkspace({
      demoDir,
      targetDir: workspaceDir,
      workspaceName: 'demo',
      generateFootage: false,
    });
    const english = await runDemoReelThroughStations(app, store, seeded, workspaceDir, 'demo-en');
    const persian = await runDemoReelThroughStations(app, store, seeded, workspaceDir, 'demo-fa');
    expect(english.approved).toEqual([...STATION_NAMES]);
    expect(persian.approved).toEqual([...STATION_NAMES]);
    expect(english.versionCount).toBe(STATION_NAMES.length + 1);
    expect(persian.versionCount).toBe(STATION_NAMES.length + 1);
    const englishFinal = await store.getEdit(english.editId);
    const persianFinal = await store.getEdit(persian.editId);
    expect(englishFinal?.title).toBe('Demo reel (English)');
    expect(persianFinal?.title).toBe('Demo reel (Persian)');
  }, 60_000);
});
