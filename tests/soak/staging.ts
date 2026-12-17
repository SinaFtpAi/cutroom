import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { materializeDemoWorkspace, systemDiskSpace } from '../../packages/server/src/index.js';
import type { JobPool, JobRow } from '../../packages/db/src/index.js';
import { createDatabase, enqueueJob, setJobEtaSeconds } from '../../packages/db/src/index.js';

import { SoakEventStream } from './event-stream.js';
import { evaluateSoakReport } from './evaluate.js';
import { httpRequest, parseHttpEnvelope, postAsOperator } from './http-client.js';
import {
  DRILL_PROJECT_NAMES,
  applyOperatorSetup,
  emptyOperatorScenarioState,
  executeOperatorAction,
  sampleHealthOverHttp,
} from './operator-drill.js';
import type { OperatorScenarioState } from './operator-drill.js';
import { readDescendantPeakRssMb, readPeakRssMb } from './process-memory.js';
import type { SoakSetupPayload, SoakSetupResult } from './protocol.js';
import { SoakServerProcess } from './server-process.js';
import { SOAK_CONSTANTS } from './types.js';
import type {
  SoakBlockedCandidate,
  SoakClaimObservation,
  SoakDiskObservation,
  SoakEditObservation,
  SoakJobObservation,
  SoakKillObservation,
  SoakMemorySample,
  SoakObservation,
  SoakProjectObservation,
  SoakReport,
  SoakUrgentCheck,
} from './types.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CHILD_BOOTSTRAP = join(REPO_ROOT, 'tests', 'soak', 'child-bootstrap.mjs');
const STAGING_WORKSPACE_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000f1';
const STAGING_CREATOR_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000f2';
const STAGING_FORMAT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000f3';
const JOB_POOLS: readonly JobPool[] = ['heavy', 'render', 'light', 'agent'];
const TICK_SECONDS = 10;

/** Password for the scripted staging operator accounts. */
export const STAGING_PASSWORD = 'soak-staging-password-only';

/** Validated staging configuration read from the process environment. */
export interface StagingConfig {
  stagingConfirmed: boolean;
  factoryConfig: string;
  databaseUrl: string;
  workspaceDir: string;
  stateDir: string;
  reportPath: string;
  durationHours: number;
  hourMs: number;
  serverPort: number;
}

/**
 * Reads and validates the staging soak configuration from environment
 * variables. The runner refuses to start unless `CUTROOM_SOAK_STAGING=1`
 * names an explicit staging VM run and the database URL variable named
 * by the factory config is populated.
 *
 * @param env - Environment variables.
 * @returns Validated configuration.
 * @throws {Error} When the run is not explicitly confirmed or paths are missing.
 */
export function stagingConfigFromEnv(env: NodeJS.ProcessEnv): StagingConfig {
  if (env.CUTROOM_SOAK_STAGING !== '1') {
    throw new Error(
      'Refusing staging soak: set CUTROOM_SOAK_STAGING=1 only on the staging VM row S run.',
    );
  }
  const factoryConfig = env.CUTROOM_SOAK_FACTORY_CONFIG;
  if (factoryConfig === undefined || factoryConfig === '') {
    throw new Error('CUTROOM_SOAK_FACTORY_CONFIG must name the staging factory.yaml file.');
  }
  const databaseUrlName = env.CUTROOM_SOAK_DATABASE_URL_ENV ?? 'CUTROOM_DATABASE_URL';
  const databaseUrl = env[databaseUrlName];
  if (databaseUrl === undefined || databaseUrl === '') {
    throw new Error(`Environment variable ${databaseUrlName} must carry the staging database URL.`);
  }
  const workspaceDir = resolve(
    env.CUTROOM_SOAK_WORKSPACE_DIR ?? join(REPO_ROOT, '.tmp', 'soak-staging-workspace'),
  );
  const stateDir = resolve(
    env.CUTROOM_SOAK_STATE_DIR ?? join(REPO_ROOT, '.tmp', 'soak-staging-state'),
  );
  const reportPath = resolve(
    env.CUTROOM_SOAK_REPORT ?? join(REPO_ROOT, 'plan', 'reviews', 'P14-soak.md'),
  );
  const durationRaw = Number(env.CUTROOM_SOAK_HOURS ?? String(SOAK_CONSTANTS.durationHours));
  if (!Number.isFinite(durationRaw) || durationRaw <= 0) {
    throw new Error('CUTROOM_SOAK_HOURS must be a positive number of hours.');
  }
  const hourMsRaw = Number(env.CUTROOM_SOAK_HOUR_MS ?? '3600000');
  if (!Number.isFinite(hourMsRaw) || hourMsRaw <= 0) {
    throw new Error(
      'CUTROOM_SOAK_HOUR_MS must be a positive wall-clock duration per simulated hour.',
    );
  }
  const portRaw = Number(env.CUTROOM_SOAK_PORT ?? '4310');
  if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) {
    throw new Error('CUTROOM_SOAK_PORT must be a TCP port number.');
  }
  return {
    stagingConfirmed: true,
    factoryConfig: resolve(factoryConfig),
    databaseUrl,
    workspaceDir,
    stateDir,
    reportPath,
    durationHours: durationRaw,
    hourMs: hourMsRaw,
    serverPort: portRaw,
  };
}

/**
 * Materializes the demo workspace with real synthetic footage and copies
 * one reel edit twenty times, giving the staging soak twenty fixture edits
 * whose media nodes can run for real.
 *
 * @param workspaceDir - Destination workspace folder.
 * @returns Twenty fixture edit directories.
 */
export async function buildStagingFixtureEdits(workspaceDir: string): Promise<string[]> {
  await mkdir(workspaceDir, { recursive: true });
  const materialized = materializeDemoWorkspace({
    demoDir: join(REPO_ROOT, 'demo'),
    targetDir: workspaceDir,
    workspaceName: 'soak-staging',
    generateFootage: true,
  });
  const sourceEdit = materialized.edits.find(
    (edit) => edit.creator === 'demo-en' && edit.kind === 'reel',
  );
  if (sourceEdit === undefined) {
    throw new Error('demo workspace has no reel fixture edit');
  }
  const sourceDir = join(sourceEdit.editFile, '..');
  const editsRoot = join(workspaceDir, 'fixture-edits');
  await mkdir(editsRoot, { recursive: true });
  const edits: string[] = [];
  for (let index = 1; index <= SOAK_CONSTANTS.editCount; index += 1) {
    const target = join(editsRoot, `edit-${String(index).padStart(2, '0')}`);
    await cp(sourceDir, target, { recursive: true });
    const specPath = join(target, 'edit.yaml');
    const specText = await readFile(specPath, 'utf8');
    await writeFile(
      specPath,
      specText.replace(/^title:.*$/mu, `title: Soak fixture edit ${String(index)}`),
      'utf8',
    );
    edits.push(target);
  }
  return edits;
}

/**
 * Builds the row S server setup payload: three projects, five scripted
 * operators and one station-lined edit per fixture directory, all with
 * the staging password and real reel fixture source folders.
 *
 * @param edits - Fixture edit directories.
 * @returns Deterministic setup request for the staging server child.
 */
