import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { z } from 'zod';

import type {
  Asset,
  ExternalAsset,
  Finding,
  NodeContext,
  NodeKind,
  NodeSpec,
  PortType,
  ProgressEvent,
  RunState,
} from '../src/index.js';
import {
  ContentStore,
  CutwrightError,
  EDIT_RUNNING_CODE,
  EXECUTOR_ARGUMENT_CODE,
  EXECUTOR_INTERRUPTED_CODE,
  EXECUTOR_NODE_FAILED_CODE,
  GRAPH_KIND_NOT_IMPLEMENTED_CODE,
  LOCK_IO_CODE,
  FileLocks,
  NodeKindRegistry,
  finding,
  RUNSTATE_CORRUPT_CODE,
  buildPlan,
  cacheKey,
  executePlan,
  loadRunState,
  saveRunState,
  outputAssetKey,
} from '../src/index.js';

/** Repository root, resolved from this test file (`packages/core/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** `@cutwright/core` package root, the working directory for the kill child. */
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Vitest CLI of the root workspace, used to spawn the kill child. */
const vitestCliPath = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');

/** External source asset every sample plan starts from. */
const externalSource: ExternalAsset = {
  key: 'source-a',
  type: 'video',
  sha256: 'a'.repeat(64),
};

/**
 * The same external source as a full asset supplied to the executor: its
 * hash feeds cache keys, and fake nodes never read its path.
 */
const externalSourceAsset: Asset = {
  key: externalSource.key,
  type: externalSource.type,
  path: 'source-a',
  sha256: externalSource.sha256,
  bytes: 0,
  producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
};

/** Input assets supplied to every executor call in these tests. */
const externalInputAssets: Readonly<Record<string, Asset>> = {
  [externalSource.key]: externalSourceAsset,
};

/** Fixed instant the run-state clock returns in every executor test. */
const FIXED_NOW = '2026-12-10T00:00:00.000Z';

/** Silent logger handed to every node context in these tests. */
const silentLogger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

/**
 * Waits for one condition with a deadline, so a stuck concurrency gate
 * fails the test with a clear message instead of hanging the suite.
 *
 * @param condition - Returns true when the wait is over.
 * @param label - What is being waited for, in the failure message.
 * @returns Resolves once the condition holds.
 */
async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 5);
    });
  }
}

/**
 * Waits for a file to appear with a deadline, for child-process markers.
 *
 * @param filePath - File that must appear.
 * @param label - What is being waited for, in the failure message.
 * @returns Resolves once the file exists.
 */
async function waitForFile(filePath: string, label: string): Promise<void> {
  await waitFor(() => existsSync(filePath), label);
}

/**
 * Runs an async call expected to fail and returns the thrown error.
 *
 * @param run - The call expected to throw a {@link CutwrightError}.
 * @returns The caught error, typed for assertions on its finding code.
 */
async function catchCutwrightError(run: () => unknown): Promise<CutwrightError> {
  let caughtError: unknown = null;
  try {
    await run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  if (!(caughtError instanceof CutwrightError)) {
    throw new Error('expected a CutwrightError');
  }
  return caughtError;
}

/**
 * One recorded node execution interval: when a fake node entered and
 * left `execute`, for overlap assertions.
 */
interface ExecutionInterval {
  nodeId: string;
  startedAt: number;
  endedAt: number | null;
}

/**
 * A manual gate fake executions wait on, so overlap can be observed
 * deterministically instead of relying on sleeps.
 */
interface FakeGate {
  /** Resolves when the gate opens. */
  promise: Promise<void>;
  /** Opens the gate for every waiter. */
  open: () => void;
  /** Number of executions currently blocked on the gate. */
  inside: number;
}

/**
 * Creates a closed {@link FakeGate}.
 *
 * @returns The gate.
 */
function createGate(): FakeGate {
  let openGate = (): void => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    openGate = () => {
      resolvePromise();
    };
  });
  return {
    promise,
    open: () => {
      openGate();
    },
    inside: 0,
  };
}

/**
 * Options for {@link fakeNodeKind}.
 */
interface FakeKindOptions {
  /** Gate every execution waits on before finishing. */
  gate?: FakeGate;
  /** Counts executions across every node of this kind. */
  executions?: { count: number };
  /** Intervals recorded under each node id. */
  intervals?: ExecutionInterval[];
  /** Simulates an interrupted node: rejects as soon as the signal fires. */
  abortOnSignal?: boolean;
  /** Emits a node-progress frame update through the logger. */
  emitFrameProgress?: { framesDone: number; framesTotal: number };
  /** Content written to every output; defaults to the kind and port. */
  content?: string;
  /** Param-referenced files whose content hashes join the cache key. */
  paramFilePaths?: ((params: unknown) => string[]) | undefined;
  /** Finding added to the sink on every execution, like a QA failure. */
  findingToAdd?: Finding;
}

/**
 * Builds one fake node kind. Each execution writes `<port>.bin` files
 * into its temporary directory and returns assets pointing at them,
 * keyed by `outputAssetKey(nodeId, port)` derived from the params the
 * test passes (`params.nodeId` when present, else the kind name).
 *
 * @param kind - Kind name to register.
 * @param inputs - Input port names and types the kind declares.
 * @param outputs - Output port names and types the kind declares.
 * @param resources - Resource declaration (memory, heavy, GPU, 4K).
 * @param options - Execution hooks and counters.
 * @returns The fake kind, typed as a kind with unknown params.
 */
function fakeNodeKind(
  kind: string,
  inputs: Record<string, PortType>,
  outputs: Record<string, PortType>,
  resources: {
    heavy?: boolean;
    gpu?: 'required' | 'optional';
    memoryMb: number;
    decoders4k?: number;
  },
  options: FakeKindOptions = {},
): NodeKind<unknown, Record<string, PortType>> {
  return {
    kind,
    version: '1',
    params: z.unknown(),
    inputs,
    outputs,
    resources,
    deterministic: true,
    ...(options.paramFilePaths === undefined ? {} : { paramFilePaths: options.paramFilePaths }),
    execute: async (ctx: NodeContext<unknown>) => {
      if (options.executions !== undefined) {
        options.executions.count += 1;
      }
      const paramsRecord =
        typeof ctx.params === 'object' && ctx.params !== null
          ? (ctx.params as { nodeId?: unknown })
          : {};
      const nodeId = typeof paramsRecord.nodeId === 'string' ? paramsRecord.nodeId : kind;
      const interval: ExecutionInterval = {
        nodeId,
        startedAt: Date.now(),
        endedAt: null,
      };
      options.intervals?.push(interval);
      try {
        if (options.gate !== undefined) {
          options.gate.inside += 1;
          await options.gate.promise;
          options.gate.inside -= 1;
        }
        if (options.abortOnSignal === true) {
          await new Promise<void>((_resolvePromise, rejectPromise) => {
            if (ctx.signal.aborted) {
              rejectPromise(
                ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('aborted'),
              );
              return;
            }
            ctx.signal.addEventListener(
              'abort',
              () => {
                rejectPromise(
                  ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('aborted'),
                );
              },
              { once: true },
            );
          });
        }
        if (options.emitFrameProgress !== undefined) {
          ctx.log.info('frame progress', options.emitFrameProgress);
        }
        if (options.findingToAdd !== undefined) {
          ctx.findings.add({ ...options.findingToAdd });
        }
        const result: Record<string, Asset> = {};
        for (const [portName, portType] of Object.entries(outputs)) {
          const content = options.content ?? `${kind}-${portName}`;
          writeFileSync(join(ctx.tmpDir, `${portName}.bin`), content, 'utf8');
          result[portName] = {
            key: outputAssetKey(nodeId, portName),
            type: portType,
            path: join(ctx.tmpDir, `${portName}.bin`),
            sha256: '',
            bytes: Buffer.byteLength(content, 'utf8'),
            producedBy: { node: nodeId, kind, kindVersion: '1', inputs: [] },
          };
        }
        return result;
      } finally {
        interval.endedAt = Date.now();
      }
    },
  };
}

/**
 * Builds a plan of independent nodes fed by the external source, so
 * every node is ready at once and only resource guards throttle them.
 *
 * @param nodeIds - Node ids to create.
 * @param kindName - Kind every node instantiates.
 * @returns The node specs.
 */
function parallelSpecs(nodeIds: readonly string[], kindName: string): NodeSpec<unknown>[] {
  return nodeIds.map((nodeId) => ({
    id: nodeId,
    kind: kindName,
    params: { nodeId },
    inputs: { source: externalSource.key },
  }));
}

/**
 * Builds one chain spec: node ids linked in order, each consuming the
 * previous node's `video` output.
 *
 * @param nodeIds - Node ids in chain order.
 * @param kindName - Kind every node instantiates.
 * @returns The node specs.
 */
function chainSpecs(nodeIds: readonly string[], kindName: string): NodeSpec<unknown>[] {
  return nodeIds.map((nodeId, index) => {
    const previousNodeId = nodeIds[index - 1];
    return {
      id: nodeId,
      kind: kindName,
      params: { nodeId },
      inputs:
        previousNodeId === undefined
          ? { source: externalSource.key }
          : { video: outputAssetKey(previousNodeId, 'video') },
    };
  });
}

