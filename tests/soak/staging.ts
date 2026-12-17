import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AuthService,
  FileAccountStore,
  materializeDemoWorkspace,
  systemDiskSpace,
} from '../../packages/server/src/index.js';
import {
  buildAgentJob,
  createFakeAdapter,
  createSandbox,
  disposeSandbox,
} from '../../packages/agents/src/index.js';

import { loginOperator, httpRequest } from './http-client.js';
import { readPeakRssMb } from './process-memory.js';
import { SOAK_CONSTANTS } from './types.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CUTROOM_BIN = join(REPO_ROOT, 'packages', 'cli', 'bin', 'cutroom');
const STAGING_PASSWORD = 'soak-staging-password-only';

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
 * Runs one fake agent draft over a fixture edit with the deterministic
 * `fake` adapter, proving the staging run uses fake agents for drafting.
 *
 * @param editDir - Fixture edit folder.
 * @returns Adapter name and changed files.
 */
export async function runFakeAgentDraft(
  editDir: string,
): Promise<{ adapter: string; changed: string[] }> {
  const sandbox = await createSandbox({
    sourceEditDir: editDir,
    contents: {
      skillText: 'soak staging skill',
      playbookText: '# soak staging playbook\n',
      presetText: 'version: 1\n',
      examples: [],
      stills: [],
      notes: [],
      findings: [],
    },
  });
  try {
    const adapter = createFakeAdapter({
      scenarioPath: join(REPO_ROOT, 'demo', 'agent-scenarios', 'script.yaml'),
    });
    const job = buildAgentJob({
      id: 'soak-staging-fake-draft',
      role: 'station',
      station: 'script',
      sandboxDir: sandbox.dir,
      bundle: sandbox.bundle,
      model: 'fake-model',
      account: 'soak-staging-account',
      maxSeconds: 30,
    });
    const result = await adapter.run(job, new AbortController().signal);
    return { adapter: adapter.name, changed: result.changedFiles };
  } finally {
    await disposeSandbox(sandbox);
  }
}

/**
 * Manages the real CLI server and worker pool processes for one staging
 * soak: start, health wait, kill/restart one pool, restart the server and
 * sample kernel peak RSS.
 */
export class StagingProcesses {
  readonly #config: StagingConfig;
  #server: ChildProcess | null = null;
  readonly #workers = new Map<string, ChildProcess>();
  readonly #logs = new Map<string, string>();

  /**
   * @param config - Validated staging configuration.
   */
  constructor(config: StagingConfig) {
    this.#config = config;
  }

  /** Base URL of the staging server. */
  get baseUrl(): string {
    return `http://127.0.0.1:${String(this.#config.serverPort)}`;
  }