export function buildStagingSetupPayload(edits: readonly string[]): SoakSetupPayload {
  const projectIds = DRILL_PROJECT_NAMES.map(() => randomUUID());
  const projects = DRILL_PROJECT_NAMES.map((name, index) => ({
    id: projectIds[index] ?? randomUUID(),
    name,
    priority: 'normal' as const,
  }));
  const operatorNames = Array.from(
    { length: SOAK_CONSTANTS.operatorCount },
    (_value, index) => `operator-${String(index + 1)}`,
  );
  const editPayloads = edits.map((editDir, index) => ({
    id: randomUUID(),
    projectId: projectIds[index % projects.length] ?? projectIds[0] ?? randomUUID(),
    title: `Soak fixture edit ${String(index + 1)}`,
    sourceEditDir: resolve(editDir),
    kind: 'reel' as const,
  }));
  return {
    operatorNames,
    projects,
    edits: editPayloads,
    password: STAGING_PASSWORD,
  };
}

/**
 * Writes the simulated Linux pressure files the staging workers' real
 * `PressureGate` reads, so the two-hour pressure window exercises the
 * scheduler's backoff rule without changing the host.
 *
 * @param pressureRoot - Folder passed as the workers' PSI root.
 * @param active - Whether host pressure is above its thresholds.
 */
async function writeStagingPressure(pressureRoot: string, active: boolean): Promise<void> {
  const directory = join(pressureRoot, 'pressure');
  await mkdir(directory, { recursive: true });
  const value = active ? '99.00' : '0.00';
  const line = `some avg10=${value} avg60=${value} avg300=${value} total=0\n`;
  await Promise.all([
    writeFile(join(directory, 'cpu'), line, 'utf8'),
    writeFile(join(directory, 'memory'), line, 'utf8'),
    writeFile(join(directory, 'io'), line, 'utf8'),
  ]);
}

/**
 * Sums the bytes of every regular file under one folder, used to prove
 * the staging media jobs wrote real output bytes on disk.
 *
 * @param folder - Folder to walk.
 * @returns Total file bytes.
 */
async function directoryBytes(folder: string): Promise<number> {
  let total = 0;
  let entries: string[];
  try {
    entries = await readdir(folder);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(folder, entry);
    let info;
    try {
      info = await stat(path);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      total += await directoryBytes(path);
    } else if (info.isFile()) {
      total += info.size;
    }
  }
  return total;
}

/**
 * A sleep that keeps the process responsive to cleanup only through
 * normal promise resolution; the staging loop uses it to pace hours.
 *
 * @param ms - Milliseconds to wait.
 */
async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

/**
 * One planned staging queue job: the real DB row plus the local facts
 * the observation needs (fixture directory and scheduled hour).
 */
interface StagingJobPlan {
  id: string;
  pool: JobPool;
  kind: string;
  editId: string;
  projectId: string;
  editDir: string;
  priority: number;
  background: boolean;
  hour: number;
  etaSeconds: number;
}

/**
 * Plans the twenty edit jobs across the 24-hour window plus the pressure
 * window candidates: each edit runs once through the real queue, the
 * first edit of each project is urgent, kill hours own one job in the
 * killed pool, and the pressure window adds blocked heavy/background
 * work plus an allowed foreground light claim.
 *
 * @param setup - Set up projects and edits.
 * @param payload - Setup payload carrying each edit's fixture folder.
 * @param durationHours - Configured soak durations in hours.
 * @returns Jobs to enqueue with their scheduled hour.
 */
export function planStagingJobs(
  setup: SoakSetupResult,
  payload: SoakSetupPayload,
  durationHours: number,
): StagingJobPlan[] {
  const jobs: StagingJobPlan[] = [];
  const editDirs = new Map(
    payload.edits.map((edit) => [edit.id, edit.sourceEditDir ?? resolve(edit.id)]),
  );
  const add = (input: Omit<StagingJobPlan, 'id'>): void => {
    jobs.push({ ...input, id: randomUUID() });
  };
  const hourCount = Math.max(1, Math.ceil(durationHours));
  const killHours: number[] = [];
  for (let hour = 1; hour < hourCount; hour += 2) {
    killHours.push(hour);
  }
  for (const [index, edit] of setup.edits.entries()) {
    const editDir = editDirs.get(edit.id) ?? resolve(edit.id);
    let hour: number;
    let pool: JobPool;
    if (index < 4) {
      hour = 0;
      pool = JOB_POOLS[index] ?? 'heavy';
    } else if (index < 8) {
      hour = (index - 3) * 2;
      pool = JOB_POOLS[(index - 4) % JOB_POOLS.length] ?? 'heavy';
    } else {
      const killIndex = Math.min(killHours.length - 1, index - 8);
      hour = killHours[killIndex] ?? 1;
      pool = JOB_POOLS[killIndex % JOB_POOLS.length] ?? 'heavy';
    }
    add({
      pool,
      kind: 'run',
      editId: edit.id,
      projectId: edit.projectId,
      editDir,
      // One early edit per project is urgent, giving contested priority claims.
      priority: index < 3 ? 3 : 1,
      background: false,
      hour,
      etaSeconds: 0,
    });
  }
  const pressureHour = SOAK_CONSTANTS.pressureStartHour;
  if (pressureHour < hourCount) {
    const first = setup.edits[0];
    const second = setup.edits[1];
    const third = setup.edits[2];
    if (first !== undefined && second !== undefined && third !== undefined) {
      add({
        pool: 'heavy',
        kind: 'final-encode',
        editId: first.id,
        projectId: first.projectId,
        editDir: editDirs.get(first.id) ?? resolve(first.id),
        priority: 1,
        background: false,
        hour: pressureHour,
        etaSeconds: 0,
      });
      add({
        pool: 'light',
        kind: 'ingest',
        editId: second.id,
        projectId: second.projectId,
        editDir: editDirs.get(second.id) ?? resolve(second.id),
        priority: 1,
        background: false,
        hour: pressureHour,
        etaSeconds: 0,
      });
      for (const project of setup.projects) {
        const projectEdit = setup.edits.find((edit) => edit.projectId === project.id);
        if (projectEdit === undefined) {
          continue;
        }
        add({
          pool: 'light',
          kind: 'learning',
          editId: projectEdit.id,
          projectId: projectEdit.projectId,
          editDir: editDirs.get(projectEdit.id) ?? resolve(projectEdit.id),
          priority: 1,
          background: true,
          hour: pressureHour,
          etaSeconds: 0,
        });
      }
    }
  }
  return jobs;
}

/**
 * Manages the real staging server child and worker pool processes for
 * one soak: start, health wait, IPC setup, SSE event publishing,
 * worker kill/restart, server restart and kernel memory sampling.
 */
export class StagingProcesses {
  readonly #config: StagingConfig;
  readonly #pressureRoot: string;
  readonly #server: SoakServerProcess;
  readonly #workers = new Map<
    string,
    { child: ChildProcess; owner: string; pid: number; sequence: number }
  >();
  readonly #logs = new Map<string, string>();
  #workerSequence = 0;