describe('executor resource guards (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-executor-test-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('never overlaps two heavy fake nodes', async () => {
    const gate = createGate();
    const intervals: ExecutionInterval[] = [];
    const heavyKind = fakeNodeKind(
      'heavy-fake',
      { source: 'video' },
      { video: 'video' },
      { heavy: true, memoryMb: 64 },
      { gate, intervals },
    );
    const registry = new NodeKindRegistry([heavyKind]);
    const plan = buildPlan(parallelSpecs(['heavy-a', 'heavy-b'], 'heavy-fake'), registry, {
      externalAssets: [externalSource],
    });
    const locks = new FileLocks({
      heavyLockPath: join(testDirectory, 'heavy.lock'),
      gpuLockPath: join(testDirectory, 'gpu.lock'),
    });

    const runPromise = executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      locks,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    await waitFor(() => gate.inside >= 1, 'first heavy node to start');
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 60);
    });
    expect(gate.inside).toBe(1);
    gate.open();
    const outcome = await runPromise;

    expect(outcome.exitCode).toBe(0);
    expect(intervals).toHaveLength(2);
    const [firstInterval, secondInterval] = intervals;
    expect(firstInterval?.endedAt).not.toBeNull();
    expect(secondInterval?.startedAt).toBeGreaterThanOrEqual(firstInterval?.endedAt ?? 0);
  });

  it('never overlaps two GPU fake nodes', async () => {
    const gate = createGate();
    const intervals: ExecutionInterval[] = [];
    const gpuKind = fakeNodeKind(
      'gpu-fake',
      { source: 'video' },
      { video: 'video' },
      { gpu: 'required', memoryMb: 64 },
      { gate, intervals },
    );
    const registry = new NodeKindRegistry([gpuKind]);
    const plan = buildPlan(parallelSpecs(['gpu-a', 'gpu-b'], 'gpu-fake'), registry, {
      externalAssets: [externalSource],
    });
    const locks = new FileLocks({
      heavyLockPath: join(testDirectory, 'heavy.lock'),
      gpuLockPath: join(testDirectory, 'gpu.lock'),
    });

    const runPromise = executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      locks,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    await waitFor(() => gate.inside >= 1, 'first GPU node to start');
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 60);
    });
    expect(gate.inside).toBe(1);
    gate.open();
    const outcome = await runPromise;

    expect(outcome.exitCode).toBe(0);
    expect(intervals).toHaveLength(2);
    const [firstInterval, secondInterval] = intervals;
    expect(firstInterval?.endedAt).not.toBeNull();
    expect(secondInterval?.startedAt).toBeGreaterThanOrEqual(firstInterval?.endedAt ?? 0);
  });

  it('throttles concurrency by the memory budget sum', async () => {
    const gate = createGate();
    const intervals: ExecutionInterval[] = [];
    const memoryKind = fakeNodeKind(
      'memory-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 400 },
      { gate, intervals },
    );
    const registry = new NodeKindRegistry([memoryKind]);
    const plan = buildPlan(parallelSpecs(['mem-a', 'mem-b', 'mem-c'], 'memory-fake'), registry, {
      externalAssets: [externalSource],
    });

    const runPromise = executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 3,
      memoryBudgetMb: 1000,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    // 1000 MB admits two 400 MB nodes; the third waits for a slot.
    await waitFor(() => gate.inside >= 2, 'two nodes inside the memory budget');
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 60);
    });
    expect(gate.inside).toBe(2);
    gate.open();
    const outcome = await runPromise;

    expect(outcome.exitCode).toBe(0);
    expect(intervals).toHaveLength(3);
  });

  it('runs at most one 4K decoder at a time', async () => {
    const gate = createGate();
    const intervals: ExecutionInterval[] = [];
    const decoderKind = fakeNodeKind(
      'decoder-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64, decoders4k: 1 },
      { gate, intervals },
    );
    const registry = new NodeKindRegistry([decoderKind]);
    const plan = buildPlan(parallelSpecs(['dec-a', 'dec-b'], 'decoder-fake'), registry, {
      externalAssets: [externalSource],
    });

    const runPromise = executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    await waitFor(() => gate.inside >= 1, 'first 4K decoder to start');
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 60);
    });
    expect(gate.inside).toBe(1);
    gate.open();
    const outcome = await runPromise;

    expect(outcome.exitCode).toBe(0);
    expect(intervals).toHaveLength(2);
    const [firstInterval, secondInterval] = intervals;
    expect(firstInterval?.endedAt).not.toBeNull();
    expect(secondInterval?.startedAt).toBeGreaterThanOrEqual(firstInterval?.endedAt ?? 0);
  });

  it('reuses a deterministic node from the cache and reruns a non-deterministic one', async () => {
    const deterministicExecutions = { count: 0 };
    const volatileExecutions = { count: 0 };
    const deterministicKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'det-fake',
        { source: 'video' },
        { video: 'video' },
        { memoryMb: 64 },
        { executions: deterministicExecutions },
      ),
      deterministic: true,
    };
    const volatileKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'volatile-fake',
        { source: 'video' },
        { video: 'video' },
        { memoryMb: 64 },
        { executions: volatileExecutions },
      ),
      deterministic: false,
    };
    const registry = new NodeKindRegistry([deterministicKind, volatileKind]);
    const plan = buildPlan(
      [
        {
          id: 'det-node',
          kind: 'det-fake',
          params: { nodeId: 'det-node' },
          inputs: { source: 'source-a' },
        },
        {
          id: 'volatile-node',
          kind: 'volatile-fake',
          params: { nodeId: 'volatile-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );

    const firstOutcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    expect(firstOutcome.exitCode).toBe(0);
    expect(deterministicExecutions.count).toBe(1);
    expect(volatileExecutions.count).toBe(1);

    const secondOutcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    expect(secondOutcome.exitCode).toBe(0);
    // The deterministic node came from the cache; the volatile one ran.
    expect(deterministicExecutions.count).toBe(1);
    expect(volatileExecutions.count).toBe(2);
    expect(secondOutcome.assets['det-node:video']?.path).toBe(
      firstOutcome.assets['det-node:video']?.path,
    );
    expect(secondOutcome.assets['det-node:video']?.sha256).toBe(
      firstOutcome.assets['det-node:video']?.sha256,
    );

    // Forcing the deterministic node ignores its cache entry; the
    // volatile node runs again as it always does.
    const forcedOutcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      forcedNodeIds: ['det-node'],
    });
    expect(forcedOutcome.exitCode).toBe(0);
    expect(deterministicExecutions.count).toBe(2);
    expect(volatileExecutions.count).toBe(3);

    // Disabling the cache ignores every entry the same way.
    const uncachedOutcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      noCache: true,
    });
    expect(uncachedOutcome.exitCode).toBe(0);
    expect(deterministicExecutions.count).toBe(3);
    expect(volatileExecutions.count).toBe(4);
  }, 20_000);

  it('reruns a node when a params-named file changes, via cacheInputHashes (finding 5)', async () => {
    const executions = { count: 0 };
    const partPath = join(editDirectory, 'part.bin');
    writeFileSync(partPath, 'part-version-1');
    const partsKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'parts-fake',
        { source: 'video' },
        { video: 'video' },
        { memoryMb: 64 },
        {
          executions,
        },
      ),
      deterministic: true,
      cacheInputHashes: (params: unknown): Promise<readonly string[]> => {
        const namedPath = (params as { partPath?: string }).partPath ?? '';
        return Promise.resolve([
          createHash('sha256').update(readFileSync(namedPath)).digest('hex'),
        ]);
      },
    };
    const registry = new NodeKindRegistry([partsKind]);
    const plan = buildPlan(
      [
        {
          id: 'parts-node',
          kind: 'parts-fake',
          params: { nodeId: 'parts-node', partPath },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const runOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };

    const firstOutcome = await executePlan(plan, runOptions);

    expect(firstOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);

    // Same params and input hashes: the cache serves the node again.
    const secondOutcome = await executePlan(plan, runOptions);
    expect(secondOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);
    expect(secondOutcome.state.nodes['parts-node']?.cacheKey).toBe(
      firstOutcome.state.nodes['parts-node']?.cacheKey,
    );

    // Replacing the params-named file at the same path changes the
    // extra hash, hence the cache key: the node must run again.
    writeFileSync(partPath, 'part-version-2');
    const thirdOutcome = await executePlan(plan, runOptions);
    expect(thirdOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(2);
    expect(thirdOutcome.state.nodes['parts-node']?.cacheKey).not.toBe(
      firstOutcome.state.nodes['parts-node']?.cacheKey,
    );
  });

  it('invalidates the cache when a param-referenced file changes at the same path (finding 1)', async () => {
    // Regression: cut-plan segments name their sources only by a
    // `sourcePath` param, so replacing a second source file at the
    // same path must miss the cache even though params and wired
    // input hashes are unchanged.
    const executions = { count: 0 };
    const firstSource = join(editDirectory, 'first.wav');
    const secondSource = join(editDirectory, 'second.wav');
    await writeFile(firstSource, 'first take', 'utf8');
    await writeFile(secondSource, 'second take one', 'utf8');
    const kind = fakeNodeKind(
      'measured-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      {
        executions,
        paramFilePaths: (params) => {
          const files = (params as { files?: unknown }).files;
          return Array.isArray(files)
            ? files.filter((entry): entry is string => typeof entry === 'string')
            : [];
        },
      },
    );
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'measure-node',
          kind: 'measured-fake',
          params: { nodeId: 'measure-node', files: [firstSource, secondSource] },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const run = (): Promise<Awaited<ReturnType<typeof executePlan>>> =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        cacheRootDir: join(editDirectory, 'cache-root'),
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      });

    await run();
    expect(executions.count).toBe(1);
    // Unchanged files: the cached result is reused.
    await run();
    expect(executions.count).toBe(1);
    // Replace the second source at the same path: cache must miss.
    await writeFile(secondSource, 'second take two', 'utf8');
    await run();
    expect(executions.count).toBe(2);
  });

  it('reuses a done node only when its cache key still matches, and never under noCache', async () => {
    // Fix round, finding 3: state reuse with no cache-key comparison
    // silently reused stale outputs after params changed, and
    // `--no-cache` did not rerun done nodes. No content-store cache
    // is configured here, so only the persisted state can satisfy a
    // rerun — exactly the path that was unsafe.
    const executions = { count: 0 };
    const kind = fakeNodeKind(
      'det-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([kind]);
    const planForFlavour = (flavour: string) =>
      buildPlan(
        [
          {
            id: 'det-node',
            kind: 'det-fake',
            params: { nodeId: 'det-node', flavour },
            inputs: { source: 'source-a' },
          },
        ],
        registry,
        { externalAssets: [externalSource] },
      );
    const runOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      runId: 'reuse-run',
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };

    const firstOutcome = await executePlan(planForFlavour('one'), runOptions);
    expect(firstOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);

    // Same plan, same run id: the done node resumes without rerunning.
    const resumedOutcome = await executePlan(planForFlavour('one'), runOptions);
    expect(resumedOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);

    // Changed params change the cache key, so the done record must
    // not be reused.
    const changedOutcome = await executePlan(planForFlavour('two'), runOptions);
    expect(changedOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(2);

    // `--no-cache` reruns done nodes even with a matching key.
    const uncachedOutcome = await executePlan(planForFlavour('two'), {
      ...runOptions,
      noCache: true,
    });
    expect(uncachedOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(3);
  });

  it('replays a cached node findings on reuse and on a cache hit (P3.09 fix round, finding 1)', async () => {
    // A node that finishes while adding an error finding (export QA
    // failing its checks while still shipping its report) must fail
    // every later run it satisfies: neither run-state reuse nor a
    // content-store cache hit may turn the failure into silence.
    const executions = { count: 0 };
    const qaFinding = finding('CR-E3003', {
      message: 'Export QA check failed.',
      data: { check: 'loudness' },
    });
    const kind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'qa-fake',
        { source: 'video' },
        { report: 'report' },
        { memoryMb: 64 },
        { executions, findingToAdd: qaFinding },
      ),
      deterministic: true,
    };
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'qa-node',
          kind: 'qa-fake',
          params: { nodeId: 'qa-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const runOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };

    const firstOutcome = await executePlan(plan, runOptions);

    expect(executions.count).toBe(1);
    expect(firstOutcome.findings.map((item) => item.code)).toEqual(['CR-E3003']);
    expect(firstOutcome.state.nodes['qa-node']?.findings?.map((item) => item.code)).toEqual([
      'CR-E3003',
    ]);

    // Second run: the done record is reused from run state, the node
    // does not execute again, and its finding still fails the run.
    const reusedOutcome = await executePlan(plan, runOptions);
    expect(executions.count).toBe(1);
    // The second run in this edit folder also surfaces the stale
    // run-lock takeover info (CR-I4301); the replayed QA failure is
    // the finding that must survive, pinned exactly on the record.
    expect(reusedOutcome.findings.map((item) => item.code)).toContain('CR-E3003');

    // Third run under a fresh run id and work dir: no state to reuse,
    // so the content-store cache hit must replay the stored finding.
    const freshWorkDir = join(testDirectory, 'work-fresh');
    await mkdir(freshWorkDir, { recursive: true });
    const cachedOutcome = await executePlan(plan, {
      ...runOptions,
      runId: 'cache-hit-run',
      workDir: freshWorkDir,
    });
    expect(executions.count).toBe(1);
    expect(cachedOutcome.findings.map((item) => item.code)).toContain('CR-E3003');
    expect(cachedOutcome.state.nodes['qa-node']?.findings?.map((item) => item.code)).toEqual([
      'CR-E3003',
    ]);
  });

  it('ignores run-state records for nodes outside a selected slice', async () => {
    const executions = { count: 0 };
    const kind = fakeNodeKind(
      'slice-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([kind]);
    const fullPlan = buildPlan(parallelSpecs(['slice-a', 'slice-b'], 'slice-fake'), registry, {
      externalAssets: [externalSource],
    });
    const runOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      runId: 'slice-run',
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };
    const fullOutcome = await executePlan(fullPlan, runOptions);
    expect(fullOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(2);

    const slicePlan = buildPlan(parallelSpecs(['slice-a'], 'slice-fake'), registry, {
      externalAssets: [externalSource],
    });
    const sliceOutcome = await executePlan(slicePlan, runOptions);
    expect(sliceOutcome.exitCode).toBe(0);
    // The slice reuses slice-a's done record instead of refusing the
    // run over slice-b's record, which the slice does not contain.
    expect(executions.count).toBe(2);
  });

  it('preserves records outside the plan when preservePreviousRecords is set (finding 3)', async () => {
    const executions = { count: 0 };
    const kind = fakeNodeKind(
      'preserve-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([kind]);
    const fullPlan = buildPlan(parallelSpecs(['keep-a', 'keep-b'], 'preserve-fake'), registry, {
      externalAssets: [externalSource],
    });
    const runOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      runId: 'preserve-run',
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };
    const fullOutcome = await executePlan(fullPlan, runOptions);
    expect(executions.count).toBe(2);

    const slicePlan = buildPlan(parallelSpecs(['keep-a'], 'preserve-fake'), registry, {
      externalAssets: [externalSource],
    });
    const sliceOutcome = await executePlan(slicePlan, {
      ...runOptions,
      previousState: fullOutcome.state,
      preservePreviousRecords: true,
    });
    expect(sliceOutcome.exitCode).toBe(0);
    // keep-a reused from the previous state; keep-b was never in the
    // slice plan, yet its record survives in the outcome and on disk
    // for a later resume instead of being erased by the slice.
    expect(executions.count).toBe(2);
    expect(sliceOutcome.state.nodes['keep-b']?.status).toBe('done');
    const persisted = await loadRunState(editDirectory, 'preserve-run');
    expect(persisted?.nodes['keep-b']?.status).toBe('done');
  });

  it('fails the run with CR-E4304 and marks the node failed when a node throws', async () => {
    const failingKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind('failing-fake', { source: 'video' }, { video: 'video' }, { memoryMb: 64 }),
      execute: (): Promise<Record<string, Asset>> => Promise.reject(new Error('boom')),
    };
    const registry = new NodeKindRegistry([failingKind]);
    const plan = buildPlan(
      [
        {
          id: 'failing-node',
          kind: 'failing-fake',
          params: { nodeId: 'failing-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );

    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        runId: 'fail-run',
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_NODE_FAILED_CODE);
    const persistedState = JSON.parse(
      await readFile(join(editDirectory, '.cutwright', 'runs', 'fail-run', 'state.json'), 'utf8'),
    ) as RunState;
    expect(persistedState.nodes['failing-node']?.status).toBe('failed');
  });

  it('marks a human gate node waiting-human and exits 3', async () => {
    const gateExecutions = { count: 0 };
    const gateKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'gate-fake',
        { source: 'video' },
        { video: 'video' },
        { memoryMb: 64 },
        { executions: gateExecutions },
      ),
      humanGate: true,
    };
    const registry = new NodeKindRegistry([gateKind]);
    const plan = buildPlan(
      [
        {
          id: 'picks-node',
          kind: 'gate-fake',
          params: { nodeId: 'picks-node' },
          inputs: { source: 'source-a' },
        },
        {
          id: 'after-node',
          kind: 'gate-fake',
          params: { nodeId: 'after-node' },
          inputs: { source: outputAssetKey('picks-node', 'video') },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );

    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.waitingNodeId).toBe('picks-node');
    // Neither the gate node nor its dependent may execute.
    expect(gateExecutions.count).toBe(0);
    expect(outcome.state.nodes['picks-node']?.status).toBe('waiting-human');
    expect(outcome.state.nodes['after-node']?.status).toBe('pending');
  });

  it('resumes past a human gate once its gate file exists', async () => {
    const gateFilePath = join(editDirectory, 'gate.txt');
    const executions = { count: 0 };
    const gateKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'gate-fake',
        { source: 'video' },
        { video: 'video' },
        { memoryMb: 64 },
        { executions },
      ),
      humanGate: true,
      humanGateFile: (params: unknown): string =>
        typeof params === 'object' && params !== null && 'gatePath' in params
          ? String(params.gatePath)
          : '',
    };
    const registry = new NodeKindRegistry([gateKind]);
    const plan = buildPlan(
      [
        {
          id: 'picks-node',
          kind: 'gate-fake',
          params: { nodeId: 'picks-node', gatePath: gateFilePath },
          inputs: { source: 'source-a' },
        },
        {
          id: 'after-node',
          kind: 'gate-fake',
          params: { nodeId: 'after-node', gatePath: gateFilePath },
          inputs: { source: outputAssetKey('picks-node', 'video') },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const execute = () =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 2,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      });

    const stopped = await execute();
    expect(stopped.exitCode).toBe(3);
    expect(executions.count).toBe(0);

    writeFileSync(gateFilePath, 'choices saved', 'utf8');
    const resumed = await execute();
    expect(resumed.exitCode).toBe(0);
    // The gate node and its dependent both ran on the resumed run.
    expect(executions.count).toBe(2);
    expect(resumed.state.nodes['picks-node']?.status).toBe('done');
    expect(resumed.state.nodes['after-node']?.status).toBe('done');
  });

  it('folds param file contents into the cache key so an in-place edit misses', async () => {
    const paramFilePath = join(editDirectory, 'params-note.txt');
    writeFileSync(paramFilePath, 'first version', 'utf8');
    const executions = { count: 0 };
    const baseKind = fakeNodeKind(
      'param-file-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const kind: NodeKind<unknown, Record<string, PortType>> = {
      ...baseKind,
      paramFilePaths: () => [paramFilePath],
    };
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'param-node',
          kind: 'param-file-fake',
          params: { nodeId: 'param-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const cacheRootDirectory = join(editDirectory, 'cache-root');
    const runOnce = (runId: string) =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        cacheRootDir: cacheRootDirectory,
        runId,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      });
    const first = await runOnce('param-run-1');
    expect(executions.count).toBe(1);
    const second = await runOnce('param-run-2');
    expect(executions.count).toBe(1);
    expect(second.state.nodes['param-node']?.cacheKey).toBe(
      first.state.nodes['param-node']?.cacheKey,
    );
    writeFileSync(paramFilePath, 'second version', 'utf8');
    const third = await runOnce('param-run-3');
    expect(executions.count).toBe(2);
    expect(third.state.nodes['param-node']?.cacheKey).not.toBe(
      first.state.nodes['param-node']?.cacheKey,
    );
  });

  it('binds a human gate cache key to the gate file and never publishes its action', async () => {
    const gateFilePath = join(editDirectory, 'gate-choices.txt');
    writeFileSync(gateFilePath, 'choices v1', 'utf8');
    const executions = { count: 0 };
    const baseKind = fakeNodeKind(
      'gate-cache-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const kind: NodeKind<unknown, Record<string, PortType>> = {
      ...baseKind,
      humanGate: true,
      humanGateFile: (params: unknown): string =>
        typeof params === 'object' && params !== null && 'gatePath' in params
          ? String(params.gatePath)
          : '',
    };
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'gate-node',
          kind: 'gate-cache-fake',
          params: { nodeId: 'gate-node', gatePath: gateFilePath },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const cacheRootDirectory = join(editDirectory, 'cache-root');
    const store = new ContentStore(cacheRootDirectory);
    const runOnce = (runId: string) =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        cacheRootDir: cacheRootDirectory,
        runId,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      });
    const first = await runOnce('gate-run-1');
    expect(first.exitCode).toBe(0);
    const firstKey = first.state.nodes['gate-node']?.cacheKey ?? '';
    expect(firstKey).toMatch(/^[0-9a-f]{64}$/);
    // The gate output depends on the gate file, which no input hash
    // covers: its action is never published for a stale hit to serve.
    expect(await store.getAction(firstKey)).toBeNull();
    writeFileSync(gateFilePath, 'choices v2', 'utf8');
    const second = await runOnce('gate-run-2');
    const secondKey = second.state.nodes['gate-node']?.cacheKey ?? '';
    expect(secondKey).not.toBe(firstKey);
    expect(executions.count).toBe(2);
    expect(await store.getAction(secondKey)).toBeNull();
  });

  it('emits node-start, node-progress and node-end progress events', async () => {
    const progressKind = fakeNodeKind(
      'progress-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { emitFrameProgress: { framesDone: 5, framesTotal: 10 } },
    );
    const registry = new NodeKindRegistry([progressKind]);
    const plan = buildPlan(
      [
        {
          id: 'progress-node',
          kind: 'progress-fake',
          params: { nodeId: 'progress-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const events: ProgressEvent[] = [];

    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      progress: {
        emit: (event) => {
          events.push(event);
        },
      },
    });

    expect(outcome.exitCode).toBe(0);
    expect(events.map((event) => event.type)).toEqual(['node-start', 'node-progress', 'node-end']);
    expect(events[1]).toMatchObject({ framesDone: 5, framesTotal: 10 });
    expect(events[2]?.framesDone).toBe(5);
    expect(events[2]?.framesTotal).toBe(10);
  });

  it('resets running nodes to pending when the signal fires and keeps done nodes on resume', async () => {
    const firstExecutions = { count: 0 };
    const firstKind = fakeNodeKind(
      'resume-first',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions: firstExecutions },
    );
    const slowKind = fakeNodeKind(
      'resume-slow',
      { video: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { abortOnSignal: true },
    );
    const registry = new NodeKindRegistry([firstKind, slowKind]);
    const plan = buildPlan(
      chainSpecs(['first-node', 'second-node'], 'resume-first').map((spec, index) =>
        index === 1 ? { ...spec, kind: 'resume-slow' } : spec,
      ),
      registry,
      { externalAssets: [externalSource] },
    );
    const controller = new AbortController();
    const cacheRootDirectory = join(editDirectory, 'cache-root');

    const runPromise = executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      runId: 'resume-run',
      cacheRootDir: cacheRootDirectory,
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      signal: controller.signal,
    });
    const interruptedAssertion = expect(runPromise).rejects.toBeInstanceOf(CutwrightError);
    // Wait until the persisted state itself shows the chain's first node
    // done and the second running, then abort: the second resets to
    // pending. Polling the state file (not a sleep) keeps this exact
    // under load, so the abort can only land mid-second-node.
    const resumeStatePath = join(editDirectory, '.cutwright', 'runs', 'resume-run', 'state.json');
    await waitFor(() => {
      try {
        const persistedState = JSON.parse(readFileSync(resumeStatePath, 'utf8')) as RunState;
        return (
          persistedState.nodes['first-node']?.status === 'done' &&
          persistedState.nodes['second-node']?.status === 'running'
        );
      } catch {
        return false;
      }
    }, 'first node done and second node running');
    controller.abort(new Error('interrupted'));
    await interruptedAssertion;

    const interruptedState = JSON.parse(
      await readFile(join(editDirectory, '.cutwright', 'runs', 'resume-run', 'state.json'), 'utf8'),
    ) as RunState;
    expect(interruptedState.nodes['first-node']?.status).toBe('done');
    expect(interruptedState.nodes['second-node']?.status).toBe('pending');
    // The interrupted node's partial output never reached a final name.
    expect(existsSync(join(workDirectory, 'second-node-video.bin'))).toBe(false);

    // Resume without the cache: the done node is reused from the
    // previous state, so only the interrupted node executes.
    const plainSecondKind = fakeNodeKind(
      'resume-slow',
      { video: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const resumeRegistry = new NodeKindRegistry([firstKind, plainSecondKind]);
    const firstBefore = firstExecutions.count;
    const resumed = await executePlan(plan, {
      registry: resumeRegistry,
      editDir: editDirectory,
      workDir: workDirectory,
      runId: 'resume-run',
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      previousState: interruptedState,
    });
    expect(resumed.exitCode).toBe(0);
    expect(firstExecutions.count).toBe(firstBefore);
    expect(resumed.state.nodes['second-node']?.status).toBe('done');
  });

  it('refuses a node larger than the memory budget', async () => {
    const bigKind = fakeNodeKind(
      'big-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 4096 },
    );
    const registry = new NodeKindRegistry([bigKind]);
    const plan = buildPlan(
      [
        {
          id: 'big-node',
          kind: 'big-fake',
          params: { nodeId: 'big-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );

    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_ARGUMENT_CODE);
  });

  it('refuses a jobs count below one', async () => {
    const plainKind = fakeNodeKind(
      'plain-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'plain-node',
          kind: 'plain-fake',
          params: { nodeId: 'plain-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );

    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 0,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_ARGUMENT_CODE);
  });
});

describe('edit run lock (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-lock-test-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('refuses with CR-E4301 when the edit lock is held by a live process', async () => {
    const plainKind = fakeNodeKind(
      'lock-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'lock-node',
          kind: 'lock-fake',
          params: { nodeId: 'lock-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    // A live holder is a real flock on the persistent run-lock file,
    // not only a record naming a live pid: the record alone never
    // proves a holder (R5b P1 blocker 2).
    const heldLocks = new FileLocks();
    const heldHandle = await heldLocks.acquireRunLock(editDirectory, new AbortController().signal);
    try {
      const error = await catchCutwrightError(() =>
        executePlan(plan, {
          registry,
          editDir: editDirectory,
          workDir: workDirectory,
          jobs: 1,
          memoryBudgetMb: 1024,
          rate: { num: 30, den: 1 },
          log: silentLogger,
          now: () => FIXED_NOW,
          inputAssets: externalInputAssets,
        }),
      );
      expect(error.finding.code).toBe(EDIT_RUNNING_CODE);
      expect(error.finding.data?.pid).toBe(process.pid);
    } finally {
      await heldHandle.release();
    }
  });

  it('takes over a stale edit lock with an info finding', async () => {
    const plainKind = fakeNodeKind(
      'stale-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'stale-node',
          kind: 'stale-fake',
          params: { nodeId: 'stale-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const cutwrightDirectory = join(editDirectory, '.cutwright');
    await mkdir(cutwrightDirectory, { recursive: true });
    await writeFile(
      join(cutwrightDirectory, 'lock'),
      `${JSON.stringify({ pid: 2_147_483_647, host: hostname() })}\n`,
      'utf8',
    );

    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });

    expect(outcome.exitCode).toBe(0);
    const staleFindings = outcome.findings.filter((entry) => entry.code === 'CR-I4301');
    expect(staleFindings).toHaveLength(1);
    expect(staleFindings[0]?.severity).toBe('info');
  });
});

describe('run state persistence (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-state-test-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('persists state.json atomically and loads it back', async () => {
    const plainKind = fakeNodeKind(
      'state-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'state-node',
          kind: 'state-fake',
          params: { nodeId: 'state-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );

    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      runId: 'state-run',
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    expect(outcome.exitCode).toBe(0);

    const statePath = join(editDirectory, '.cutwright', 'runs', 'state-run', 'state.json');
    const persisted = JSON.parse(await readFile(statePath, 'utf8')) as RunState;
    expect(persisted.nodes['state-node']?.status).toBe('done');
    expect(persisted.nodes['state-node']?.updatedAt).toBe(FIXED_NOW);
    expect(persisted.nodes['state-node']?.cacheKey).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted.nodes['state-node']?.outputHashes?.video).toMatch(/^[0-9a-f]{64}$/);
    // The atomic temp file next to state.json must not linger.
    expect(existsSync(`${statePath}.tmp`)).toBe(false);
  });

  it('rejects a corrupt previous state file with CR-E4302', async () => {
    const plainKind = fakeNodeKind(
      'state-fake-2',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'state-node-2',
          kind: 'state-fake-2',
          params: { nodeId: 'state-node-2' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const runDirectory = join(editDirectory, '.cutwright', 'runs', 'broken-run');
    await mkdir(runDirectory, { recursive: true });
    await writeFile(join(runDirectory, 'state.json'), 'not json', 'utf8');

    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        runId: 'broken-run',
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(RUNSTATE_CORRUPT_CODE);
  });

  it('stores node outputs in the content store under their cache key', async () => {
    const plainKind = fakeNodeKind(
      'store-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { content: 'stored-video' },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'store-node',
          kind: 'store-fake',
          params: { nodeId: 'store-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const cacheRootDirectory = join(editDirectory, 'cache-root');

    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: cacheRootDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });

    expect(outcome.exitCode).toBe(0);
    const record = outcome.state.nodes['store-node'];
    expect(record?.cacheKey).toMatch(/^[0-9a-f]{64}$/);
    const store = new ContentStore(cacheRootDirectory);
    const entry = await store.getAction(record?.cacheKey ?? '');
    expect(entry?.outputs.video).toBe(record?.outputHashes?.video);
    const blobBytes = await store.readBlob(entry?.outputs.video ?? '');
    expect(blobBytes?.toString('utf8')).toBe('stored-video');
    const expectedKey = cacheKey({
      kind: 'store-fake',
      kindVersion: '1',
      params: { nodeId: 'store-node' },
      inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
      tools: {},
      rate: { num: 30, den: 1 },
    });
    expect(record?.cacheKey).toBe(expectedKey);
  });
});

describe('kill and resume (P1.10)', () => {
  let testDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-kill-test-'));
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('completes after SIGINT mid-node with no partial outputs', async () => {
    const harnessDirectory = testDirectory;
    const editDirectory = join(harnessDirectory, 'edit');
    const workDirectory = join(harnessDirectory, 'work');
    await mkdir(workDirectory, { recursive: true });

    const childProcess = spawn(
      process.execPath,
      [vitestCliPath, 'run', 'test/executor-child.test.ts'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          CUTWRIGHT_KILL_CHILD_DIR: harnessDirectory,
          COVERAGE_ENFORCE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
    let stderr = '';
    childProcess.stderr.setEncoding('utf8');
    childProcess.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const childDone = new Promise<{ code: number | null; signal: string | null }>(
      (resolvePromise, rejectPromise) => {
        childProcess.on('error', rejectPromise);
        childProcess.on('close', (code, signal) => {
          resolvePromise({ code, signal });
        });
      },
    );

    await waitForFile(join(harnessDirectory, 'slow-started'), 'kill child slow node to start');
    await waitForFile(join(harnessDirectory, 'first-done'), 'kill child first node to finish');
    // Signal the worker running the slow node, not the vitest parent:
    // the parent would tear the worker down before the interrupted
    // node's reset to pending is persisted.
    const workerPid = Number(readFileSync(join(harnessDirectory, 'child-pid'), 'utf8').trim());
    process.kill(workerPid, 'SIGINT');
    const firstOutcome = await childDone;
    expect(firstOutcome.code).not.toBe(0);
    expect(stderr).not.toContain('unhandled');

    // No partial slow-node output may be visible under a final name.
    expect(existsSync(join(workDirectory, 'second-video.bin'))).toBe(false);

    const interruptedState = JSON.parse(
      await readFile(join(editDirectory, '.cutwright', 'runs', 'kill-run', 'state.json'), 'utf8'),
    ) as RunState;
    expect(interruptedState.nodes.first?.status).toBe('done');
    expect(interruptedState.nodes.second?.status).toBe('pending');

    // Rerun with the resume trigger present: the run completes. The
    // child reuses its fast node from the persisted state (it writes
    // `first-done` again only if it re-executes; the state already
    // proves reuse when the run exits 0 without the marker moving).
    writeFileSync(join(harnessDirectory, 'resume'), 'go', 'utf8');
    const secondChild = spawn(
      process.execPath,
      [vitestCliPath, 'run', 'test/executor-child.test.ts'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          CUTWRIGHT_KILL_CHILD_DIR: harnessDirectory,
          COVERAGE_ENFORCE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
    let secondStderr = '';
    secondChild.stderr.setEncoding('utf8');
    secondChild.stderr.on('data', (chunk: string) => {
      secondStderr += chunk;
    });
    const secondDone = await new Promise<{ code: number | null }>(
      (resolvePromise, rejectPromise) => {
        secondChild.on('error', rejectPromise);
        secondChild.on('close', (code) => {
          resolvePromise({ code });
        });
      },
    );
    expect(secondDone.code, secondStderr).toBe(0);
    expect(existsSync(join(workDirectory, 'second-video.bin'))).toBe(true);
  }, 30_000);
});

describe('executor optional inputs', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-executor-optional-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('resolves an optional input only when the plan wires it', async () => {
    // The grade node's optional matte port: unwired plans execute
    // with just the required input; wired plans hand the node the
    // extra asset in its context inputs.
    const seenInputPorts: string[][] = [];
    const baseKind = fakeNodeKind(
      'optional-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const kind: NodeKind<unknown, Record<string, PortType>> = {
      ...baseKind,
      optionalInputs: { matte: 'matte' },
      execute: async (ctx: NodeContext<unknown>) => {
        seenInputPorts.push(Object.keys(ctx.inputs).sort());
        return baseKind.execute(ctx);
      },
    };
    const registry = new NodeKindRegistry([kind]);
    const matteExternal: ExternalAsset = {
      key: 'matte-a',
      type: 'matte',
      sha256: 'b'.repeat(64),
    };
    const matteAsset: Asset = {
      key: matteExternal.key,
      type: 'matte',
      path: 'matte-a',
      sha256: matteExternal.sha256,
      bytes: 0,
      producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
    };
    const unwiredPlan = buildPlan(
      [
        {
          id: 'bare-node',
          kind: 'optional-fake',
          params: { nodeId: 'bare-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const wiredPlan = buildPlan(
      [
        {
          id: 'wired-node',
          kind: 'optional-fake',
          params: { nodeId: 'wired-node' },
          inputs: { source: 'source-a', matte: 'matte-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource, matteExternal] },
    );
    const baseOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      noCache: true,
    } as const;
    const bareOutcome = await executePlan(unwiredPlan, {
      ...baseOptions,
      inputAssets: externalInputAssets,
    });
    expect(bareOutcome.exitCode).toBe(0);
    const wiredOutcome = await executePlan(wiredPlan, {
      ...baseOptions,
      inputAssets: { ...externalInputAssets, 'matte-a': matteAsset },
    });
    expect(wiredOutcome.exitCode).toBe(0);
    expect(seenInputPorts).toEqual([['source'], ['matte', 'source']]);
  });

  it('hashes a wired optional input into the cache key, proven by execution counts', async () => {
    // Same node id and same params in both plans, so only the matte
    // wiring can tell their cache keys apart: with the cache on, a
    // wired run must not reuse the unwired run's entry, and each
    // wiring must hit its own entry on repeat. Reverting the
    // optional-port hash in the executor keeps the noCache test
    // above green but fails the count assertions here.
    const executions = { count: 0 };
    const baseKind = fakeNodeKind(
      'optional-cache-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const kind: NodeKind<unknown, Record<string, PortType>> = {
      ...baseKind,
      optionalInputs: { matte: 'matte' },
    };
    const registry = new NodeKindRegistry([kind]);
    const matteExternal: ExternalAsset = {
      key: 'matte-a',
      type: 'matte',
      sha256: 'b'.repeat(64),
    };
    const matteAsset: Asset = {
      key: matteExternal.key,
      type: 'matte',
      path: 'matte-a',
      sha256: matteExternal.sha256,
      bytes: 0,
      producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
    };
    const sharedParams = { nodeId: 'shared-node' };
    const unwiredPlan = buildPlan(
      [
        {
          id: 'shared-node',
          kind: 'optional-cache-fake',
          params: sharedParams,
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const wiredPlan = buildPlan(
      [
        {
          id: 'shared-node',
          kind: 'optional-cache-fake',
          params: sharedParams,
          inputs: { source: 'source-a', matte: 'matte-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource, matteExternal] },
    );
    const cacheOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
    } as const;

    const unwiredOutcome = await executePlan(unwiredPlan, {
      ...cacheOptions,
      inputAssets: externalInputAssets,
    });
    expect(unwiredOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);

    const wiredOutcome = await executePlan(wiredPlan, {
      ...cacheOptions,
      inputAssets: { ...externalInputAssets, 'matte-a': matteAsset },
    });
    expect(wiredOutcome.exitCode).toBe(0);
    // The wired matte hashed into the key: this ran, not reused.
    expect(executions.count).toBe(2);

    const wiredRepeat = await executePlan(wiredPlan, {
      ...cacheOptions,
      inputAssets: { ...externalInputAssets, 'matte-a': matteAsset },
    });
    expect(wiredRepeat.exitCode).toBe(0);
    expect(executions.count).toBe(2);
    expect(wiredRepeat.assets['shared-node:video']?.sha256).toBe(
      wiredOutcome.assets['shared-node:video']?.sha256,
    );

    const unwiredRepeat = await executePlan(unwiredPlan, {
      ...cacheOptions,
      inputAssets: externalInputAssets,
    });
    expect(unwiredRepeat.exitCode).toBe(0);
    expect(executions.count).toBe(2);
    expect(unwiredRepeat.assets['shared-node:video']?.sha256).toBe(
      unwiredOutcome.assets['shared-node:video']?.sha256,
    );
  });
});

describe('executor optional socket names in cache keys', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-executor-sockets-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('misses the cache when a different optional socket carries the same hash', async () => {
    // Matte and poster assets share one content hash, so bare ordered
    // hash lists coincide for both wirings ([hash, source]); only
    // (port name, hash) pairs tell them apart. Swapping which socket
    // is wired must re-run, and each wiring must then hit its own entry.
    const executions = { count: 0 };
    const baseKind = fakeNodeKind(
      'socket-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const kind: NodeKind<unknown, Record<string, PortType>> = {
      ...baseKind,
      optionalInputs: { matte: 'matte', poster: 'image' },
    };
    const registry = new NodeKindRegistry([kind]);
    const sharedExternal: ExternalAsset = {
      key: 'shared-a',
      type: 'matte',
      sha256: 'b'.repeat(64),
    };
    const matteAsset: Asset = {
      key: 'matte-a',
      type: 'matte',
      path: 'matte-a',
      sha256: 'b'.repeat(64),
      bytes: 0,
      producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
    };
    const posterAsset: Asset = {
      key: 'poster-a',
      type: 'image',
      path: 'poster-a',
      sha256: 'b'.repeat(64),
      bytes: 0,
      producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
    };
    const sharedParams = { nodeId: 'shared-node' };
    const mattePlan = buildPlan(
      [
        {
          id: 'shared-node',
          kind: 'socket-fake',
          params: sharedParams,
          inputs: { source: 'source-a', matte: 'matte-a' },
        },
      ],
      registry,
      {
        externalAssets: [
          externalSource,
          { key: 'matte-a', type: 'matte', sha256: sharedExternal.sha256 },
          { key: 'poster-a', type: 'image', sha256: sharedExternal.sha256 },
        ],
      },
    );
    const posterPlan = buildPlan(
      [
        {
          id: 'shared-node',
          kind: 'socket-fake',
          params: sharedParams,
          inputs: { source: 'source-a', poster: 'poster-a' },
        },
      ],
      registry,
      {
        externalAssets: [
          externalSource,
          { key: 'matte-a', type: 'matte', sha256: sharedExternal.sha256 },
          { key: 'poster-a', type: 'image', sha256: sharedExternal.sha256 },
        ],
      },
    );
    const cacheOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
    } as const;

    await executePlan(mattePlan, {
      ...cacheOptions,
      inputAssets: { ...externalInputAssets, 'matte-a': matteAsset },
    });
    expect(executions.count).toBe(1);

    await executePlan(posterPlan, {
      ...cacheOptions,
      inputAssets: { ...externalInputAssets, 'poster-a': posterAsset },
    });
    // Different socket, same hash: this ran, not reused.
    expect(executions.count).toBe(2);

    await executePlan(posterPlan, {
      ...cacheOptions,
      inputAssets: { ...externalInputAssets, 'poster-a': posterAsset },
    });
    expect(executions.count).toBe(2);

    await executePlan(mattePlan, {
      ...cacheOptions,
      inputAssets: { ...externalInputAssets, 'matte-a': matteAsset },
    });
    expect(executions.count).toBe(2);
  });
});

describe('executor validation (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-executor-validation-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  /**
   * Builds a one-node plan and registry around a plain fake kind.
   *
   * @returns The registry and plan for the single node.
   */
  function plainPlan(): {
    registry: NodeKindRegistry;
    plan: ReturnType<typeof buildPlan>;
  } {
    const plainKind = fakeNodeKind(
      'validation-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'validation-node',
          kind: 'validation-fake',
          params: { nodeId: 'validation-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    return { registry, plan };
  }

  it('refuses a non-positive memory budget', async () => {
    const { registry, plan } = plainPlan();
    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 0,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_ARGUMENT_CODE);
  });

  it('refuses an unsafe run id', async () => {
    const { registry, plan } = plainPlan();
    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        runId: '../evil',
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_ARGUMENT_CODE);
  });

  it('refuses a run whose signal is already aborted', async () => {
    const { registry, plan } = plainPlan();
    const controller = new AbortController();
    controller.abort(new Error('already interrupted'));
    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
        signal: controller.signal,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_INTERRUPTED_CODE);
  });

  it('refuses a node kind the registry does not know', async () => {
    const registry = new NodeKindRegistry([]);
    const error = await catchCutwrightError(() =>
      executePlan(
        {
          nodes: [{ id: 'ghost-node', kind: 'ghost-kind', params: {}, inputs: {} }],
          edges: [],
          targets: ['ghost-node'],
        },
        {
          registry,
          editDir: editDirectory,
          workDir: workDirectory,
          jobs: 1,
          memoryBudgetMb: 1024,
          rate: { num: 30, den: 1 },
          log: silentLogger,
          now: () => FIXED_NOW,
          inputAssets: externalInputAssets,
        },
      ),
    );
    expect(error.finding.code).toBe(GRAPH_KIND_NOT_IMPLEMENTED_CODE);
  });

  it('refuses a previous state naming a node outside the plan', async () => {
    const { registry, plan } = plainPlan();
    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
        previousState: { nodes: { ghost: { status: 'pending' } } },
      }),
    );
    expect(error.finding.code).toBe(RUNSTATE_CORRUPT_CODE);
  });

  it('refuses a node input nobody supplied an asset for', async () => {
    const { registry, plan } = plainPlan();
    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_ARGUMENT_CODE);
  });
});

describe('cache miss handling (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-cache-miss-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('materializes a cache hit into a fresh work dir and reruns on a damaged entry', async () => {
    const executions = { count: 0 };
    const cacheKind = fakeNodeKind(
      'cache-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions, content: 'cache-video' },
    );
    const registry = new NodeKindRegistry([cacheKind]);
    const plan = buildPlan(
      [
        {
          id: 'cache-node',
          kind: 'cache-fake',
          params: { nodeId: 'cache-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const cacheRootDirectory = join(editDirectory, 'cache-root');
    const freshWorkDirectory = join(testDirectory, 'work2');
    await mkdir(freshWorkDirectory, { recursive: true });
    const runOptions = {
      registry,
      editDir: editDirectory,
      cacheRootDir: cacheRootDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 } as const,
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };

    const firstOutcome = await executePlan(plan, { ...runOptions, workDir: workDirectory });
    expect(firstOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);

    // A fresh work folder has no published file, so the hit copies the
    // blob onto the published name instead of executing.
    const secondOutcome = await executePlan(plan, {
      ...runOptions,
      workDir: freshWorkDirectory,
    });
    expect(secondOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);
    expect(readFileSync(join(freshWorkDirectory, 'cache-node-video.bin'), 'utf8')).toBe(
      'cache-video',
    );

    const store = new ContentStore(cacheRootDirectory);
    const firstRecord = firstOutcome.state.nodes['cache-node'];
    const blobHash = firstRecord?.outputHashes?.video ?? '';
    await unlink(store.blobPath(blobHash));
    const thirdOutcome = await executePlan(plan, {
      ...runOptions,
      workDir: freshWorkDirectory,
    });
    expect(thirdOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(2);

    // An action entry that no longer names the output is a miss too:
    // the node reruns rather than serving an asset of the wrong port.
    const thirdRecord = thirdOutcome.state.nodes['cache-node'];
    const restoredBlobHash = thirdRecord?.outputHashes?.video ?? '';
    await store.putAction(thirdRecord?.cacheKey ?? '', { other: restoredBlobHash });
    const fourthOutcome = await executePlan(plan, {
      ...runOptions,
      workDir: freshWorkDirectory,
    });
    expect(fourthOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(3);
  });

  it('rewrites stale published bytes on a cache hit instead of trusting the file name', async () => {
    const executions = { count: 0 };
    const cacheKind = fakeNodeKind(
      'stale-cache-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions, content: 'cached-video' },
    );
    const registry = new NodeKindRegistry([cacheKind]);
    const plan = buildPlan(
      [
        {
          id: 'stale-cache-node',
          kind: 'stale-cache-fake',
          params: { nodeId: 'stale-cache-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const cacheRootDirectory = join(editDirectory, 'cache-root');
    const runOptions = {
      registry,
      editDir: editDirectory,
      cacheRootDir: cacheRootDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 } as const,
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };

    // First run fills the content store and publishes the node's output.
    const firstOutcome = await executePlan(plan, { ...runOptions, workDir: workDirectory });
    expect(firstOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);
    const cachedHash = firstOutcome.assets['stale-cache-node:video']?.sha256;
    expect(cachedHash).toMatch(/^[0-9a-f]{64}$/);

    // A different run once left unrelated bytes under the same published
    // name. The cache hit must replace them with the cached blob rather
    // than accept the stale file because its path exists.
    const staleWorkDirectory = join(testDirectory, 'stale-work');
    const stalePublishedPath = join(staleWorkDirectory, 'stale-cache-node-video.bin');
    await mkdir(staleWorkDirectory, { recursive: true });
    await writeFile(stalePublishedPath, 'stale-video-from-another-run', 'utf8');

    const hitOutcome = await executePlan(plan, { ...runOptions, workDir: staleWorkDirectory });
    expect(hitOutcome.exitCode).toBe(0);
    expect(executions.count).toBe(1);
    expect(await readFile(stalePublishedPath, 'utf8')).toBe('cached-video');
    expect(hitOutcome.assets['stale-cache-node:video']?.sha256).toBe(cachedHash);
    // No temporary sibling may survive the atomic replacement.
    expect(await readdir(staleWorkDirectory)).toEqual(['stale-cache-node-video.bin']);
  });
});

describe('node contract failures (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-contract-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('fails a node that returns no declared output', async () => {
    const emptyKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind('empty-fake', { source: 'video' }, { video: 'video' }, { memoryMb: 64 }),
      execute: (): Promise<Record<string, Asset>> => Promise.resolve({}),
    };
    const registry = new NodeKindRegistry([emptyKind]);
    const plan = buildPlan(
      [
        {
          id: 'empty-node',
          kind: 'empty-fake',
          params: { nodeId: 'empty-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_NODE_FAILED_CODE);
  });

  it('fails a node that returns an output outside its temporary directory', async () => {
    const outsidePath = join(testDirectory, 'outside.bin');
    const outsideKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind('outside-fake', { source: 'video' }, { video: 'video' }, { memoryMb: 64 }),
      execute: (): Promise<Record<string, Asset>> => {
        writeFileSync(outsidePath, 'outside-video', 'utf8');
        const asset: Asset = {
          key: outputAssetKey('outside-node', 'video'),
          type: 'video',
          path: outsidePath,
          sha256: '',
          bytes: Buffer.byteLength('outside-video', 'utf8'),
          producedBy: { node: 'outside-node', kind: 'outside-fake', kindVersion: '1', inputs: [] },
        };
        return Promise.resolve({ video: asset });
      },
    };
    const registry = new NodeKindRegistry([outsideKind]);
    const plan = buildPlan(
      [
        {
          id: 'outside-node',
          kind: 'outside-fake',
          params: { nodeId: 'outside-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const error = await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe(EXECUTOR_NODE_FAILED_CODE);
    expect(existsSync(join(workDirectory, 'outside-node-video.bin'))).toBe(false);
  });

  it('forwards frame progress from every log level and collects node findings', async () => {
    const levelKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind('level-fake', { source: 'video' }, { video: 'video' }, { memoryMb: 64 }),
      execute: (ctx): Promise<Record<string, Asset>> => {
        ctx.log.debug('frame progress', { framesDone: 2, framesTotal: 4 });
        ctx.log.warn('frame progress', { framesDone: 3, framesTotal: 4 });
        ctx.log.error('frame progress', { framesDone: 4, framesTotal: 4 });
        ctx.findings.add({
          code: 'CR-I4301',
          severity: 'info',
          message: 'A note from the node.',
          hint: 'Nothing to fix.',
        });
        writeFileSync(join(ctx.tmpDir, 'video.bin'), 'level-video', 'utf8');
        const asset: Asset = {
          key: outputAssetKey('level-node', 'video'),
          type: 'video',
          path: join(ctx.tmpDir, 'video.bin'),
          sha256: '',
          bytes: Buffer.byteLength('level-video', 'utf8'),
          producedBy: { node: 'level-node', kind: 'level-fake', kindVersion: '1', inputs: [] },
        };
        return Promise.resolve({ video: asset });
      },
    };
    const registry = new NodeKindRegistry([levelKind]);
    const plan = buildPlan(
      [
        {
          id: 'level-node',
          kind: 'level-fake',
          params: { nodeId: 'level-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const events: ProgressEvent[] = [];
    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      progress: {
        emit: (event) => {
          events.push(event);
        },
      },
    });
    expect(outcome.exitCode).toBe(0);
    expect(events.map((event) => event.type)).toEqual([
      'node-start',
      'node-progress',
      'node-progress',
      'node-progress',
      'node-end',
    ]);
    expect(events.at(-1)).toMatchObject({ framesDone: 4, framesTotal: 4 });
    expect(outcome.findings).toHaveLength(1);
    expect(outcome.findings[0]?.message).toBe('A note from the node.');
  });

  it('rebuilds a done asset from a previous record without published paths', async () => {
    const executions = { count: 0 };
    const plainKind = fakeNodeKind(
      'fallback-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'only-node',
          kind: 'fallback-fake',
          params: { nodeId: 'only-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const fallbackContent = 'fallback-fake-video';
    writeFileSync(join(workDirectory, 'only-node-video.bin'), fallbackContent, 'utf8');
    const fallbackHash = createHash('sha256').update(fallbackContent, 'utf8').digest('hex');
    const fallbackCacheKey = cacheKey({
      kind: 'fallback-fake',
      kindVersion: '1',
      params: { nodeId: 'only-node' },
      inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
      tools: {},
      rate: { num: 30, den: 1 },
    });
    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      previousState: {
        nodes: {
          'only-node': {
            status: 'done',
            cacheKey: fallbackCacheKey,
            outputHashes: { video: fallbackHash },
          },
        },
      },
    });
    expect(outcome.exitCode).toBe(0);
    expect(executions.count).toBe(0);
    expect(outcome.assets['only-node:video']?.path).toBe(
      join(workDirectory, 'only-node-video.bin'),
    );
    expect(outcome.assets['only-node:video']?.sha256).toBe(fallbackHash);
  });
});

describe('run state persistence helpers (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-runstate-'));
    editDirectory = join(testDirectory, 'edit');
    await mkdir(editDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('round-trips a saved state through loadRunState', async () => {
    const stateToSave: RunState = {
      nodes: {
        'full-node': {
          status: 'done',
          updatedAt: FIXED_NOW,
          cacheKey: 'c'.repeat(64),
          outputHashes: { video: 'd'.repeat(64) },
          outputPaths: { video: 'out/full-node-video.bin' },
          outputBytes: { video: 3 },
        },
        'bare-node': { status: 'pending' },
      },
    };
    await saveRunState(editDirectory, 'direct-run', stateToSave);
    const loadedState = await loadRunState(editDirectory, 'direct-run');
    expect(loadedState).toEqual(stateToSave);
    expect(Object.keys(loadedState?.nodes['bare-node'] ?? {})).toEqual(['status']);
    expect(await loadRunState(editDirectory, 'no-such-run')).toBeNull();
  });

  it('rejects a state file with the wrong shape', async () => {
    const runDirectory = join(editDirectory, '.cutwright', 'runs', 'bad-shape');
    await mkdir(runDirectory, { recursive: true });
    await writeFile(
      join(runDirectory, 'state.json'),
      '{"nodes":{"x":{"status":"bogus"}}}\n',
      'utf8',
    );
    const error = await catchCutwrightError(() => loadRunState(editDirectory, 'bad-shape'));
    expect(error.finding.code).toBe(RUNSTATE_CORRUPT_CODE);
  });

  it('reports a state path that is a directory as an io failure', async () => {
    await mkdir(join(editDirectory, '.cutwright', 'runs', 'dir-state', 'state.json'), {
      recursive: true,
    });
    const error = await catchCutwrightError(() => loadRunState(editDirectory, 'dir-state'));
    expect(error.finding.code).toBe('CR-E4303');
  });

  it('reports a save under a blocked runs directory as an io failure', async () => {
    await writeFile(join(editDirectory, '.cutwright'), 'not a directory', 'utf8');
    const error = await catchCutwrightError(() =>
      saveRunState(editDirectory, 'blocked-run', { nodes: {} }),
    );
    expect(error.finding.code).toBe('CR-E4303');
  });
});

describe('file lock edge cases (P1.10)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-locks-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  /**
   * Builds a one-node plan for the lock edge-case runs.
   *
   * @returns The registry and plan for the single node.
   */
  function lockPlan(): {
    registry: NodeKindRegistry;
    plan: ReturnType<typeof buildPlan>;
  } {
    const plainKind = fakeNodeKind(
      'edge-lock-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([plainKind]);
    const plan = buildPlan(
      [
        {
          id: 'edge-node',
          kind: 'edge-lock-fake',
          params: { nodeId: 'edge-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    return { registry, plan };
  }

  it('takes over corrupt run lock files with an info finding', async () => {
    const { registry, plan } = lockPlan();
    const cutwrightDirectory = join(editDirectory, '.cutwright');
    await mkdir(cutwrightDirectory, { recursive: true });
    for (const corruptBody of ['not json', '{}']) {
      await writeFile(join(cutwrightDirectory, 'lock'), `${corruptBody}\n`, 'utf8');
      const outcome = await executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      });
      expect(outcome.exitCode).toBe(0);
      expect(outcome.findings.filter((entry) => entry.code === 'CR-I4301')).toHaveLength(1);
    }
  });

  it('takes over a run lock held on another host', async () => {
    const { registry, plan } = lockPlan();
    const cutwrightDirectory = join(editDirectory, '.cutwright');
    await mkdir(cutwrightDirectory, { recursive: true });
    await writeFile(
      join(cutwrightDirectory, 'lock'),
      `${JSON.stringify({ pid: process.pid, host: 'other-host' })}\n`,
      'utf8',
    );
    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.findings.filter((entry) => entry.code === 'CR-I4301')).toHaveLength(1);
  });

  it('reports lock filesystem failures and aborted waits with CR-E4303', async () => {
    const directoryLockPath = join(testDirectory, 'heavy-dir.lock');
    await mkdir(directoryLockPath, { recursive: true });
    const directoryLocks = new FileLocks({ heavyLockPath: directoryLockPath });
    const directoryError = await catchCutwrightError(() =>
      directoryLocks.acquireHeavy(new AbortController().signal),
    );
    expect(directoryError.finding.code).toBe(LOCK_IO_CODE);

    await writeFile(join(testDirectory, 'blocker'), 'not a directory', 'utf8');
    const blockedLocks = new FileLocks({
      heavyLockPath: join(testDirectory, 'blocker', 'heavy.lock'),
    });
    const blockedError = await catchCutwrightError(() =>
      blockedLocks.acquireHeavy(new AbortController().signal),
    );
    expect(blockedError.finding.code).toBe(LOCK_IO_CODE);

    const waitingLocks = new FileLocks({
      heavyLockPath: join(testDirectory, 'waiting-heavy.lock'),
      gpuLockPath: join(testDirectory, 'waiting-gpu.lock'),
    });
    const heldHandle = await waitingLocks.acquireHeavy(new AbortController().signal);
    const abortedController = new AbortController();
    abortedController.abort(new Error('already interrupted'));
    const abortedError = await catchCutwrightError(() =>
      waitingLocks.acquireHeavy(abortedController.signal),
    );
    expect(abortedError.finding.code).toBe(LOCK_IO_CODE);
    await heldHandle.release();
  });

  it('lets exactly one of two concurrent acquirers take the heavy lock', async () => {
    const lockPath = join(testDirectory, 'concurrent-heavy.lock');
    const locks = new FileLocks({ heavyLockPath: lockPath });
    const controller = new AbortController();
    const firstAcquire = locks.acquireHeavy(controller.signal);
    const secondAcquire = locks.acquireHeavy(controller.signal);
    const winner = await Promise.race([
      firstAcquire.then((handle) => ({ which: 'first' as const, handle })),
      secondAcquire.then((handle) => ({ which: 'second' as const, handle })),
    ]);
    const loserPromise = winner.which === 'first' ? secondAcquire : firstAcquire;
    // The losing acquirer is still waiting on the winner's flock.
    let loserSettled = false;
    void loserPromise.then(() => {
      loserSettled = true;
    });
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 60);
    });
    expect(loserSettled).toBe(false);
    await winner.handle.release();
    const loserHandle = await loserPromise;
    await loserHandle.release();
    // The flock protocol never unlinks: the persistent inode stays
    // for the next contender, on either side of the language boundary.
    expect(existsSync(lockPath)).toBe(true);
  });

  it('releases by unlocking, never by unlinking the persistent lock file', async () => {
    const lockPath = join(testDirectory, 'owned-heavy.lock');
    const locks = new FileLocks({ heavyLockPath: lockPath });
    const handle = await locks.acquireHeavy(new AbortController().signal);
    // An outsider overwriting the diagnostic record cannot forge or
    // steal the flock: release simply drops it.
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, host: hostname(), token: 'other-token' })}\n`,
      'utf8',
    );
    await handle.release();
    expect(existsSync(lockPath)).toBe(true);
    const reacquired = await locks.acquireHeavy(new AbortController().signal);
    await reacquired.release();
    await rm(lockPath, { force: true });
  });
});

describe('R5b P1 executor regressions', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-r5b-executor-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  /**
   * Builds the upstream/downstream registry and plan used by the
   * resume tests: `up-node` (source to video) then `down-node`.
   *
   * @param upExecutions - Counter for upstream executions.
   * @param downExecutions - Counter for downstream executions.
   * @returns The registry and plan.
   */
  function resumeChain(upExecutions: { count: number }, downExecutions: { count: number }) {
    const upKind = fakeNodeKind(
      'r5b-up',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions: upExecutions },
    );
    const downKind = fakeNodeKind(
      'r5b-down',
      { video: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions: downExecutions },
    );
    const registry = new NodeKindRegistry([upKind, downKind]);
    const plan = buildPlan(
      [
        {
          id: 'up-node',
          kind: 'r5b-up',
          params: { nodeId: 'up-node' },
          inputs: { source: externalSource.key },
        },
        {
          id: 'down-node',
          kind: 'r5b-down',
          params: { nodeId: 'down-node' },
          inputs: { video: outputAssetKey('up-node', 'video') },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    return { registry, plan };
  }

  it('reruns a resumed node whose published output was tampered with', async () => {
    const upExecutions = { count: 0 };
    const downExecutions = { count: 0 };
    const { registry, plan } = resumeChain(upExecutions, downExecutions);
    const first = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      runId: 'r5b-resume',
    });
    expect(first.exitCode).toBe(0);
    const upPath = first.assets['up-node:video']?.path ?? '';
    await writeFile(upPath, 'tampered-bytes', 'utf8');

    const second = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      runId: 'r5b-resume',
      previousState: first.state,
    });
    expect(second.exitCode).toBe(0);
    expect(upExecutions.count).toBe(2);
    expect(await readFile(upPath, 'utf8')).toBe('r5b-up-video');
    // The rerun reproduced the same bytes, so the downstream key is
    // unchanged and its verified record is reused.
    expect(downExecutions.count).toBe(1);
  });

  it('reruns a resumed node when its input hash changed and when its output vanished', async () => {
    const upExecutions = { count: 0 };
    const downExecutions = { count: 0 };
    const { registry, plan } = resumeChain(upExecutions, downExecutions);
    const first = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      runId: 'r5b-resume-2',
    });
    const changedInputs = {
      [externalSource.key]: { ...externalSourceAsset, sha256: 'b'.repeat(64) },
    };
    const second = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: changedInputs,
      runId: 'r5b-resume-2',
      previousState: first.state,
    });
    expect(second.exitCode).toBe(0);
    expect(upExecutions.count).toBe(2);

    const downPath = second.assets['down-node:video']?.path ?? '';
    await unlink(downPath);
    const third = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: changedInputs,
      runId: 'r5b-resume-2',
      previousState: second.state,
    });
    expect(third.exitCode).toBe(0);
    expect(upExecutions.count).toBe(2);
    expect(downExecutions.count).toBe(2);
    expect(await readFile(downPath, 'utf8')).toBe('r5b-down-video');
  });

  it('includes the normalized execution rate in the cache key', async () => {
    const executions = { count: 0 };
    const cacheKind = fakeNodeKind(
      'r5b-rate',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([cacheKind]);
    const plan = buildPlan(
      [
        {
          id: 'rate-node',
          kind: 'r5b-rate',
          params: { nodeId: 'rate-node' },
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const cacheRootDirectory = join(editDirectory, 'cache-root');
    const baseOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      cacheRootDir: cacheRootDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    };
    await executePlan(plan, { ...baseOptions, rate: { num: 30, den: 1 } });
    await executePlan(plan, { ...baseOptions, rate: { num: 30000, den: 1001 } });
    expect(executions.count).toBe(2);
    // 60/2 normalizes to 30/1, so it hits the first entry again.
    await executePlan(plan, { ...baseOptions, rate: { num: 60, den: 2 } });
    expect(executions.count).toBe(2);
  });

  it('validates node params before any lock and executes with parsed values', async () => {
    const capturedParams: unknown[] = [];
    const strictKind: NodeKind<{ gain: number }, Record<string, PortType>> = {
      kind: 'r5b-strict',
      version: '1',
      params: z.strictObject({ gain: z.number().default(3) }),
      inputs: { source: 'video' },
      outputs: { video: 'video' },
      resources: { memoryMb: 64 },
      deterministic: true,
      execute: (ctx) => {
        capturedParams.push(ctx.params);
        writeFileSync(join(ctx.tmpDir, 'video.bin'), 'strict-video', 'utf8');
        return Promise.resolve({
          video: {
            key: outputAssetKey('strict-node', 'video'),
            type: 'video',
            path: join(ctx.tmpDir, 'video.bin'),
            sha256: '',
            bytes: 13,
            producedBy: { node: 'strict-node', kind: 'r5b-strict', kindVersion: '1', inputs: [] },
          },
        });
      },
    };
    let runLockCalls = 0;
    const countingLocks = {
      acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
      acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
      acquireRunLock: () => {
        runLockCalls += 1;
        return Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() });
      },
    };
    const registry = new NodeKindRegistry([strictKind]);
    const badPlan = buildPlan(
      [
        {
          id: 'strict-node',
          kind: 'r5b-strict',
          params: { gain: 'loud' },
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const error = await catchCutwrightError(() =>
      executePlan(badPlan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        locks: countingLocks,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(error.finding.code).toBe('CR-E4307');
    expect(error.finding.data?.node).toBe('strict-node');
    expect(runLockCalls).toBe(0);
    expect(capturedParams).toEqual([]);

    const goodPlan = buildPlan(
      [
        {
          id: 'strict-node',
          kind: 'r5b-strict',
          params: {},
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const outcome = await executePlan(goodPlan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      locks: countingLocks,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    expect(outcome.exitCode).toBe(0);
    expect(capturedParams).toEqual([{ gain: 3 }]);
  });

  it('keeps cleanup and published outputs inside the work dir for a traversal node id', async () => {
    const escapeDirectory = join(testDirectory, 'escape-target');
    await mkdir(escapeDirectory, { recursive: true });
    await writeFile(join(escapeDirectory, 'keep.txt'), 'keep-me', 'utf8');
    const executions = { count: 0 };
    const traversalKind = fakeNodeKind(
      'r5b-traversal',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([traversalKind]);
    const nodeId = '../../escape-target';
    const plan = buildPlan(
      [
        {
          id: nodeId,
          kind: 'r5b-traversal',
          params: { nodeId },
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
    });
    expect(outcome.exitCode).toBe(0);
    expect(await readFile(join(escapeDirectory, 'keep.txt'), 'utf8')).toBe('keep-me');
    const publishedPath = outcome.assets[`${nodeId}:video`]?.path ?? '';
    expect(resolve(publishedPath).startsWith(`${resolve(workDirectory)}${sep}`)).toBe(true);
    expect(await readFile(publishedPath, 'utf8')).toBe('r5b-traversal-video');
  });

  it('leaves no partial final outputs when a multi-port publish fails midway', async () => {
    const audioFinalPath = join(workDirectory, 'atomic-node-audio.bin');
    await mkdir(audioFinalPath, { recursive: true });
    await writeFile(join(audioFinalPath, 'keep.txt'), 'directory-keep', 'utf8');
    await writeFile(join(workDirectory, 'atomic-node-video.bin'), 'previous-video', 'utf8');
    const multiKind = fakeNodeKind(
      'r5b-atomic',
      { source: 'video' },
      { video: 'video', audio: 'audio' },
      { memoryMb: 64 },
    );
    const registry = new NodeKindRegistry([multiKind]);
    const plan = buildPlan(
      [
        {
          id: 'atomic-node',
          kind: 'r5b-atomic',
          params: { nodeId: 'atomic-node' },
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    await catchCutwrightError(() =>
      executePlan(plan, {
        registry,
        editDir: editDirectory,
        workDir: workDirectory,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => FIXED_NOW,
        inputAssets: externalInputAssets,
      }),
    );
    expect(await readFile(join(workDirectory, 'atomic-node-video.bin'), 'utf8')).toBe(
      'previous-video',
    );
    expect(await readFile(join(audioFinalPath, 'keep.txt'), 'utf8')).toBe('directory-keep');
  });

  it('advances a human gate once its file appears and reruns it when the file changes', async () => {
    const gatePath = join(testDirectory, 'choices.json');
    const gateExecutions = { count: 0 };
    const afterExecutions = { count: 0 };
    const gateKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'r5b-gate',
        { source: 'video' },
        { video: 'video' },
        { memoryMb: 64 },
        { executions: gateExecutions },
      ),
      humanGate: true,
      humanGateFile: (params) => {
        if (typeof params !== 'object' || params === null || !('gatePath' in params)) {
          return undefined;
        }
        const gatePathValue: unknown = (params as { gatePath?: unknown }).gatePath;
        return typeof gatePathValue === 'string' ? gatePathValue : undefined;
      },
    };
    const afterKind = fakeNodeKind(
      'r5b-after-gate',
      { video: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions: afterExecutions },
    );
    const registry = new NodeKindRegistry([gateKind, afterKind]);
    const plan = buildPlan(
      [
        {
          id: 'gate-node',
          kind: 'r5b-gate',
          params: { nodeId: 'gate-node', gatePath },
          inputs: { source: externalSource.key },
        },
        {
          id: 'after-node',
          kind: 'r5b-after-gate',
          params: { nodeId: 'after-node' },
          inputs: { video: outputAssetKey('gate-node', 'video') },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const baseOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      runId: 'r5b-gate-run',
    };
    const waiting = await executePlan(plan, baseOptions);
    expect(waiting.exitCode).toBe(3);
    expect(gateExecutions.count).toBe(0);

    await writeFile(gatePath, 'choices-v1', 'utf8');
    const advanced = await executePlan(plan, { ...baseOptions, previousState: waiting.state });
    expect(advanced.exitCode).toBe(0);
    expect(gateExecutions.count).toBe(1);
    expect(afterExecutions.count).toBe(1);

    await writeFile(gatePath, 'choices-v2-changed', 'utf8');
    const rerun = await executePlan(plan, { ...baseOptions, previousState: advanced.state });
    expect(rerun.exitCode).toBe(0);
    expect(gateExecutions.count).toBe(2);
    expect(afterExecutions.count).toBe(1);
  });

  it('admits exactly one concurrent run-lock holder and never unlinks the lock file', async () => {
    const locks = new FileLocks();
    const heldHandle = await locks.acquireRunLock(editDirectory, new AbortController().signal);
    const error = await catchCutwrightError(() =>
      locks.acquireRunLock(editDirectory, new AbortController().signal),
    );
    expect(error.finding.code).toBe(EDIT_RUNNING_CODE);
    await heldHandle.release();
    const lockPath = join(editDirectory, '.cutwright', 'lock');
    expect(existsSync(lockPath)).toBe(true);
    const reacquired = await locks.acquireRunLock(editDirectory, new AbortController().signal);
    await reacquired.release();
    expect(existsSync(lockPath)).toBe(true);
  });
});

describe('codex review fixes (P3.09)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-executor-codex-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
    await mkdir(editDirectory, { recursive: true });
    await mkdir(workDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  it('keeps every filesystem operation inside the work directory for a traversal node id', async () => {
    const sentinelDirectory = join(testDirectory, 'evil-node');
    await mkdir(sentinelDirectory, { recursive: true });
    await writeFile(join(sentinelDirectory, 'keep.txt'), 'keep me', 'utf8');
    const executions = { count: 0 };
    const kind = fakeNodeKind(
      'evil-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: '../../evil-node',
          kind: 'evil-fake',
          params: { nodeId: '../../evil-node' },
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      locks: new FileLocks({
        heavyLockPath: join(testDirectory, 'heavy.lock'),
        gpuLockPath: join(testDirectory, 'gpu.lock'),
      }),
    });
    expect(executions.count).toBe(1);
    expect(readFileSync(join(sentinelDirectory, 'keep.txt'), 'utf8')).toBe('keep me');
    const publishedPaths = Object.values(outcome.assets)
      .filter((asset) => asset.producedBy.node === '../../evil-node')
      .map((asset) => asset.path);
    for (const publishedPath of publishedPaths) {
      expect(resolve(publishedPath).startsWith(`${resolve(workDirectory)}/`)).toBe(true);
    }
  });

  it('reruns a resumed node whose published bytes no longer match the recorded hash', async () => {
    const executions = { count: 0 };
    const kind = fakeNodeKind(
      'tamper-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'tamper-node',
          kind: 'tamper-fake',
          params: { nodeId: 'tamper-node' },
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const locks = new FileLocks({
      heavyLockPath: join(testDirectory, 'heavy.lock'),
      gpuLockPath: join(testDirectory, 'gpu.lock'),
    });
    const options = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 } as const,
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      locks,
    };
    const first = await executePlan(plan, { ...options, runId: 'tamper-run' });
    const publishedPath = first.assets['tamper-node:video']?.path ?? '';
    expect(publishedPath).not.toBe('');
    await writeFile(publishedPath, 'tampered bytes', 'utf8');
    const second = await executePlan(plan, {
      ...options,
      runId: 'tamper-run',
      previousState: first.state,
    });
    expect(executions.count).toBe(2);
    expect(readFileSync(publishedPath, 'utf8')).toBe('tamper-fake-video');
    expect(second.assets['tamper-node:video']?.sha256).toBe(
      first.assets['tamper-node:video']?.sha256,
    );
  });

  it('restores tampered published bytes from the content store on resume instead of rerunning', async () => {
    const executions = { count: 0 };
    const kind = fakeNodeKind(
      'restore-fake',
      { source: 'video' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions },
    );
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'restore-node',
          kind: 'restore-fake',
          params: { nodeId: 'restore-node' },
          inputs: { source: externalSource.key },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const locks = new FileLocks({
      heavyLockPath: join(testDirectory, 'heavy.lock'),
      gpuLockPath: join(testDirectory, 'gpu.lock'),
    });
    const options = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 } as const,
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      locks,
      cacheRootDir: testDirectory,
    };
    const first = await executePlan(plan, { ...options, runId: 'restore-run' });
    const publishedPath = first.assets['restore-node:video']?.path ?? '';
    await writeFile(publishedPath, 'tampered bytes', 'utf8');
    const second = await executePlan(plan, {
      ...options,
      runId: 'restore-run',
      previousState: first.state,
    });
    expect(executions.count).toBe(1);
    expect(readFileSync(publishedPath, 'utf8')).toBe('restore-fake-video');
    expect(second.assets['restore-node:video']?.sha256).toBe(
      first.assets['restore-node:video']?.sha256,
    );
  });

  it('leaves a human gate waiting, completes it from a valid choices file, and keys reuse on the choices hash', async () => {
    const choicesPath = join(testDirectory, 'choices.json');
    const producerExecutions = { count: 0 };
    const gateExecutions = { count: 0 };
    const downstreamExecutions = { count: 0 };
    const producerKind = fakeNodeKind(
      'words-producer',
      { source: 'video' },
      { words: 'words' },
      { memoryMb: 64 },
      { executions: producerExecutions },
    );
    const gateKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind(
        'picks-fake',
        { words: 'words' },
        { words: 'words' },
        { memoryMb: 64 },
        { executions: gateExecutions },
      ),
      humanGate: true,
    };
    const downstreamKind = fakeNodeKind(
      'downstream-fake',
      { words: 'words' },
      { video: 'video' },
      { memoryMb: 64 },
      { executions: downstreamExecutions },
    );
    const registry = new NodeKindRegistry([producerKind, gateKind, downstreamKind]);
    const plan = buildPlan(
      [
        {
          id: 'producer',
          kind: 'words-producer',
          params: { nodeId: 'producer' },
          inputs: { source: externalSource.key },
        },
        {
          id: 'picks-node',
          kind: 'picks-fake',
          params: { nodeId: 'picks-node', choicesPath },
          inputs: { words: outputAssetKey('producer', 'words') },
        },
        {
          id: 'after-node',
          kind: 'downstream-fake',
          params: { nodeId: 'after-node' },
          inputs: { words: outputAssetKey('picks-node', 'words') },
        },
      ],
      registry,
      { externalAssets: [externalSource] },
    );
    const locks = new FileLocks({
      heavyLockPath: join(testDirectory, 'heavy.lock'),
      gpuLockPath: join(testDirectory, 'gpu.lock'),
    });
    const baseOptions = {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 } as const,
      log: silentLogger,
      now: () => FIXED_NOW,
      inputAssets: externalInputAssets,
      locks,
    };
    const waiting = await executePlan(plan, { ...baseOptions, runId: 'gate-run' });
    expect(waiting.exitCode).toBe(3);
    expect(waiting.waitingNodeId).toBe('picks-node');
    expect(downstreamExecutions.count).toBe(0);

    const approvedWords = {
      words: [
        { text: 'hello', start: 0, end: 0.5 },
        { text: 'world', start: 0.5, end: 1 },
      ],
    };
    await writeFile(choicesPath, `${JSON.stringify(approvedWords)}\n`, 'utf8');
    const completed = await executePlan(plan, {
      ...baseOptions,
      runId: 'gate-run',
      previousState: waiting.state,
    });
    expect(completed.exitCode).toBe(0);
    expect(gateExecutions.count).toBe(0);
    expect(downstreamExecutions.count).toBe(1);
    const gateWordsPath = completed.assets['picks-node:words']?.path ?? '';
    expect(JSON.parse(readFileSync(gateWordsPath, 'utf8'))).toEqual(approvedWords);

    const reused = await executePlan(plan, {
      ...baseOptions,
      runId: 'gate-run',
      previousState: completed.state,
    });
    expect(reused.exitCode).toBe(0);
    expect(downstreamExecutions.count).toBe(1);

    await writeFile(
      choicesPath,
      `${JSON.stringify({ words: [{ text: 'changed', start: 0, end: 1 }] })}\n`,
      'utf8',
    );
    const changed = await executePlan(plan, {
      ...baseOptions,
      runId: 'gate-run',
      previousState: reused.state,
    });
    expect(changed.exitCode).toBe(0);
    expect(downstreamExecutions.count).toBe(2);
  });
});
