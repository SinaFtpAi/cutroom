import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import {
  EditSchema,
  loadYamlWithSchema,
  stringifyYamlValue,
} from '../../packages/schema/src/index.js';
import type { Actor } from '../../packages/schema/src/index.js';
import {
  InMemoryStationStore,
  BoundedEventLog,
  EVENT_LOG_MAX_ENTRIES,
  FileAccountStore,
  createServerApp,
  draftStation,
} from '../../packages/server/src/index.js';
import type {
  AccountStore,
  EventLogRead,
  ServerApp,
  StationAgentAttemptOutcome,
  StationAgentAttemptRequest,
  StationDrafterPorts,
  StoredStreamEvent,
  StreamEventInput,
} from '../../packages/server/src/index.js';
import {
  buildAgentJob,
  createFakeAdapter,
  createSandbox,
  disposeSandbox,
} from '../../packages/agents/src/index.js';

import type {
  ChildRequest,
  ChildResponse,
  ServerChildMessage,
  SoakSetupPayload,
  SoakSetupResult,
} from './protocol.js';
import { SOAK_OPERATOR_PASSWORD } from './protocol.js';

/**
 * A bounded event log persisted as JSON lines on disk, so a restarted
 * server process replays events through the real `Last-Event-ID` SSE path
 * instead of relying on a shared in-memory object. The base class keeps
 * the public contract; this subclass reads and writes the file.
 */
class PersistentEventLog extends BoundedEventLog {
  readonly #filePath: string;
  readonly #maxEntries: number;
  #entries: StoredStreamEvent[] = [];
  #latest = 0;

  constructor(filePath: string, maxEntries: number = EVENT_LOG_MAX_ENTRIES) {
    super(maxEntries);
    this.#filePath = filePath;
    this.#maxEntries = maxEntries;
    if (existsSync(filePath)) {
      for (const line of readFileSync(filePath, 'utf8').split('\n')) {
        if (line.trim() === '') {
          continue;
        }
        const parsed = JSON.parse(line) as StoredStreamEvent;
        this.#entries.push(parsed);
        this.#latest = Math.max(this.#latest, parsed.seq);
      }
      while (this.#entries.length > this.#maxEntries) {
        this.#entries.shift();
      }
    }
  }

  override get size(): number {
    return this.#entries.length;
  }

  override get latestSeq(): number {
    return this.#latest;
  }

  override get oldestSeq(): number {
    return this.#entries[0]?.seq ?? this.#latest + 1;
  }