  /**
   * @param config - Validated staging configuration.
   * @param pressureRoot - Folder holding the simulated pressure files.
   */
  constructor(config: StagingConfig, pressureRoot: string) {
    this.#config = config;
    this.#pressureRoot = pressureRoot;
    this.#server = new SoakServerProcess({
      dataDir: config.stateDir,
      eventLogPath: join(config.stateDir, 'events.jsonl'),
      port: config.serverPort,
    });
  }

  /** Base URL of the staging server. */
  get baseUrl(): string {
    return `http://127.0.0.1:${String(this.#config.serverPort)}`;
  }

  /** The persistent-event-log server process used by the SSE client. */
  get server(): SoakServerProcess {
    return this.#server;
  }

  /** Current worker process pid for one pool, when running. */
  workerPid(pool: string): number | undefined {
    const entry = this.#workers.get(pool);
    if (entry?.child.exitCode !== null) {
      return undefined;
    }
    return entry.pid;
  }

  /** Current worker owner name for one pool, when running. */
  workerOwner(pool: string): string | undefined {
    return this.#workers.get(pool)?.owner;
  }

  /**
   * Spawns one staging worker process and waits for its ready message.
   *
   * @param pool - Worker pool to claim from.
   * @returns The ready process details.
   */
  async #spawnWorker(
    pool: string,
  ): Promise<{ child: ChildProcess; owner: string; pid: number; sequence: number }> {
    this.#workerSequence += 1;
    const sequence = this.#workerSequence;
    const owner = `worker-${pool}-${String(process.pid)}-${String(sequence)}`;
    const child = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        CHILD_BOOTSTRAP,
        'staging-worker-child.ts',
        owner,
        pool,
        this.#pressureRoot,
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          CUTROOM_DATABASE_URL: this.#config.databaseUrl,
          CUTROOM_STATE_DIR: this.#config.stateDir,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    const label = `worker-${pool}`;
    this.#logs.set(label, '');
    child.stderr?.on('data', (chunk: Buffer) => {
      this.#logs.set(label, `${this.#logs.get(label) ?? ''}${chunk.toString('utf8')}`.slice(-8000));
    });
    const pid = await new Promise<number>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => {
        rejectReady(
          new Error(`staging ${pool} worker did not become ready: ${this.#logs.get(label) ?? ''}`),
        );
      }, 20_000);
      child.on('message', (raw: unknown) => {
        const message = raw as { type?: unknown; pid?: unknown };
        if (message.type === 'ready' && typeof message.pid === 'number') {
          clearTimeout(timeout);
          resolveReady(message.pid);
        }
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        rejectReady(
          new Error(
            `staging ${pool} worker exited before ready (code=${String(code)}, signal=${String(signal)}): ${this.#logs.get(label) ?? ''}`,
          ),
        );
      });
    });
    const entry = { child, owner, pid, sequence };
    this.#workers.set(pool, entry);
    return entry;
  }

  /**
   * Starts the real server child process and four real worker pool
   * processes, then waits for the health route.
   */
  async start(): Promise<void> {
    await this.#server.start();
    await this.waitForHealth();
    for (const pool of JOB_POOLS) {
      await this.#spawnWorker(pool);
    }
  }

  /**
   * Polls the real health route until it answers 200 or the deadline passes.
   *
   * @param timeoutMs - Maximum wait.
   */
  async waitForHealth(timeoutMs = 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await httpRequest(this.baseUrl, 'GET', '/api/health');
        if (response.statusCode === 200) {
          return;
        }
      } catch {
        // Server not listening yet.
      }
      await sleepMs(250);
    }
    throw new Error(`staging server did not become healthy: ${this.#logs.get('server') ?? ''}`);
  }

  /**
   * Runs the server child's station-service setup pass: accounts,
   * projects, edits, station lines and fake-agent drafts.
   *
   * @param payload - Setup request.
   * @returns Created ids, station lines and draft evidence.
   */
  async setup(payload: SoakSetupPayload): Promise<SoakSetupResult> {
    return await this.#server.setup(payload);
  }

  /**
   * Publishes one progress event through the server's event hub, used
   * to prove live streaming and `Last-Event-ID` replay.
   *
   * @param projectId - Owning project.
   * @param event - Frozen progress payload.
   * @returns The stored sequence number.
   */
  async publishProgress(projectId: string, event: Record<string, unknown>): Promise<number> {
    return await this.#server.publishProgress(projectId, event);
  }

  /**
   * Reads the server event-log head sequence.
   *
   * @returns Latest stored sequence number.
   */
  async latestEventSeq(): Promise<number> {
    return await this.#server.latestEventSeq();
  }

  /**
   * Kills one named worker pool with SIGKILL and starts its replacement,
   * returning the old and new owner and pids.
   *
   * @param pool - Pool whose process is killed.
   * @returns Worker identity and pids before and after.
   */
  async killAndRestartWorker(
    pool: string,
  ): Promise<{ ownerBefore: string; pidBefore: number; ownerAfter: string; pidAfter: number }> {
    const current = this.#workers.get(pool);
    const ownerBefore = current?.owner ?? '';
    const pidBefore = current?.pid ?? 0;
    if (current?.child.exitCode === null) {
      current.child.kill('SIGKILL');
      await new Promise<void>((resolveExit) => {
        current.child.once('exit', () => {
          resolveExit();
        });
      });
    }
    const next = await this.#spawnWorker(pool);
    return {
      ownerBefore,
      pidBefore,
      ownerAfter: next.owner,
      pidAfter: next.pid,
    };
  }

  /**
   * Kills the real server child process and starts a fresh one over the
   * same event log and fixed port, returning the old and new pids.
   *
   * @returns Process ids before and after the restart.
   */
  async restartServer(): Promise<{ before: number; after: number }> {
    const pids = await this.#server.restart();
    await this.waitForHealth();
    return pids;
  }

  /**
   * Reads kernel peak RSS of the server and every worker process.
   *
   * @returns Samples keyed by process label.
   */
  peakMemoryMb(): { label: string; peakMb: number; capMb: number }[] {
    const samples: { label: string; peakMb: number; capMb: number }[] = [];
    try {
      samples.push({
        label: 'server',
        peakMb: readPeakRssMb(this.#server.pid),
        capMb: SOAK_CONSTANTS.serverCapMb,
      });
    } catch {
      // Server exited between the sample and the status read.
    }
    for (const [pool, entry] of this.#workers) {
      if (entry.child.exitCode !== null) {
        continue;
      }
      try {
        samples.push({
          label: `worker-${pool}`,
          peakMb: readPeakRssMb(entry.pid),
          capMb: SOAK_CONSTANTS.workerCapMb,
        });
      } catch {
        // Worker was killed or restarted during the sample.
      }
    }
    return samples;
  }

  /**
   * Reads the highest descendant (node child) peak RSS across all live
   * workers, or 0 when no child is running right now.
   *
   * @returns Peak MB of the worker process trees' children.
   */
  childPeakMemoryMb(): number {
    let maximum = 0;
    for (const entry of this.#workers.values()) {
      if (entry.child.exitCode !== null) {
        continue;
      }
      maximum = Math.max(maximum, readDescendantPeakRssMb(entry.pid));
    }
    return maximum;
  }

  /**
   * Stops the server and every worker process, preferring SIGTERM and
   * falling back to SIGKILL after the grace period.
   */
  async stopAll(): Promise<void> {
    const workerChildren = [...this.#workers.values()].map((entry) => entry.child);
    for (const child of workerChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
    }
    await Promise.all(
      workerChildren.map(
        (child) =>
          new Promise<void>((resolveExit) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolveExit();
              return;
            }
            const timer = setTimeout(() => {
              child.kill('SIGKILL');
            }, 3000);
            child.once('exit', () => {
              clearTimeout(timer);
              resolveExit();
            });
          }),
      ),
    );
    this.#workers.clear();
    await this.#server.stop().catch(() => undefined);
  }
}