  /**
   * Spawns one CLI process with the staging database and state env.
   *
   * @param args - Cutroom CLI arguments.
   * @param label - Log label.
   * @returns The child process.
   */
  #spawn(args: string[], label: string): ChildProcess {
    const child = spawn(process.execPath, [CUTROOM_BIN, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CUTROOM_DATABASE_URL: this.#config.databaseUrl,
        CUTROOM_STATE_DIR: this.#config.stateDir,
        CUTROOM_SERVE_HOST: '127.0.0.1',
        CUTROOM_SERVE_PORT: String(this.#config.serverPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.#logs.set(label, '');
    child.stderr.on('data', (chunk: Buffer) => {
      this.#logs.set(label, `${this.#logs.get(label) ?? ''}${chunk.toString('utf8')}`.slice(-8000));
    });
    return child;
  }

  /**
   * Starts the real server process and four real worker pool processes.
   */
  async start(): Promise<void> {
    this.#server = this.#spawn(['serve', '--config', this.#config.factoryConfig], 'server');
    for (const pool of ['heavy', 'render', 'light', 'agent']) {
      this.#workers.set(pool, this.#spawn(['worker', '--pool', pool], `worker-${pool}`));
    }
    await this.waitForHealth();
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
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 500);
      });
    }
    throw new Error(`staging server did not become healthy: ${this.#logs.get('server') ?? ''}`);
  }

  /**
   * Kills one named worker pool with SIGKILL and starts its replacement.
   *
   * @param pool - Pool whose process is killed.
   */
  async killAndRestartWorker(pool: string): Promise<void> {
    const current = this.#workers.get(pool);
    if (current?.exitCode === null && current.signalCode === null) {
      current.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        current.once('exit', () => {
          resolve();
        });
      });
    }
    this.#workers.set(pool, this.#spawn(['worker', '--pool', pool], `worker-${pool}`));
  }

  /**
   * Kills the real server process and starts a fresh one over the same
   * factory configuration, returning the old and new pids.
   *
   * @returns Process ids before and after the restart.
   */
  async restartServer(): Promise<{ before: number; after: number }> {
    const before = this.#server?.pid ?? 0;
    if (this.#server !== null && this.#server.exitCode === null) {
      this.#server.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        this.#server?.once('exit', () => {
          resolve();
        });
      });
    }
    this.#server = this.#spawn(['serve', '--config', this.#config.factoryConfig], 'server');
    await this.waitForHealth();
    return { before, after: this.#server.pid ?? 0 };
  }

  /**
   * Reads kernel peak RSS of the server and every worker process.
   *
   * @returns Samples keyed by process label.
   */
  peakMemoryMb(): { label: string; peakMb: number; capMb: number }[] {
    const samples: { label: string; peakMb: number; capMb: number }[] = [];
    if (this.#server?.pid !== undefined) {
      samples.push({
        label: 'server',
        peakMb: readPeakRssMb(this.#server.pid),
        capMb: SOAK_CONSTANTS.serverCapMb,
      });
    }
    for (const [pool, child] of this.#workers) {
      if (child.pid !== undefined && child.exitCode === null) {
        samples.push({
          label: `worker-${pool}`,
          peakMb: readPeakRssMb(child.pid),
          capMb: SOAK_CONSTANTS.workerCapMb,
        });
      }
    }
    return samples;
  }

  /**
   * Stops the server and every worker process.
   */
  async stopAll(): Promise<void> {
    const children = [this.#server, ...this.#workers.values()].filter(
      (child): child is ChildProcess => child !== null,
    );
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }
            child.once('exit', () => {
              resolve();
            });
          }),
      ),
    );
    this.#server = null;
    this.#workers.clear();
  }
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
  mediaRuns: { edit: string; status: number; peakMb: number; seconds: number }[];
  memory: { label: string; peakMb: number; capMb: number }[];
  minFreeBytes: number;
  apiLatenciesMs: number[];
  completedAtIso: string;
}

/**
 * Runs the full staging row S soak: real CLI server and worker pool
 * processes, twenty materialized fixture edits drafted by the fake agent
 * adapter, real media node runs via `cutroom run`, scripted HTTP operator
 * actions with real delays, a worker kill every two hours, one server
 * restart with `Last-Event-ID` reconnect, real disk-free sampling and
 * kernel memory readings. Refuses to run unless `CUTROOM_SOAK_STAGING=1`.
 *
 * @param config - Validated staging configuration.
 * @returns Measured staging numbers for the review report.
 */

/**
 * Renders the measured staging numbers into the review markdown shape.
 *
 * @param result - Completed staging soak result.
 * @returns Markdown text ending with a newline.
 */