  override append(
    input: StreamEventInput,
    atIso: string = new Date().toISOString(),
  ): StoredStreamEvent {
    this.#latest += 1;
    const stored: StoredStreamEvent = {
      ...input,
      seq: this.#latest,
      at: atIso,
    };
    this.#entries.push(stored);
    while (this.#entries.length > this.#maxEntries) {
      this.#entries.shift();
    }
    mkdirSync(join(this.#filePath, '..'), { recursive: true });
    appendFileSync(this.#filePath, `${JSON.stringify(stored)}\n`, 'utf8');
    return stored;
  }

  override readAfter(afterSeq: number): EventLogRead {
    const gap = afterSeq > this.#latest || afterSeq + 1 < this.oldestSeq;
    return {
      events: this.#entries.filter((stored) => stored.seq > afterSeq),
      gap,
      latestSeq: this.#latest,
    };
  }
}

/**
 * Minimal story spec the station line can hold, note, direct-change and
 * approve over the real HTTP routes.
 *
 * @param title - Edit title.
 * @returns The fixture spec.
 */
function storySpec(title: string): Record<string, unknown> {
  return {
    version: 1,
    kind: 'story',
    preset: 'demo-en/story',
    title,
    sources: [{ id: 'A', path: 'footage/host.mp4' }],
    script: 'script.yaml',
    segments: [
      { id: 'L01', source: 'A', in: 0, out: 2.6 },
      { id: 'L02', source: 'A', in: 3, out: 5.6 },
    ],
    cues: [{ block: 'card-intro', at: { seconds: 0 }, layer: 'front' }],
  };
}

/**
 * Writes the source edit folder the station agent sandbox copies, with a
 * valid spec the fake adapter appends to during drafting.
 *
 * @param directory - Folder to create.
 */
function writeSourceEdit(directory: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'edit.yaml'),
    stringifyYamlValue(storySpec('Soak fixture edit')),
    'utf8',
  );
  writeFileSync(join(directory, 'script.yaml'), 'scenes: []\n', 'utf8');
}

/**
 * Reads one fixture edit's spec from its edit.yaml and validates it, so
 * the station line stores the same spec the media nodes run.
 *
 * @param sourceEditDir - Fixture edit folder holding edit.yaml.
 * @returns The validated spec as a plain record.
 */
function loadEditSpec(sourceEditDir: string): Record<string, unknown> {
  const file = join(sourceEditDir, 'edit.yaml');
  const loaded = loadYamlWithSchema(readFileSync(file, 'utf8'), EditSchema, {
    file,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    throw new Error(`fixture edit ${file} is invalid: ${JSON.stringify(loaded.findings)}`);
  }
  return loaded.data;
}

/**
 * Runs one real station draft pass through the deterministic fake agent
 * adapter, storing the agent's changed version and applying transitions
 * through the app's shared station store.
 *
 * @param app - Server app with its station store.
 * @param store - Shared station store the app was built over.
 * @param editId - Edit whose first station drafts.
 * @param sourceEditDir - Fixture edit source folder.
 * @param kind - Edit kind for the draft preset context.
 * @returns The drafted station id, name and station count.
 */
async function draftFirstStation(
  app: ServerApp,
  store: InMemoryStationStore,
  editId: string,
  sourceEditDir: string,
  kind: 'reel' | 'story' | 'youtube',
): Promise<{ stationId: string; station: string; stationsQueued: number; adapter: string }> {
  const stations = await app.stationService.listStationsForEdit(editId);
  const station = stations.find((candidate) => candidate.name === 'script') ?? stations[0];
  const edit = await store.getEdit(editId);
  if (station === undefined || edit === undefined) {
    throw new Error(`edit ${editId} has no station line or version`);
  }
  let counter = 0;
  let transitionCounter = 0;
  const runAgentAttempt = async (
    request: StationAgentAttemptRequest,
  ): Promise<StationAgentAttemptOutcome> => {
    const sandbox = await createSandbox({ sourceEditDir, contents: request.bundle });
    try {
      const adapter = createFakeAdapter({
        scenarioPath: join(process.cwd(), 'demo', 'agent-scenarios', `${request.station}.yaml`),
      });
      const job = buildAgentJob({
        id: request.runId,
        role: 'station',
        station: request.station,
        sandboxDir: sandbox.dir,
        bundle: sandbox.bundle,
        model: request.agent.model,
        account: request.agent.account ?? 'soak-fake-account',
        maxSeconds: request.agent.maxSeconds,
      });
      const result = await adapter.run(job, request.signal ?? new AbortController().signal);
      if (result.outcome !== 'changed') {
        throw new Error(`fake adapter for station ${request.station} ended ${result.outcome}`);
      }
      const editText = readFileSync(join(sandbox.dir, 'edit.yaml'), 'utf8');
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
          verdict: { status: 'lint-failed', findings: loaded.findings },
        };
      }
      counter += 1;
      const versionId = `${editId}-v${String(counter)}`;
      await store.saveVersion({
        id: versionId,
        editId: request.editId,
        parentId: request.parentVersionId,
        specSha256: createHash('sha256').update(editText, 'utf8').digest('hex'),
        spec: loaded.data,
        author: `agent:${request.runId}` as Actor,
        reason: result.summary,
        createdAt: new Date().toISOString(),
      });
      const stored = await store.getEdit(request.editId);
      if (stored !== undefined) {
        stored.latestVersionId = versionId;
        await store.saveEdit(stored);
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
      enqueueAgentJob: () => {
        counter += 1;
        return Promise.resolve({ jobId: `soak-agent-job-${String(counter)}` });
      },
    },
    runAgentAttempt,
    store: {
      applyStationTransition: async (transition) => {
        const current = await store.getStation(transition.stationId);
        if (current === undefined) {
          throw new Error(`missing station ${transition.stationId}`);
        }
        current.state = transition.toState;
        current.draftVersionId = transition.draftVersionId;
        current.rounds = transition.rounds;
        await store.saveStation(current);
        transitionCounter += 1;
        await store.appendEvent({
          id: `soak-station-event-${String(transitionCounter)}`,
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
      recordAgentRun: () => Promise.resolve(),
      recordIssueEvent: () => Promise.resolve(),
    },
    render: {
      renderDraft: (input) =>
        Promise.resolve({ outputHashes: { [input.station]: `hash-${input.station}` } }),
    },
    runChecks: () => Promise.resolve([]),
    now: () => new Date().toISOString(),
  };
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
      skillText: 'soak station skill',
      playbookText: '# soak playbook\n',
      preset: { version: 1, kind },
      agent: { adapter: 'fake', model: 'fake-model', account: 'soak-fake-account', maxSeconds: 30 },
    },
    ports,
  );
  if (outcome.status !== 'awaiting-approval') {
    throw new Error(`fake draft for edit ${editId} ended ${outcome.status}`);
  }
  return {
    stationId: station.id,
    station: station.name,
    stationsQueued: stations.length,
    adapter: 'fake',
  };
}

/**
 * Creates operators, projects, twenty edits, their station lines and fake
 * agent drafts inside this server process. Re-running after a process
 * restart rebuilds the in-memory project and station stores; accounts and
 * sessions persist in the FileAccountStore.
 *
 * @param app - Server app process.
 * @param store - Shared station store the app was built over.
 * @param payload - Operators, projects and edits to create.
 * @param sourceEditDir - Fixture edit source folder.
 * @returns Stable setup result with station ids for operator requests.
 */
async function runSetup(
  app: ServerApp,
  store: InMemoryStationStore,
  accountStore: AccountStore,
  payload: SoakSetupPayload,
  defaultSourceEditDir: string,
): Promise<SoakSetupResult> {
  const password = payload.password ?? SOAK_OPERATOR_PASSWORD;
  const operators: { id: string; name: string }[] = [];
  for (const name of payload.operatorNames) {
    const existing = await accountStore.findUserByName(name);
    const user =
      existing ??
      (await app.serverService.createUser({
        name,
        displayName: `Operator ${name}`,
        password,
        role: 'approver',
        isAdmin: false,
      }));
    operators.push({ id: user.id, name });
  }
  const owner = operators[0];
  if (owner === undefined) {
    throw new Error('soak setup has no operator accounts');
  }
  const projects: SoakSetupResult['projects'] = [];
  for (const project of payload.projects) {
    const created = await app.projectService.createProject({
      id: project.id,
      name: project.name,
      priority: project.priority,
      createdBy: owner.id,
    });
    for (const operator of operators.slice(1)) {
      await app.projectService.addMember(project.id, owner.id, false, operator.id, 'approver');
    }
    projects.push({
      id: created.id,
      name: created.name,
      priority: created.priority,
      edits: payload.edits.filter((edit) => edit.projectId === project.id).length,
    });
  }
  const edits: SoakSetupResult['edits'] = [];
  const drafts: SoakSetupResult['drafts'] = [];
  for (const edit of payload.edits) {
    const sourceEditDir = edit.sourceEditDir ?? defaultSourceEditDir;
    const kind = edit.kind ?? 'story';
    const spec =
      edit.sourceEditDir === undefined ? storySpec(edit.title) : loadEditSpec(sourceEditDir);
    await app.projectService.createEdit({
      id: edit.id,
      title: edit.title,
      projectId: edit.projectId,
      createdBy: owner.id,
    });
    await app.stationService.createEditStations({
      editId: edit.id,
      projectId: edit.projectId,
      title: edit.title,
      kind,
      spec,
      authorId: owner.id,
    });
    const drafted = await draftFirstStation(app, store, edit.id, sourceEditDir, kind);
    edits.push({
      id: edit.id,
      projectId: edit.projectId,
      title: edit.title,
      stationId: drafted.stationId,
      stationsQueued: drafted.stationsQueued,
    });
    drafts.push({
      editId: edit.id,
      stationId: drafted.stationId,
      station: drafted.station,
      adapter: drafted.adapter,
      stationsQueued: drafted.stationsQueued,
    });
  }
  return { operators, projects, edits, drafts };
}

const dataDir = process.argv[2] ?? process.cwd();
const eventLogPath = process.argv[3] ?? join(dataDir, 'event-log.jsonl');
const requestedPort = Number(process.argv[4] ?? '0');
const listenPort = Number.isInteger(requestedPort) && requestedPort >= 0 ? requestedPort : 0;
const sourceEditDir = join(dataDir, 'fixture-edit');
mkdirSync(dataDir, { recursive: true });
writeSourceEdit(sourceEditDir);

const store = new InMemoryStationStore();
const accountStore = new FileAccountStore(join(dataDir, 'accounts.json'));
const eventLog = new PersistentEventLog(eventLogPath);
const app = createServerApp({
  store: accountStore,
  stationStore: store,
  eventLog,
  mediaRoot: join(dataDir, 'media'),
  uploadStagingDir: join(dataDir, 'media', '.staging'),
  diskReserveBytes: 50_000_000_000,
  pollIntervalMs: 0,
});
await app.listen({ host: '127.0.0.1', port: listenPort });
const address = app.server.address();
const port = typeof address === 'object' && address !== null ? address.port : 0;
const ready: ServerChildMessage = { type: 'ready', port, pid: process.pid };
process.send?.(ready);

/**
 * Sends one IPC response to the parent orchestrator.
 *
 * @param response - Response message.
 */
function reply(response: ChildResponse): void {
  process.send?.(response);
}

process.on('message', (raw: unknown) => {
  const message = raw as ChildRequest;
  void (async () => {
    try {
      if (message.type === 'setup') {
        const result = await runSetup(app, store, accountStore, message.payload, sourceEditDir);
        reply({ type: 'response', id: message.id, ok: true, result });
        return;
      }
      if (message.type === 'publish-job') {
        const stored = await app.eventHub.publishJob(
          message.projectId,
          message.event as unknown as Parameters<ServerApp['eventHub']['publishJob']>[1],
        );
        reply({ type: 'response', id: message.id, ok: true, result: { seq: stored.seq } });
        return;
      }
      if (message.type === 'publish-progress') {
        const stored = await app.eventHub.publishProgress(
          message.projectId,
          message.event as unknown as Parameters<ServerApp['eventHub']['publishProgress']>[1],
        );
        reply({ type: 'response', id: message.id, ok: true, result: { seq: stored.seq } });
        return;
      }
      if (message.type === 'log-info') {
        reply({
          type: 'response',
          id: message.id,
          ok: true,
          result: { latestSeq: app.eventHub.log.latestSeq },
        });
        return;
      }
      await app.close();
      reply({ type: 'response', id: message.id, ok: true, result: { closed: true } });
      process.exit(0);
    } catch (error) {
      reply({
        type: 'response',
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
});