/** One measured media-node run in the staging soak. */
export interface StagingMediaRun {
  /** Fixture edit directory that ran. */
  edit: string;
  /** Process exit status (0 when the worker job completed). */
  status: number;
  /** Measured peak RSS in MB for the process tree during the run. */
  peakMb: number;
  /** Wall-clock seconds the attempt ran. */
  seconds: number;
}

/** Snapshot of one staging soak run written for the review. */
export interface StagingSoakResult {
  environment: 'staging-vm';
  durationHours: number;
  edits: number;
  drafts: number;
  fakeDrafts: number;
  workerKills: number;
  serverRestarts: number;
  mediaRuns: StagingMediaRun[];
  memory: { label: string; peakMb: number; capMb: number }[];
  minFreeBytes: number;
  apiLatenciesMs: number[];
  completedAtIso: string;
  observation: SoakObservation;
  report: SoakReport;
}

/** Measured extras that sit beside the raw row S observation. */
export interface StagingResultExtras {
  workerKills: number;
  serverRestarts: number;
  mediaRuns: StagingMediaRun[];
  memory: StagingSoakResult['memory'];
  minFreeBytes: number;
  apiLatenciesMs: number[];
  drafts: number;
  fakeDrafts: number;
  completedAtIso: string;
}

/**
 * Evaluates a raw staging observation with the shared row S evaluator
 * and attaches the measured process, media and draft facts the review
 * markdown needs.
 *
 * @param observation - Raw staging observation.
 * @param extras - Measured media, memory, kill and draft facts.
 * @returns The evaluated staging result.
 */
export function buildStagingSoakResult(
  observation: SoakObservation,
  extras: StagingResultExtras,
): StagingSoakResult {
  return {
    environment: 'staging-vm',
    durationHours: observation.simulatedHours,
    edits: observation.edits.length,
    drafts: extras.drafts,
    fakeDrafts: extras.fakeDrafts,
    workerKills: extras.workerKills,
    serverRestarts: extras.serverRestarts,
    mediaRuns: extras.mediaRuns,
    memory: extras.memory,
    minFreeBytes: extras.minFreeBytes,
    apiLatenciesMs: extras.apiLatenciesMs,
    completedAtIso: extras.completedAtIso,
    observation,
    report: evaluateSoakReport(observation),
  };
}

/**
 * Renders the evaluated staging soak result in the review template
 * shape: header fields, numbered findings, scenario numbers, the ten
 * row S check verdicts, media nodes and process memory.
 *
 * @param result - Completed staging soak result.
 * @returns Markdown text ending with a newline.
 */