export function renderStagingMarkdown(result: StagingSoakResult): string {
  const lines = [
    '# P14.04 soak test',
    '',
    '- Reviewer: staging soak runner (`tests/soak/staging-cli.ts`)',
    '- Model: deterministic scripted clients and fake agent adapter',
    `- Date: ${result.completedAtIso}`,
    '- Inputs read: `plan/testing.md` section 9 row S, `plan/tasks/P14.md` P14.04, `deploy/factory.example.yaml`',
    '- Environment: staging-vm',
    `- Components: real server process, real worker pools, real media nodes, fake agent adapter, ${String(result.edits)} fixture edits.`,
    '',
    '## Verdict',
    '',
    result.workerKills >= Math.floor(result.durationHours / 2) &&
    result.serverRestarts >= 1 &&
    result.fakeDrafts === result.edits &&
    result.mediaRuns.length === result.edits
      ? 'Deferred to evaluator checks on the recorded staging observation.'
      : 'FAIL: staging run did not cover every row S scenario step.',
    '',
    '## Scenario numbers',
    '',
    '| Fact | Value |',
    '|---|---|',
    `| Duration | ${String(result.durationHours)} h |`,
    `| Fixture edits | ${String(result.edits)} |`,
    `| Fake-agent drafts | ${String(result.fakeDrafts)} |`,
    `| Worker kills | ${String(result.workerKills)} |`,
    `| Server restarts | ${String(result.serverRestarts)} |`,
    `| Minimum free disk | ${String(result.minFreeBytes)} bytes |`,
    `| API requests | ${String(result.apiLatenciesMs.length)} |`,
    '',
    '## Media nodes',
    '',
    '| Edit | Exit | Peak MB | Seconds |',
    '|---|---|---|---|',
  ];
  for (const run of result.mediaRuns) {
    lines.push(
      `| ${run.edit} | ${String(run.status)} | ${run.peakMb.toFixed(1)} | ${run.seconds.toFixed(2)} |`,
    );
  }
  lines.push('', '## Process memory', '', '| Process | Peak MB | Cap MB |', '|---|---|---|');
  for (const sample of result.memory) {
    lines.push(`| ${sample.label} | ${sample.peakMb.toFixed(1)} | ${String(sample.capMb)} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function runStagingSoak(config: StagingConfig): Promise<StagingSoakResult> {
  if (!config.stagingConfirmed) {
    throw new Error('staging soak must be explicitly confirmed');
  }
  const edits = await buildStagingFixtureEdits(config.workspaceDir);
  const draftResults = await Promise.all(edits.map((edit) => runFakeAgentDraft(edit)));
  const accounts = new FileAccountStore(join(config.stateDir, 'accounts.json'));
  const auth = new AuthService(accounts);
  const operators: { id: string; name: string }[] = [];
  for (let index = 1; index <= SOAK_CONSTANTS.operatorCount; index += 1) {
    const name = `operator-${String(index)}`;
    const existing = await accounts.findUserByName(name);
    const user =
      existing === undefined
        ? await auth.createUser({
            name,
            displayName: `Operator ${String(index)}`,
            password: STAGING_PASSWORD,
            role: 'approver',
            isAdmin: false,
          })
        : { id: existing.id, name };
    operators.push({ id: user.id, name });
  }
  await mkdir(config.stateDir, { recursive: true });
  const processes = new StagingProcesses(config);
  const disk = systemDiskSpace(config.workspaceDir);
  let minFreeBytes = await disk.freeBytes();
  const apiLatenciesMs: number[] = [];
  const mediaRuns: StagingSoakResult['mediaRuns'] = [];
  let workerKills = 0;
  let serverRestarts = 0;
  try {
    await processes.start();
    const owner = operators[0];
    if (owner === undefined) {
      throw new Error('staging soak created no operator');
    }
    const session = await loginOperator(processes.baseUrl, owner.name);
    const projectResponse = await httpRequest(processes.baseUrl, 'POST', '/api/projects', {
      session,
      payload: { name: 'Soak staging reels', priority: 'normal' },
    });
    apiLatenciesMs.push(projectResponse.latencyMs);
    if (projectResponse.statusCode !== 200) {
      throw new Error(`staging project creation failed: ${projectResponse.bodyText}`);
    }
    const projectBody = JSON.parse(projectResponse.bodyText) as { result?: { id?: string } };
    const projectId = projectBody.result?.id;
    if (typeof projectId !== 'string') {
      throw new Error('staging project creation returned no id');
    }
    const stationIds: string[] = [];
    for (const edit of edits) {
      const created = await httpRequest(processes.baseUrl, 'POST', '/api/edits', {
        session,
        payload: { projectId, title: edit.split('/').at(-1) ?? 'edit' },
      });
      apiLatenciesMs.push(created.latencyMs);
      if (created.statusCode !== 200) {
        throw new Error(`staging edit creation failed: ${created.bodyText}`);
      }
      const parsed = JSON.parse(created.bodyText) as { result?: { id?: string } };
      const editId = parsed.result?.id;
      if (typeof editId !== 'string') {
        throw new Error('staging edit creation returned no id');
      }
      const stations = await httpRequest(
        processes.baseUrl,
        'GET',
        `/api/edits/${editId}/stations`,
        { session },
      );
      apiLatenciesMs.push(stations.latencyMs);
      if (stations.statusCode !== 200) {
        throw new Error(`staging station read failed: ${stations.bodyText}`);
      }
      const stationBody = JSON.parse(stations.bodyText) as {
        result?: { stations?: { id?: string }[] };
      };
      const first = stationBody.result?.stations?.[0]?.id;
      if (typeof first !== 'string') {
        throw new Error(`staging server created no station line for edit ${editId}`);
      }
      stationIds.push(first);
    }
    const hours = Math.max(1, Math.ceil(config.durationHours));
    for (let hour = 0; hour < hours; hour += 1) {
      if (hour % config.durationHours >= 0 && hour % 2 === 1) {
        const pool = ['heavy', 'render', 'light', 'agent'][Math.floor(hour / 2) % 4] ?? 'heavy';
        await processes.killAndRestartWorker(pool);
        workerKills += 1;
      }
      if (Math.abs(hour - config.durationHours / 2) < 0.5 && hour > 0) {
        const pids = await processes.restartServer();
        serverRestarts += pids.before > 0 && pids.after > 0 && pids.before !== pids.after ? 1 : 0;
      }
      const editIndex = Math.min(edits.length - 1, Math.floor((hour / hours) * edits.length));
      const edit = edits[editIndex];
      if (edit !== undefined) {
        const startedAt = Date.now();
        const child = spawn(process.execPath, [CUTROOM_BIN, 'run', '--json', edit], {
          cwd: REPO_ROOT,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let mediaPeakMb = 0;
        const sampler = setInterval(() => {
          if (child.pid === undefined) {
            return;
          }
          try {
            mediaPeakMb = Math.max(mediaPeakMb, readPeakRssMb(child.pid));
          } catch {
            // Child exited between samples; its last reading stands.
          }
        }, 100);
        const status = await new Promise<number | null>((resolve) => {
          child.once('exit', (code) => {
            resolve(code);
          });
        });
        clearInterval(sampler);
        mediaRuns.push({
          edit,
          status: status ?? 1,
          peakMb: mediaPeakMb,
          seconds: (Date.now() - startedAt) / 1000,
        });
      }
      minFreeBytes = Math.min(minFreeBytes, await disk.freeBytes());
      // Operator actions use real HTTP and real wall delays; when the
      // server has no station lines for an edit the action records its
      // real refusal status rather than fabricating a passing action.
      const stationId = stationIds[Math.min(stationIds.length - 1, editIndex)];
      if (stationId !== undefined) {
        for (const kind of ['hold', 'note', 'direct-change', 'approve'] as const) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 200);
          });
          const path =
            kind === 'hold'
              ? `/api/stations/${stationId}/hold`
              : kind === 'note'
                ? `/api/stations/${stationId}/notes`
                : kind === 'direct-change'
                  ? `/api/stations/${stationId}/direct-change`
                  : `/api/stations/${stationId}/approve`;
          const payload =
            kind === 'note'
              ? { scope: 'range', startFrame: 0, endFrame: 30, topic: 'cut', text: 'Staging note.' }
              : kind === 'direct-change'
                ? { change: { kind: 'cue-toggle', cue: 'card-intro', enabled: false } }
                : kind === 'approve'
                  ? { reason: 'Staging approval.' }
                  : {};
          const response = await httpRequest(processes.baseUrl, 'POST', path, {
            session,
            payload,
          });
          apiLatenciesMs.push(response.latencyMs);
        }
      }
      if (hour < hours - 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, config.hourMs);
        });
      }
    }
    return {
      environment: 'staging-vm',
      durationHours: config.durationHours,
      edits: edits.length,
      drafts: draftResults.length,
      fakeDrafts: draftResults.filter((draft) => draft.adapter === 'fake').length,
      workerKills,
      serverRestarts,
      mediaRuns,
      memory: processes.peakMemoryMb().map((sample) => ({
        label: sample.label,
        peakMb: sample.peakMb,
        capMb: sample.capMb,
      })),
      minFreeBytes,
      apiLatenciesMs,
      completedAtIso: new Date().toISOString(),
    };
  } finally {
    await processes.stopAll();
  }
}