export function renderStagingMarkdown(result: StagingSoakResult): string {
  const { observation, report } = result;
  const coveredEdits = new Set(result.mediaRuns.map((run) => run.edit)).size;
  const mediaCoveragePass = result.edits > 0 && coveredEdits === result.edits;
  const failedMedia = result.mediaRuns.filter((run) => run.status !== 0);
  const mediaPass = mediaCoveragePass && failedMedia.length === 0;
  const fakeDraftsPass = result.fakeDrafts === result.edits;
  const overallPass = report.passed && mediaPass && fakeDraftsPass;
  const findings: string[] = [];
  for (const check of report.checks) {
    if (!check.pass) {
      findings.push(`- [blocker] ${check.id}: ${check.evidence}`);
    }
  }
  if (!mediaCoveragePass) {
    findings.push(
      `- [blocker] media coverage: ${String(coveredEdits)} of ${String(result.edits)} fixture edits produced a media run.`,
    );
  }
  if (failedMedia.length > 0) {
    findings.push(
      `- [blocker] media nodes: ${String(failedMedia.length)} media runs exited non-zero.`,
    );
  }
  if (!fakeDraftsPass) {
    findings.push(
      `- [blocker] fake drafts: ${String(result.fakeDrafts)} of ${String(result.edits)} edits were drafted by the fake adapter.`,
    );
  }
  const lines: string[] = [
    '# P14.04 soak test',
    '',
    '- Reviewer: staging soak runner (`tests/soak/staging-cli.ts`)',
    '- Model: deterministic scripted clients and fake agent adapter',
    `- Date: ${result.completedAtIso}`,
    '- Inputs read: `plan/testing.md` section 9 row S, `plan/tasks/P14.md` P14.04, `plan/templates/review.md`, `tests/soak/**`',
    `- Verdict: ${overallPass ? 'approve' : 'changes'}`,
    `- Environment: ${result.environment}`,
    `- Started: ${observation.startedAtIso}`,
    `- Duration: ${String(result.durationHours)} h`,
    '',
    '## Findings',
    '',
    ...(findings.length === 0 ? ['No findings.'] : findings),
    '',
    '## Scenario numbers',
    '',
    '| Fact | Value |',
    '|---|---|',
    `| Projects | ${String(report.numbers.projects)} |`,
    `| Operators | ${String(report.numbers.operators)} |`,
    `| Edits from fixtures | ${String(result.edits)} |`,
    `| Drafts | ${String(result.drafts)} (${String(result.fakeDrafts)} fake adapter) |`,
    `| Jobs | ${String(report.numbers.jobs)} |`,
    `| Worker kills | ${String(result.workerKills)} |`,
    `| Server restarts | ${String(result.serverRestarts)} |`,
    `| Host pressure | ${String(report.numbers.pressureSeconds)} s |`,
    `| Operator actions | ${String(report.numbers.operatorActions)} |`,
    `| Media edits covered | ${String(coveredEdits)} of ${String(result.edits)} |`,
    '',
    '## Row S checks',
    '',
    '| Id | Check | Verdict | Numbers | Evidence |',
    '|---|---|---|---|---|',
  ];
  for (const check of report.checks) {
    const numericText = Object.entries(check.numbers)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(', ');
    lines.push(
      `| ${check.id} | ${check.label} | ${check.pass ? 'PASS' : 'FAIL'} | ${numericText} | ${check.evidence.replace(/\|/gu, '\\|')} |`,
    );
  }
  lines.push('', '## Media nodes', '', '| Edit | Exit | Peak MB | Seconds |', '|---|---|---|---|');
  for (const run of result.mediaRuns) {
    lines.push(
      `| ${run.edit} | ${String(run.status)} | ${run.peakMb.toFixed(1)} | ${run.seconds.toFixed(2)} |`,
    );
  }
  lines.push('', '## Process memory', '', '| Process | Peak MB | Cap MB |', '|---|---|---|');
  for (const sample of result.memory) {
    lines.push(`| ${sample.label} | ${sample.peakMb.toFixed(1)} | ${String(sample.capMb)} |`);
  }
  lines.push('', '## Checks detail', '');
  for (const check of report.checks) {
    lines.push(`- **${check.id}** (${check.pass ? 'PASS' : 'FAIL'}): ${check.evidence}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Seeds the PostgreSQL reference rows the worker queue requires (owner
 * account, workspace, projects, format and edits) for the staging
 * setup, leaving the server's own station state untouched.
 *
 * @param database - Staging database connection.
 * @param setup - Server setup result with stable operator, project and edit ids.
 */
async function seedStagingDatabase(
  database: ReturnType<typeof createDatabase>,
  setup: SoakSetupResult,
): Promise<void> {
  const owner = setup.operators[0];
  if (owner === undefined) {
    throw new Error('staging setup created no operator to seed the database');
  }
  await database
    .insertInto('workspaces')
    .values({ id: STAGING_WORKSPACE_ID, name: 'soak-staging' })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .execute();
  for (const operator of setup.operators) {
    await database
      .insertInto('users')
      .values({
        id: operator.id,
        name: operator.name,
        display_name: `Operator ${operator.name}`,
        password_hash: null,
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
  }
  for (const project of setup.projects) {
    await database
      .insertInto('projects')
      .values({
        id: project.id,
        name: project.name,
        workspace_id: STAGING_WORKSPACE_ID,
        priority: project.priority,
        created_by: owner.id,
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
  }
  await database
    .insertInto('creators')
    .values({
      id: STAGING_CREATOR_ID,
      workspace_id: STAGING_WORKSPACE_ID,
      slug: 'soak',
      display_name: 'Soak fixture',
      handle: null,
    })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .execute();
  await database
    .insertInto('formats')
    .values({
      id: STAGING_FORMAT_ID,
      workspace_id: STAGING_WORKSPACE_ID,
      creator_id: STAGING_CREATOR_ID,
      kind: 'reel',
    })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .execute();
  for (const edit of setup.edits) {
    await database
      .insertInto('edits')
      .values({
        id: edit.id,
        project_id: edit.projectId,
        format_id: STAGING_FORMAT_ID,
        title: edit.title,
        created_by: owner.id,
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
  }
}

/**
 * Relative seconds from an instant, clamped at zero for clock skew.
 *
 * @param instant - Instant to convert.
 * @param originMs - Soak start in epoch milliseconds.
 * @returns Non-negative seconds.
 */
function secondsSince(instant: Date | string, originMs: number): number {
  const ms = instant instanceof Date ? instant.getTime() : Date.parse(instant);
  return Math.max(0, (ms - originMs) / 1000);
}

/**
 * Reads the staging database rows and turns them into the row S job,
 * claim, kill and media observations, including the pressure-blocked
 * candidates and urgent-claim checks reconstructed from real queue
 * timestamps.
 *
 * @param input - Database rows, planned jobs, kills and run timing facts.
 * @returns The collected parts of the staging observation.
 */
interface CollectedQueueEvidence {
  jobs: SoakJobObservation[];
  claims: SoakClaimObservation[];
  blockedCandidates: SoakBlockedCandidate[];
  urgentChecks: SoakUrgentCheck[];
  mediaRuns: StagingMediaRun[];
  jobDurationsByProject: Map<string, number>;
}

/**
 * Collects queue evidence from the staging database after the job loop
 * finished, using the recorded run/node rows and the job plan.
 *
 * @param database - Staging database connection.
 * @param plans - Every job enqueued by the soak.
 * @param killedJobIds - Jobs whose worker was killed while leased.
 * @param originMs - Soak loop start in epoch milliseconds.
 * @param pressureWindow - Actual pressure window instants in epoch ms.
 * @param jobPeakMb - Per-job measured process-tree peak MB.
 * @returns Job, claim, candidate, urgent and media observations.
 */
async function collectQueueEvidence(input: {
  database: ReturnType<typeof createDatabase>;
  plans: readonly StagingJobPlan[];
  killedJobIds: ReadonlySet<string>;
  originMs: number;
  pressureStartMs: number;
  pressureEndMs: number;
  jobPeakMb: ReadonlyMap<string, number>;
}): Promise<CollectedQueueEvidence> {
  const { database, plans, killedJobIds, originMs, pressureStartMs, pressureEndMs } = input;
  const jobIds = plans.map((plan) => plan.id);
  const rows: JobRow[] =
    jobIds.length === 0
      ? []
      : await database.selectFrom('jobs').selectAll().where('id', 'in', jobIds).execute();
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const runs =
    jobIds.length === 0
      ? []
      : await database
          .selectFrom('runs')
          .selectAll()
          .where('job_id', 'in', jobIds)
          .orderBy('started_at', 'asc')
          .execute();
  const runIds = runs.map((run) => run.id);
  const nodes =
    runIds.length === 0
      ? []
      : await database.selectFrom('run_nodes').selectAll().where('run_id', 'in', runIds).execute();
  const nodesByRun = new Map<string, typeof nodes>();
  for (const node of nodes) {
    const bucket = nodesByRun.get(node.run_id) ?? [];
    bucket.push(node);
    nodesByRun.set(node.run_id, bucket);
  }
  const runsByJob = new Map<string, typeof runs>();
  for (const run of runs) {
    if (run.job_id === null) {
      continue;
    }
    const bucket = runsByJob.get(run.job_id) ?? [];
    bucket.push(run);
    runsByJob.set(run.job_id, bucket);
  }
  const jobs: SoakJobObservation[] = [];
  const claims: SoakClaimObservation[] = [];
  const blockedCandidates: SoakBlockedCandidate[] = [];
  const urgentChecks: SoakUrgentCheck[] = [];
  const mediaRuns: StagingMediaRun[] = [];
  const jobDurationsByProject = new Map<string, number>();
  const firstStartByJob = new Map<string, number>();
  for (const plan of plans) {
    const jobRuns = runsByJob.get(plan.id) ?? [];
    const first = jobRuns[0];
    if (first !== undefined) {
      firstStartByJob.set(plan.id, first.started_at.getTime());
    }
  }
  const plansSortedByStart = [...plans].sort(
    (left, right) =>
      (firstStartByJob.get(left.id) ?? Number.POSITIVE_INFINITY) -
      (firstStartByJob.get(right.id) ?? Number.POSITIVE_INFINITY),
  );
  for (const plan of plans) {
    const row = rowById.get(plan.id);
    const jobRuns = runsByJob.get(plan.id) ?? [];
    const firstRun = jobRuns[0];
    const lastRun = jobRuns.at(-1);
    const nodeIds: string[] = [];
    const nodeExecutions: string[] = [];
    const executionSeen = new Set<string>();
    for (const run of jobRuns) {
      for (const node of nodesByRun.get(run.id) ?? []) {
        if (!nodeIds.includes(node.node_id)) {
          nodeIds.push(node.node_id);
        }
        if (node.status !== 'done') {
          continue;
        }
        // A cached node in a resumed attempt was not re-executed; include it
        // only when no mirrored attempt recorded it yet (a killed attempt
        // that never mirrored leaves no earlier row).
        if (node.cache_hit && executionSeen.has(node.node_id)) {
          continue;
        }
        nodeExecutions.push(node.node_id);
        executionSeen.add(node.node_id);
      }
    }
    const createdMs = row?.created_at.getTime() ?? Date.now();
    const startedMs = firstRun?.started_at.getTime() ?? createdMs;
    const finishedMs = lastRun?.ended_at?.getTime() ?? null;
    const state = row?.state ?? 'failed';
    jobs.push({
      id: plan.id,
      projectId: plan.projectId,
      editId: plan.editId,
      pool: plan.pool,
      kind: plan.kind,
      priority: plan.priority,
      background: plan.background,
      createdAtSeconds: secondsSince(new Date(createdMs), originMs),
      startedAtSeconds: secondsSince(new Date(startedMs), originMs),
      finishedAtSeconds: finishedMs === null ? null : secondsSince(new Date(finishedMs), originMs),
      state,
      leaseOwners: [],
      nodeIds,
      nodeExecutions,
      completions: state === 'done' ? 1 : 0,
      peakMb: input.jobPeakMb.get(plan.id) ?? 0,
      memoryCapMb: SOAK_CONSTANTS.workerCapMb,
      etaSeconds: plan.etaSeconds,
      killed: killedJobIds.has(plan.id),
    });
    if (state === 'done' && finishedMs !== null) {
      const duration = Math.max(0, (finishedMs - startedMs) / 1000);
      jobDurationsByProject.set(
        plan.projectId,
        (jobDurationsByProject.get(plan.projectId) ?? 0) + duration,
      );
    }
    if (firstRun !== undefined) {
      const startMs = firstRun.started_at.getTime();
      const withinPressure = startMs >= pressureStartMs && startMs < pressureEndMs;
      claims.push({
        atHour: secondsSince(firstRun.started_at, originMs) / 3600,
        pool: plan.pool,
        background: plan.background,
        pressureBlocked: withinPressure,
        workerId: `worker-${plan.pool}`,
        jobId: plan.id,
      });
      if (
        startMs >= pressureStartMs &&
        startMs < pressureEndMs &&
        (plan.pool === 'heavy' || plan.background)
      ) {
        // Any such claim is a real violation; the evaluator reports it.
      }
      if (lastRun !== undefined) {
        const endMs = lastRun.ended_at?.getTime() ?? startMs;
        mediaRuns.push({
          edit: plan.editDir,
          status: state === 'done' ? 0 : 1,
          peakMb: input.jobPeakMb.get(plan.id) ?? 0,
          seconds: Math.max(0, (endMs - startMs) / 1000),
        });
      }
    }
    if (
      createdMs >= pressureStartMs &&
      createdMs < pressureEndMs &&
      (plan.pool === 'heavy' || plan.background) &&
      firstStartByJob.get(plan.id) !== undefined &&
      (firstStartByJob.get(plan.id) ?? 0) >= pressureEndMs
    ) {
      blockedCandidates.push({
        atHour: secondsSince(new Date(createdMs), originMs) / 3600,
        jobId: plan.id,
        pool: plan.pool,
        background: plan.background,
        kind: plan.kind,
      });
    }
  }
  for (const plan of plansSortedByStart) {
    const startMs = firstStartByJob.get(plan.id);
    if (startMs === undefined) {
      continue;
    }
    let maxWaitingPriority = 0;
    for (const other of plans) {
      if (other.pool !== plan.pool || other.id === plan.id) {
        continue;
      }
      const otherRow = rowById.get(other.id);
      const otherCreated = otherRow?.created_at.getTime() ?? 0;
      const otherStart = firstStartByJob.get(other.id);
      if (otherCreated > startMs) {
        continue;
      }
      if (otherStart !== undefined && otherStart < startMs) {
        continue;
      }
      maxWaitingPriority = Math.max(maxWaitingPriority, other.priority);
    }
    if (maxWaitingPriority === 0) {
      // The claimed job itself is the only queued work in its pool; the
      // evaluator counts this as pending urgent work when it is urgent.
      maxWaitingPriority = plan.priority;
    }
    urgentChecks.push({
      atHour: secondsSince(new Date(startMs), originMs) / 3600,
      pool: plan.pool,
      urgentWaiting: maxWaitingPriority === 3,
      maxWaitingPriority,
      claimedPriority: plan.priority,
    });
  }
  return { jobs, claims, blockedCandidates, urgentChecks, mediaRuns, jobDurationsByProject };
}

/**
 * Runs the full staging row S soak: real server child with persistent
 * event storage, real worker processes driving twenty fixture edits
 * through the PostgreSQL queue, fake-agent drafts through the server
 * station service, real media node runs, scripted operators, worker
 * kills every two hours, a pressure window, one server restart with
 * `Last-Event-ID` SSE replay, and the ten row S checks evaluated into
 * the review markdown. Refuses to run unless `CUTROOM_SOAK_STAGING=1`.
 *
 * @param config - Validated staging configuration.
 * @returns Evaluated staging report and measured evidence.
 */
export async function runStagingSoak(config: StagingConfig): Promise<StagingSoakResult> {
  if (!config.stagingConfirmed) {
    throw new Error('staging soak must be explicitly confirmed');
  }
  await mkdir(config.stateDir, { recursive: true });
  const edits = await buildStagingFixtureEdits(config.workspaceDir);
  const payload = buildStagingSetupPayload(edits);
  const pressureRoot = join(config.stateDir, 'pressure');
  await writeStagingPressure(pressureRoot, false);
  const processes = new StagingProcesses(config, pressureRoot);
  const database = createDatabase(config.databaseUrl, { poolSize: 6, queryTimeoutMillis: 0 });
  const disk = systemDiskSpace(config.workspaceDir);
  let minFreeBytes = await disk.freeBytes();
  const initialFreeBytes = minFreeBytes;
  let diskSamples = 1;
  let admissionChecks = 0;
  let admissionRefusals = 0;
  const apiLatenciesMs: number[] = [];
  const kills: SoakKillObservation[] = [];
  const memorySamples: SoakMemorySample[] = [];
  const jobPeakMb = new Map<string, number>();
  let eventStream: SoakEventStream | null = null;
  let serverRestarts = 0;
  let pressureTicks = 0;
  const initialWorkspaceBytes = await directoryBytes(config.workspaceDir);
  try {
    await processes.start();
    let setup = await processes.setup(payload);
    await seedStagingDatabase(database, setup);
    const plans = planStagingJobs(setup, payload, config.durationHours);
    const planByHour = new Map<number, StagingJobPlan[]>();
    for (const plan of plans) {
      const bucket = planByHour.get(plan.hour) ?? [];
      bucket.push(plan);
      planByHour.set(plan.hour, bucket);
    }
    const drill: OperatorScenarioState = emptyOperatorScenarioState();
    await applyOperatorSetup(drill, processes.baseUrl, setup, STAGING_PASSWORD);
    const owner = drill.operators[0];
    if (owner === undefined) {
      throw new Error('staging soak created no operator');
    }
    const ownerSession = drill.sessions.get(owner.id);
    if (ownerSession === undefined) {
      throw new Error('staging soak has no owner session');
    }
    eventStream = new SoakEventStream({
      server: processes.server,
      operatorName: owner.name,
      operatorId: owner.id,
      projectIds: setup.projects.map((project) => project.id),
      password: STAGING_PASSWORD,
    });
    await eventStream.start();
    const soakStartMs = Date.now();
    const sampleEdit = setup.edits[0];
    const sampleProject = setup.projects[0];
    if (sampleEdit === undefined || sampleProject === undefined) {
      throw new Error('staging setup has no fixture edit or project');
    }
    const firstSeq = await processes.publishProgress(sampleProject.id, {
      type: 'progress',
      job: 'soak-staging-live-probe',
      edit: sampleEdit.id,
      node: 'probe',
      stage: 'running',
      unit: 'frames',
    });
    eventStream.notePublished(firstSeq);
    await eventStream.waitForSeq(firstSeq, 2000);
    const hours = Math.max(1, Math.ceil(config.durationHours));
    const pressureStartHour = SOAK_CONSTANTS.pressureStartHour;
    const pressureEndHour = pressureStartHour + SOAK_CONSTANTS.pressureHours;
    const restartHour = hours > 1 ? Math.floor(hours / 2) : 0;
    let pressureStartMs = soakStartMs;
    let pressureEndMs = soakStartMs;
    let pressureActiveRecorded = false;
    let pressureEndedRecorded = false;
    const recordedQueued = new Set<string>();
    const killedJobIds = new Set<string>();
    const pendingActions = [...drill.actions].sort((left, right) => left.atHour - right.atHour);

    const sampleMemory = (currentHour: number, childPeakMb: number): void => {
      const samples = processes.peakMemoryMb();
      for (const sample of samples) {
        memorySamples.push({
          processId: `${sample.label}-${String(currentHour)}`,
          role: sample.label === 'server' ? 'server' : 'worker',
          capMb: sample.capMb,
          peakMb: sample.peakMb,
        });
      }
      if (childPeakMb > 0) {
        memorySamples.push({
          processId: `worker-child-${String(currentHour)}`,
          role: 'child',
          capMb: SOAK_CONSTANTS.workerCapMb,
          peakMb: childPeakMb,
        });
      }
    };

    const enqueuePlan = async (
      plan: StagingJobPlan,
      pressureActive: boolean,
      remainingPressureSeconds: number,
    ): Promise<void> => {
      const etaSeconds =
        pressureActive && (plan.pool === 'heavy' || plan.background)
          ? Math.round(remainingPressureSeconds)
          : 0;
      const updated = { ...plan, etaSeconds };
      plan.etaSeconds = etaSeconds;
      await enqueueJob(database, {
        id: updated.id,
        pool: updated.pool,
        kind: updated.kind,
        editId: updated.editId,
        projectId: updated.projectId,
        priority: updated.priority,
        background: updated.background,
        payload: { editDir: updated.editDir },
      });
      await setJobEtaSeconds(database, updated.id, etaSeconds);
      recordedQueued.add(updated.id);
    };

    const waitForHourJobs = async (
      hour: number,
      dueJobs: readonly StagingJobPlan[],
      pressureActive: boolean,
    ): Promise<void> => {
      const waitingIds = dueJobs
        .filter((plan) => !(pressureActive && (plan.pool === 'heavy' || plan.background)))
        .map((plan) => plan.id);
      if (waitingIds.length === 0) {
        return;
      }
      const deadline = Date.now() + Math.max(300_000, config.hourMs * 2);
      let childPeak = 0;
      let remaining = waitingIds.length;
      while (remaining > 0) {
        if (Date.now() > deadline) {
          throw new Error(`staging hour ${String(hour)} jobs did not finish in time`);
        }
        const leased = await database
          .selectFrom('jobs')
          .selectAll()
          .where('id', 'in', waitingIds)
          .execute();
        remaining = leased.filter((row) => row.state === 'queued' || row.state === 'leased').length;
        childPeak = Math.max(childPeak, processes.childPeakMemoryMb());
        for (const row of leased) {
          if (row.edit_id !== null) {
            // Attach the observed worker-tree peak to the running job while
            // keeping the highest reading for the final observation.
            const plan = plans.find((candidate) => candidate.id === row.id);
            if (plan !== undefined) {
              jobPeakMb.set(plan.id, Math.max(jobPeakMb.get(plan.id) ?? 0, childPeak));
            }
          }
        }
        minFreeBytes = Math.min(minFreeBytes, await disk.freeBytes());
        if (remaining > 0) {
          await sleepMs(100);
        }
      }
      sampleMemory(hour, childPeak);
    };

    const waitForLeasedInPool = async (
      pool: JobPool,
      dueJobs: readonly StagingJobPlan[],
      timeoutMs = 60_000,
    ): Promise<{ job: StagingJobPlan; owner: string }> => {
      const ids = dueJobs.filter((plan) => plan.pool === pool).map((plan) => plan.id);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const rows =
          ids.length === 0
            ? []
            : await database.selectFrom('jobs').selectAll().where('id', 'in', ids).execute();
        for (const row of rows) {
          if (row.state === 'leased') {
            const job = dueJobs.find((plan) => plan.id === row.id);
            if (job !== undefined) {
              return {
                job,
                owner: row.lease_owner ?? processes.workerOwner(pool) ?? `worker-${pool}`,
              };
            }
          }
        }
        for (const row of rows) {
          if (row.state === 'done' || row.state === 'failed') {
            throw new Error(
              `staging kill missed job ${row.id}: it settled ${row.state} before the kill`,
            );
          }
        }
        await sleepMs(50);
      }
      throw new Error(`no staged job became leased in pool ${pool} before the kill deadline`);
    };

    for (let hour = 0; hour < hours; hour += 1) {
      const hourStartMs = Date.now();
      const pressureActive = hour >= pressureStartHour && hour < pressureEndHour;
      if (pressureActive && !pressureActiveRecorded) {
        pressureActiveRecorded = true;
        pressureStartMs = hourStartMs;
      }
      if (!pressureActive && pressureActiveRecorded && !pressureEndedRecorded) {
        pressureEndedRecorded = true;
        pressureEndMs = hourStartMs;
        pressureTicks += Math.floor((pressureEndMs - pressureStartMs) / (TICK_SECONDS * 1000));
      }
      await writeStagingPressure(pressureRoot, pressureActive);
      if (hour === restartHour && restartHour > 0) {
        const baseline = await eventStream.disconnect();
        const gapSeq = await processes.publishProgress(sampleProject.id, {
          type: 'progress',
          job: 'soak-staging-gap',
          edit: sampleEdit.id,
          node: 'gap-node',
          stage: 'running',
          unit: 'frames',
        });
        eventStream.notePublished(gapSeq);
        const pids = await processes.restartServer();
        serverRestarts += pids.before > 0 && pids.after > 0 && pids.before !== pids.after ? 1 : 0;
        eventStream.setRestartVerified(
          pids.before > 0 && pids.after > 0 && pids.before !== pids.after,
        );
        setup = await processes.setup(payload);
        await seedStagingDatabase(database, setup);
        await applyOperatorSetup(drill, processes.baseUrl, setup, STAGING_PASSWORD);
        const nextSeq = await processes.publishProgress(sampleProject.id, {
          type: 'progress',
          job: 'soak-staging-gap',
          edit: sampleEdit.id,
          node: 'gap-node-after-restart',
          stage: 'running',
          unit: 'frames',
        });
        eventStream.notePublished(nextSeq);
        const latest = await processes.latestEventSeq();
        await eventStream.reconnect(baseline, latest);
      }
      const dueJobs = planByHour.get(hour) ?? [];
      const remainingPressureSeconds = pressureActive
        ? Math.max(0, (pressureEndHour - hour) * (config.hourMs / 1000))
        : 0;
      for (const plan of dueJobs) {
        if (!recordedQueued.has(plan.id)) {
          await enqueuePlan(plan, pressureActive, remainingPressureSeconds);
        }
      }
      while (
        pendingActions.length > 0 &&
        (pendingActions[0]?.atHour ?? Number.POSITIVE_INFINITY) < Math.min(hour + 1, hours)
      ) {
        const action = pendingActions.shift();
        if (action === undefined) {
          break;
        }
        await executeOperatorAction({
          baseUrl: processes.baseUrl,
          state: drill,
          action,
          currentHour: action.atHour,
          latencies: apiLatenciesMs,
        });
      }
      if (hour > 0 && hour % 2 === 1 && hour <= hours - 1) {
        const killIndex = Math.floor(hour / 2);
        const killPool = JOB_POOLS[killIndex % JOB_POOLS.length] ?? 'heavy';
        const leased = await waitForLeasedInPool(killPool, dueJobs);
        const workerBefore = leased.owner;
        killedJobIds.add(leased.job.id);
        await processes.killAndRestartWorker(killPool);
        kills.push({
          atHour: hour,
          workerId: workerBefore,
          jobId: leased.job.id,
        });
      }
      await waitForHourJobs(hour, dueJobs, pressureActive);
      const ownerCurrent = drill.sessions.get(owner.id);
      if (ownerCurrent !== undefined) {
        if (hour % 4 === 1) {
          await sampleHealthOverHttp(processes.baseUrl, ownerCurrent, apiLatenciesMs);
          const editForAdmission = setup.edits[hour % Math.max(setup.edits.length, 1)];
          if (editForAdmission !== undefined) {
            const small = await postAsOperator(processes.baseUrl, ownerCurrent, '/api/uploads', {
              editId: editForAdmission.id,
              bytesExpected: 4096,
            });
            if (small.envelope.ok) {
              admissionChecks += 1;
              apiLatenciesMs.push(small.latencyMs);
            }
            const freeNow = await disk.freeBytes();
            const oversized = await httpRequest(processes.baseUrl, 'POST', '/api/uploads', {
              session: ownerCurrent,
              payload: {
                editId: editForAdmission.id,
                bytesExpected: freeNow - SOAK_CONSTANTS.diskReserveBytes + 1,
              },
            });
            if (oversized.statusCode === 507) {
              const envelope = parseHttpEnvelope(oversized.bodyText);
              if (envelope.findings?.some((f) => f.code === 'CR-E9613') === true) {
                admissionChecks += 1;
                admissionRefusals += 1;
              }
            }
            apiLatenciesMs.push(oversized.latencyMs);
          }
        }
      }
      minFreeBytes = Math.min(minFreeBytes, await disk.freeBytes());
      diskSamples += 1;
      const elapsed = Date.now() - hourStartMs;
      if (hour < hours - 1 && elapsed < config.hourMs) {
        await sleepMs(config.hourMs - elapsed);
      }
    }
    if (pressureActiveRecorded && !pressureEndedRecorded) {
      pressureEndedRecorded = true;
      pressureEndMs = Date.now();
      pressureTicks += Math.floor((pressureEndMs - pressureStartMs) / (TICK_SECONDS * 1000));
    }
    // Wait for pressure-deferred and any remaining jobs, then close SSE.
    await waitForHourJobs(hours - 1, plans, false);
    const eventObservation = await eventStream.finish();
    eventStream = null;
    const evidence = await collectQueueEvidence({
      database,
      plans,
      killedJobIds,
      originMs: soakStartMs,
      pressureStartMs,
      pressureEndMs,
      jobPeakMb,
    });
    const finalBytes = await directoryBytes(config.workspaceDir);
    const outputsWrittenBytes = Math.max(0, finalBytes - initialWorkspaceBytes);
    const finalMemory = processes.peakMemoryMb();
    const memory =
      memorySamples.length > 0
        ? memorySamples.map((sample) => ({
            label: sample.processId,
            peakMb: sample.peakMb,
            capMb: sample.capMb,
          }))
        : finalMemory;
    // Ensure a child-process sample exists for the memory-caps check.
    if (!memorySamples.some((sample) => sample.role === 'child')) {
      const childPeak = processes.childPeakMemoryMb();
      if (childPeak <= 0) {
        throw new Error('staging soak observed no node child process for the memory-caps check');
      }
      memorySamples.push({
        processId: 'worker-child-final',
        role: 'child',
        capMb: SOAK_CONSTANTS.workerCapMb,
        peakMb: childPeak,
      });
      memory.push({
        label: 'worker-child-final',
        peakMb: childPeak,
        capMb: SOAK_CONSTANTS.workerCapMb,
      });
    }
    const projectObservations: SoakProjectObservation[] = setup.projects.map((project) => ({
      id: project.id,
      name: project.name,
      priority: project.priority,
      edits: setup.edits.filter((edit) => edit.projectId === project.id).length,
      slotSeconds: evidence.jobDurationsByProject.get(project.id) ?? 0,
    }));
    const editObservations: SoakEditObservation[] = setup.edits.map((edit) => ({
      id: edit.id,
      projectId: edit.projectId,
      title: edit.title,
      stagesQueued: edit.stationsQueued,
    }));
    const diskObservation: SoakDiskObservation = {
      initialFreeBytes,
      minFreeBytes,
      reserveBytes: SOAK_CONSTANTS.diskReserveBytes,
      outputsWrittenBytes,
      samples: diskSamples,
      admissionChecks,
      admissionRefusals,
    };
    const observation: SoakObservation = {
      environment: 'staging-vm',
      startedAtIso: new Date(soakStartMs).toISOString(),
      simulatedHours: config.durationHours,
      pressureSeconds: pressureTicks * TICK_SECONDS,
      pressureTicks,
      serverRestarts,
      projects: projectObservations,
      operators: drill.operators,
      edits: editObservations,
      drafts: drill.drafts,
      jobs: evidence.jobs,
      kills,
      claims: evidence.claims,
      blockedCandidates: evidence.blockedCandidates,
      urgentChecks: evidence.urgentChecks,
      memorySamples,
      disk: diskObservation,
      eventStream: eventObservation,
      apiLatenciesMs,
      apiMeasurement: 'during-soak',
      clockTickSeconds: TICK_SECONDS,
    };
    const mediaRuns = evidence.mediaRuns;
    const fakeDrafts = setup.drafts.filter((draft) => draft.adapter === 'fake').length;
    const result = buildStagingSoakResult(observation, {
      workerKills: kills.length,
      serverRestarts,
      mediaRuns,
      memory,
      minFreeBytes,
      apiLatenciesMs,
      drafts: setup.drafts.length,
      fakeDrafts,
      completedAtIso: new Date().toISOString(),
    });
    return result;
  } finally {
    if (eventStream !== null) {
      await eventStream.finish().catch(() => undefined);
    }
    await processes.stopAll().catch(() => undefined);
    await database.destroy().catch(() => undefined);
  }
}
