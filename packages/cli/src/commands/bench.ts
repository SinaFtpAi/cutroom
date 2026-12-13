import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';

import { z } from 'zod';

import {
  BENCH_DATA_CODE,
  BENCH_IO_CODE,
  CutroomError,
  FileLocks,
  FindingSchema,
  benchHostKey,
  benchReportFileName,
  envelope,
  extractTranscriptWords,
  finding,
  parsedFindingToFinding,
  renderBenchMarkdown,
  runBench,
  wordErrorRate,
  wordsWithinRatio,
  writeBenchMarkdownFile,
  writeBenchReportFile,
} from '@cutroom/core';
import type {
  Asset,
  BenchEngineRunner,
  BenchRunOutcome,
  BenchRunReport,
  BenchRunRequest,
  EngineDevice,
  Envelope,
  Finding,
  Logger,
  Locks,
  NodeContext,
  NodeKind,
  PortType,
  ResolvedBenchFixture,
  TranscriptWord,
} from '@cutroom/core';
import { run as runCappedCommand } from '@cutroom/media';
import {
  createAlignNode,
  createTranscribeNode,
  createVoiceCleanNode,
  createVoiceEnhanceNode,
  hashFileSha256,
} from '@cutroom/nodes';
import type { AudioBridgeRunner } from '@cutroom/nodes';
import { BenchFixturesFileSchema, loadYaml, loadYamlWithSchema } from '@cutroom/schema';
import type { BenchFixture, BenchFixturesFile } from '@cutroom/schema';

import { EXIT_CODES } from '../commands.js';
import type { ExitCode } from '../commands.js';
import type { CommandContext, CommandOutcome } from '../render.js';

/**
 * The `cutroom bench` command (task P8.02, architecture section 7):
 * runs every selected registry engine on the fixed fixtures of
 * `bench/fixtures.yaml` through the real node kinds, one at a time
 * under the machine locks, and writes `bench/<host>.json` plus its
 * Markdown table. Bridge-backed engines run through a measured
 * bridge runner (`/usr/bin/time -v` around the frozen bridge
 * command, the Studio cpu_bench.sh pattern) so CPU time and peak
 * RSS are per-tool numbers; an engine with no runner, an unsynced
 * tool env, or a missing fixture is recorded as skipped, never
 * silently dropped.
 */

/** One JSON log line a bridge tool writes to stderr (section 6). */
interface BridgeLogLineLike {
  level: string;
  msg: string;
  [key: string]: unknown;
}

/** Structural subset of the bridge runner options bench needs. */
interface BridgeRequestOptionsLike {
  tool: string;
  operation: string;
  params: Record<string, unknown>;
  inputs: Record<string, string>;
  outDir: string;
  tmpDir: string;
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  memoryMb?: number | undefined;
  signal?: AbortSignal | undefined;
  env?: Record<string, string> | undefined;
  onLog?: ((line: BridgeLogLineLike) => void) | undefined;
}

/** Structural subset of the bridge response the node factories consume. */
interface BridgeResponseLike {
  protocol: 1;
  ok: boolean;
  outputs: Record<string, string>;
  findings: Finding[];
  tool_version: string;
  stderrTail?: readonly string[] | undefined;
}

/** Boundary schema for one measured bridge response. */
const BridgeResponseLikeSchema = z.strictObject({
  protocol: z.literal(1),
  ok: z.boolean(),
  outputs: z.record(z.string(), z.string()),
  findings: z.array(FindingSchema),
  tool_version: z.string().min(1),
});

/** Measurements one measured bridge run collected for the bench. */
interface BridgeMeasurement {
  cpuTimeSeconds?: number;
  peakRssMb?: number;
}

/**
 * Parses `/usr/bin/time -v` output into CPU seconds and peak RSS
 * megabytes, the same fields cpu_bench.sh reads.
 *
 * @param timeText - Contents of the time output file.
 * @returns The parsed measurements, fields missing when unparseable.
 */
export function parseTimeMeasurements(timeText: string): BridgeMeasurement {
  const userSeconds = /User time \(seconds\):\s*([\d.]+)/.exec(timeText)?.[1];
  const systemSeconds = /System time \(seconds\):\s*([\d.]+)/.exec(timeText)?.[1];
  const peakKbytes = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(timeText)?.[1];
  const measurement: BridgeMeasurement = {};
  if (userSeconds !== undefined && systemSeconds !== undefined) {
    measurement.cpuTimeSeconds = Number(userSeconds) + Number(systemSeconds);
  }
  if (peakKbytes !== undefined) {
    measurement.peakRssMb = Number(peakKbytes) / 1024;
  }
  return measurement;
}

/**
 * Combines a caller signal with a timeout into one signal, so a
 * measured bridge run stops at the node's declared timeout.
 *
 * @param signal - Caller cancellation signal, when given.
 * @param timeoutMs - Timeout in milliseconds, when given.
 * @returns The combined signal, or the caller signal alone.
 */
export function signalWithTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  if (timeoutMs === undefined) {
    return signal;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  if (signal !== undefined) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener(
        'abort',
        () => {
          controller.abort(signal.reason);
        },
        { once: true },
      );
    }
  }
  return controller.signal;
}

/**
 * Creates the measured bridge runner: spawns the frozen bridge
 * command under `/usr/bin/time -v` through the memory-capped media
 * runner, parses the one JSON response (section 6), and records
 * CPU time and peak RSS into the caller's measurement holder. A
 * failed process becomes an `ok: false` response, mirroring the
 * bridge runner, so node factories raise their own findings.
 *
 * @param options - Repo root, host environment and measurement sink.
 * @returns The bridge runner the node factories accept.
 */
function createMeasuredBridgeRunner(options: {
  repoRoot: string;
  env: Readonly<Record<string, string | undefined>>;
  measurement: BridgeMeasurement;
}): (request: BridgeRequestOptionsLike) => Promise<BridgeResponseLike> {
  return async (request) => {
    await mkdir(request.tmpDir, { recursive: true });
    await mkdir(request.outDir, { recursive: true });
    const timeFilePath = join(request.tmpDir, 'bench-time.txt');
    const packageName = request.tool.replaceAll('-', '_');
    const requestText = JSON.stringify({
      protocol: 1,
      operation: request.operation,
      params: request.params,
      inputs: request.inputs,
      out_dir: request.outDir,
      tmp_dir: request.tmpDir,
    });
    /**
     * Forwards one stderr line to the node log when it is a JSON
     * bridge log line; other lines stay in the process tail.
     *
     * @param line - One stderr line from the tool.
     */
    const forwardStderrLine = (line: string): void => {
      try {
        const parsed: unknown = JSON.parse(line);
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'level' in parsed &&
          'msg' in parsed &&
          typeof (parsed as { level: unknown }).level === 'string' &&
          typeof (parsed as { msg: unknown }).msg === 'string'
        ) {
          request.onLog?.(parsed as BridgeLogLineLike);
        }
      } catch {
        // Plain tool output is not a log line; nothing to forward.
      }
    };
    const readMeasurement = async (): Promise<void> => {
      try {
        Object.assign(
          options.measurement,
          parseTimeMeasurements(await readFile(timeFilePath, 'utf8')),
        );
      } catch {
        // A missing time file leaves the measurements unrecorded.
      }
    };
    let stdout: string;
    let stderrTail: readonly string[] = [];
    const combinedSignal = signalWithTimeout(request.signal, request.timeoutMs);
    try {
      const spawnResult = await runCappedCommand(
        '/usr/bin/time',
        [
          '-v',
          '-o',
          timeFilePath,
          'uv',
          'run',
          '--frozen',
          '--project',
          `py/tools/${request.tool}`,
          'python',
          '-m',
          `${packageName}.cutroom_node`,
          request.operation,
        ],
        {
          input: requestText,
          cwd: request.cwd ?? options.repoRoot,
          env: { ...options.env, ...(request.env ?? {}) },
          onStderrLine: forwardStderrLine,
          ...(request.memoryMb === undefined ? {} : { memoryMb: request.memoryMb }),
          ...(combinedSignal === undefined ? {} : { signal: combinedSignal }),
        },
      );
      stdout = spawnResult.stdout;
      stderrTail = spawnResult.stderrTail;
    } catch (error) {
      await readMeasurement();
      const failureFinding =
        error instanceof CutroomError
          ? error.finding
          : finding('CR-E2001', {
              message: `The ${request.tool} tool process failed to run.`,
              data: { tool: request.tool },
            });
      return {
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [failureFinding],
        tool_version: 'unknown',
        stderrTail,
      };
    }
    await readMeasurement();
    let parsedResponse: unknown;
    try {
      parsedResponse = JSON.parse(stdout) as unknown;
    } catch {
      parsedResponse = undefined;
    }
    const validated = BridgeResponseLikeSchema.safeParse(parsedResponse);
    if (!validated.success) {
      return {
        protocol: 1,
        ok: false,
        outputs: {},
        findings: [
          finding('CR-E2001', {
            message: `The ${request.tool} tool returned an invalid response.`,
            data: { tool: request.tool },
          }),
        ],
        tool_version: 'unknown',
        stderrTail,
      };
    }
    return {
      ...validated.data,
      findings: validated.data.findings.map((item) => parsedFindingToFinding(item)),
    };
  };
}

/**
 * Builds one bench input asset for a fixture file, stamping its
 * hash and size the way the executor would, so node kinds that
 * hash their inputs see a normal asset.
 *
 * @param filePath - Fixture media path.
 * @param assetType - Port type the node kind expects.
 * @param fixtureId - Fixture id recorded in the asset key.
 * @returns The stamped asset.
 */
async function benchAsset(
  filePath: string,
  assetType: PortType,
  fixtureId: string,
): Promise<Asset> {
  const stamped = await hashFileSha256(filePath);
  return {
    key: `bench:${fixtureId}:${basename(filePath)}`,
    type: assetType,
    path: filePath,
    sha256: stamped.sha256,
    bytes: stamped.bytes,
    producedBy: {
      node: 'bench',
      kind: 'bench',
      kindVersion: 'bench',
      inputs: [],
    },
  };
}

/** No-op logger handed to bench node executions. */
const BENCH_LOGGER: Logger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

/** No-op locks: the bench orchestrator already holds the real locks. */
const BENCH_LOCKS: Locks = {
  acquireHeavy: () =>
    Promise.resolve({ path: '', release: (): Promise<void> => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: '', release: (): Promise<void> => Promise.resolve() }),
  acquireRunLock: () =>
    Promise.resolve({ path: '', release: (): Promise<void> => Promise.resolve() }),
};

/**
 * Builds the node context one bench run executes in.
 *
 * @param params - Parsed node params.
 * @param inputs - Input assets by port name.
 * @param request - The bench run request (folders and signal).
 * @returns The node context.
 */
function benchContext<Params>(
  params: Params,
  inputs: Record<string, Asset>,
  request: BenchRunRequest,
): NodeContext<Params> {
  return {
    params,
    inputs,
    tmpDir: request.outDir,
    outDir: request.outDir,
    rate: { num: 30, den: 1 },
    log: BENCH_LOGGER,
    signal: request.signal,
    findings: { add: (): void => undefined },
    locks: BENCH_LOCKS,
  };
}

/**
 * Executes one bench node kind and collects its output assets.
 *
 * @param kind - Node kind to execute (generic over its params).
 * @param context - Context carrying params, inputs and folders.
 * @returns The produced assets, one per output port.
 */
async function executeBenchKind<Params>(
  kind: NodeKind<Params, Record<string, PortType>>,
  context: NodeContext<Params>,
): Promise<Asset[]> {
  return Object.values(await kind.execute(context));
}

/**
 * Reads the transcript words of one JSON file for quality scoring.
 *
 * @param filePath - Transcript JSON path.
 * @returns Its words, empty when the file cannot be read as words.
 */
async function readTranscriptWords(filePath: string): Promise<TranscriptWord[]> {
  try {
    return extractTranscriptWords(JSON.parse(await readFile(filePath, 'utf8')) as unknown);
  } catch {
    return [];
  }
}

/**
 * Options for {@link createNodeBenchRunner}.
 */
export interface NodeBenchRunnerOptions {
  /** Repo root holding `py/tools`; tool envs are checked under it. */
  repoRoot: string;
  /** Environment handed to tool processes (key names only are read). */
  env: Readonly<Record<string, string | undefined>>;
  /**
   * Bridge runner override for the node factories; the measured
   * `/usr/bin/time -v` runner by default. Tests inject a fake.
   */
  bridgeRunner?: AudioBridgeRunner | undefined;
}

/**
 * Tests whether a Python tool env is synced in this checkout, the
 * cpu_bench.sh pre-check: bench never downloads or syncs anything.
 *
 * @param repoRoot - Repo root holding `py/tools`.
 * @param tool - Tool directory name under `py/tools`.
 * @returns True when `py/tools/<tool>/.venv` exists.
 */
function toolEnvSynced(repoRoot: string, tool: string): boolean {
  return existsSync(join(repoRoot, 'py', 'tools', tool, '.venv'));
}

/**
 * Maps a bench device to the device string a bridge node accepts.
 *
 * @param device - Device being benched.
 * @returns `cpu`, `cuda`, or `auto` for openvino (bridge tools take no openvino device).
 */
function bridgeDevice(device: EngineDevice): 'cpu' | 'cuda' | 'auto' {
  return device === 'openvino' ? 'auto' : device;
}

/**
 * Creates the bench engine runner backed by the real node kinds:
 * transcribe, align, voice-clean and voice-enhance run through
 * their node factories (bridge protocol, node memory caps), scored
 * against the fixture reference where one exists. Everything else
 * records a skipped run naming the missing runner, so a full bench
 * lists every registry engine honestly.
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @returns The bench engine runner for {@link runBenchCommand}.
 */
export function createNodeBenchRunner(options: NodeBenchRunnerOptions): BenchEngineRunner {
  return async (request) => {
    try {
      return await runNodeBenchRequest(options, request);
    } catch (error) {
      return {
        status: 'failed',
        reason:
          error instanceof CutroomError
            ? error.finding.message
            : error instanceof Error
              ? error.message
              : String(error),
      };
    }
  };
}

/**
 * Executes one node-backed bench request, or records why it cannot
 * run yet (no runner, unsynced env, missing key or reference).
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @param request - The bench run request.
 * @returns The run outcome with measurements and quality.
 */
async function runNodeBenchRequest(
  options: NodeBenchRunnerOptions,
  request: BenchRunRequest,
): Promise<BenchRunOutcome> {
  const { spec, fixture, device } = request;
  const fixturePath = fixture.path;
  if (fixturePath === undefined) {
    return { status: 'skipped', reason: 'fixture media was not resolved' };
  }
  const measurement: BridgeMeasurement = {};
  const bridgeRunner =
    options.bridgeRunner ??
    createMeasuredBridgeRunner({ repoRoot: options.repoRoot, env: options.env, measurement });
  const skippedNoRunner: BenchRunOutcome = {
    status: 'skipped',
    reason: `no bench runner registered for node ${spec.node} engine ${spec.name} yet`,
  };
  /**
   * Records the standard skipped outcome for an unsynced tool env.
   *
   * @param tool - Tool directory name whose env is missing.
   * @returns The skipped outcome.
   */
  const envSkip = (tool: string): BenchRunOutcome => ({
    status: 'skipped',
    reason: `env not synced for py/tools/${tool} (run uv sync in that tool folder first)`,
  });
  /**
   * Folds executed assets and the measurement into one outcome.
   *
   * @param assets - Assets the node execution produced.
   * @param qualityValue - Scored quality value, when scored.
   * @returns The ok outcome.
   */
  const okOutcome = (assets: readonly Asset[], qualityValue?: number): BenchRunOutcome => ({
    status: 'ok',
    outputPaths: assets.map((asset) => asset.path),
    outputBytes: assets.reduce((total, asset) => total + asset.bytes, 0),
    ...(measurement.cpuTimeSeconds === undefined
      ? {}
      : { cpuTimeSeconds: measurement.cpuTimeSeconds }),
    ...(measurement.peakRssMb === undefined ? {} : { peakRssMb: measurement.peakRssMb }),
    ...(qualityValue === undefined ? {} : { qualityValue }),
  });

  if (spec.node === 'transcribe' && spec.name === 'taraneh') {
    if (!toolEnvSynced(options.repoRoot, 'transcribe')) {
      return envSkip('transcribe');
    }
    const kind = createTranscribeNode(bridgeRunner);
    const params = kind.params.parse({
      engine: 'local',
      device: bridgeDevice(device),
      allowCpuFallback: false,
    });
    const audio = await benchAsset(fixturePath, 'audio', fixture.id);
    const assets = await executeBenchKind(kind, benchContext(params, { audio }, request));
    let qualityValue: number | undefined;
    if (fixture.referenceTranscriptPath !== undefined && assets[0] !== undefined) {
      const referenceWords = await readTranscriptWords(fixture.referenceTranscriptPath);
      const candidateWords = await readTranscriptWords(assets[0].path);
      qualityValue = wordErrorRate(
        referenceWords.map((word) => word.text),
        candidateWords.map((word) => word.text),
      );
    }
    return okOutcome(assets, qualityValue);
  }

  if (spec.node === 'transcribe' && spec.name === 'gemini') {
    if (!toolEnvSynced(options.repoRoot, 'transcribe')) {
      return envSkip('transcribe');
    }
    if (options.env.OPENROUTER_API_KEY === undefined || options.env.OPENROUTER_API_KEY === '') {
      return {
        status: 'skipped',
        reason: 'OPENROUTER_API_KEY is not set, so the gemini engine cannot run',
      };
    }
    const kind = createTranscribeNode(bridgeRunner);
    const params = kind.params.parse({
      engine: 'gemini',
      device: 'auto',
      allowCpuFallback: true,
    });
    const audio = await benchAsset(fixturePath, 'audio', fixture.id);
    const assets = await executeBenchKind(kind, benchContext(params, { audio }, request));
    let qualityValue: number | undefined;
    if (fixture.referenceTranscriptPath !== undefined && assets[0] !== undefined) {
      const referenceWords = await readTranscriptWords(fixture.referenceTranscriptPath);
      const candidateWords = await readTranscriptWords(assets[0].path);
      qualityValue = wordErrorRate(
        referenceWords.map((word) => word.text),
        candidateWords.map((word) => word.text),
      );
    }
    return okOutcome(assets, qualityValue);
  }

  if (spec.node === 'align' && spec.name === 'wav2vec2-persian-ctc') {
    if (!toolEnvSynced(options.repoRoot, 'align')) {
      return envSkip('align');
    }
    if (fixture.referenceTranscriptPath === undefined) {
      return {
        status: 'skipped',
        reason: 'align bench needs a reference transcript on the fixture',
      };
    }
    const kind = createAlignNode(bridgeRunner);
    const params = kind.params.parse({
      device: bridgeDevice(device),
      allowCpuFallback: false,
    });
    const audio = await benchAsset(fixturePath, 'audio', fixture.id);
    const transcript = await benchAsset(fixture.referenceTranscriptPath, 'words', fixture.id);
    const assets = await executeBenchKind(
      kind,
      benchContext(params, { audio, transcript }, request),
    );
    let qualityValue: number | undefined;
    if (assets[0] !== undefined) {
      const referenceWords = await readTranscriptWords(fixture.referenceTranscriptPath);
      const candidateWords = await readTranscriptWords(assets[0].path);
      qualityValue = wordsWithinRatio(referenceWords, candidateWords, 0.02);
    }
    return okOutcome(assets, qualityValue);
  }

  if (spec.node === 'voice-clean' && spec.name === 'deepfilternet') {
    if (!toolEnvSynced(options.repoRoot, 'voiceclean')) {
      return envSkip('voiceclean');
    }
    const kind = createVoiceCleanNode(bridgeRunner);
    const params = kind.params.parse({ loudnorm: false });
    const audio = await benchAsset(fixturePath, 'audio', fixture.id);
    const assets = await executeBenchKind(kind, benchContext(params, { audio }, request));
    return okOutcome(assets);
  }

  if (spec.node === 'voice-enhance' && spec.name === 'mossformer2') {
    if (!toolEnvSynced(options.repoRoot, 'voiceenhance')) {
      return envSkip('voiceenhance');
    }
    const kind = createVoiceEnhanceNode(bridgeRunner);
    const params = kind.params.parse({});
    const audio = await benchAsset(fixturePath, 'audio', fixture.id);
    const assets = await executeBenchKind(kind, benchContext(params, { audio }, request));
    return okOutcome(assets);
  }

  return skippedNoRunner;
}

/**
 * Resolves the fixtures root: an explicit option, then
 * `CUTROOM_FIXTURES`, then the default recorded in
 * `fixtures.manifest.yaml` at the repo root.
 *
 * @param repoRoot - Repo root holding the manifest.
 * @param env - Environment read by name only.
 * @param explicitRoot - Caller-provided root, when given.
 * @returns The fixtures root path, or undefined when unknown.
 */
async function resolveFixturesRoot(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  explicitRoot?: string,
): Promise<string | undefined> {
  if (explicitRoot !== undefined) {
    return resolve(explicitRoot);
  }
  if (env.CUTROOM_FIXTURES !== undefined && env.CUTROOM_FIXTURES !== '') {
    return resolve(env.CUTROOM_FIXTURES);
  }
  try {
    const manifestText = await readFile(join(repoRoot, 'fixtures.manifest.yaml'), 'utf8');
    const loaded = loadYaml(manifestText, { file: 'fixtures.manifest.yaml', env });
    if (
      typeof loaded.data === 'object' &&
      loaded.data !== null &&
      'fixtures_root_default' in loaded.data &&
      typeof (loaded.data as { fixtures_root_default?: unknown }).fixtures_root_default === 'string'
    ) {
      return resolve((loaded.data as { fixtures_root_default: string }).fixtures_root_default);
    }
  } catch {
    // A missing manifest leaves the root unknown; fixtures record why.
  }
  return undefined;
}

/**
 * Slices one manifest fixture reference transcript to its window
 * and shifts word times to the slice start, writing the sliced
 * reference the bench scorers read.
 *
 * @param referencePath - Full reference transcript under the fixtures root.
 * @param startSeconds - Slice start inside the source file.
 * @param durationSeconds - Slice length in seconds.
 * @param cacheDir - Bench cache folder for the sliced reference.
 * @param fixtureId - Fixture id naming the sliced file.
 * @returns The sliced reference path, or undefined when unreadable.
 */
async function sliceReferenceTranscript(
  referencePath: string,
  startSeconds: number,
  durationSeconds: number,
  cacheDir: string,
  fixtureId: string,
): Promise<string | undefined> {
  try {
    const words = extractTranscriptWords(
      JSON.parse(await readFile(referencePath, 'utf8')) as unknown,
    );
    const endSeconds = startSeconds + durationSeconds;
    const slicedWords = words
      .filter((word) => word.start >= startSeconds && word.start < endSeconds)
      .map((word) => ({
        text: word.text,
        start: word.start - startSeconds,
        end: word.start - startSeconds + 0.001,
      }));
    await mkdir(cacheDir, { recursive: true });
    const slicedPath = join(cacheDir, `${fixtureId}-reference.json`);
    await writeFile(slicedPath, `${JSON.stringify({ words: slicedWords })}\n`, 'utf8');
    return slicedPath;
  } catch {
    return undefined;
  }
}

/**
 * Options for {@link resolveBenchFixtures}.
 */
interface ResolveFixturesOptions {
  /** Environment read by name (fixtures root, slicing subprocess). */
  env: Readonly<Record<string, string | undefined>>;
  /** Explicit fixtures root, when the caller named one. */
  fixturesRoot?: string | undefined;
  /** Bench media cache folder; the Cutroom cache by default. */
  cacheDir?: string | undefined;
  /** Cancellation signal forwarded to slicing subprocesses. */
  signal?: AbortSignal | undefined;
}

/**
 * Materializes the fixtures of `bench/fixtures.yaml` into the bench
 * cache: manifest fixtures are sliced with ffmpeg stream copy
 * (`-threads 2`, the 4K decode rule) once and reused, synthetic
 * fixtures come from `tests/fixtures/media/make.sh`. A missing
 * source or a failed slice records an unavailable reason on the
 * fixture instead of failing the bench.
 *
 * @param repoRoot - Repo root holding `tests/fixtures/media/make.sh`.
 * @param fixturesFile - Parsed bench fixtures file.
 * @param options - Environment, roots and cache folder.
 * @returns Resolved fixtures in file order, media paths attached.
 */
export async function resolveBenchFixtures(
  repoRoot: string,
  fixturesFile: BenchFixturesFile,
  options: ResolveFixturesOptions,
): Promise<ResolvedBenchFixture[]> {
  const cacheDir = options.cacheDir ?? join(homedir(), '.cache', 'cutroom', 'bench');
  const fixturesRoot = await resolveFixturesRoot(repoRoot, options.env, options.fixturesRoot);
  const resolved: ResolvedBenchFixture[] = [];
  for (const fixture of fixturesFile.fixtures) {
    resolved.push(await resolveOneFixture(repoRoot, fixture, fixturesRoot, cacheDir, options));
  }
  return resolved;
}

/**
 * Materializes one bench fixture; see {@link resolveBenchFixtures}.
 *
 * @param repoRoot - Repo root (for the synthetic media script).
 * @param fixture - One fixture entry of `bench/fixtures.yaml`.
 * @param fixturesRoot - Resolved fixtures root, when known.
 * @param cacheDir - Bench media cache folder.
 * @param options - Environment and signal for subprocesses.
 * @returns The resolved fixture, unavailable with a reason on failure.
 */
async function resolveOneFixture(
  repoRoot: string,
  fixture: BenchFixture,
  fixturesRoot: string | undefined,
  cacheDir: string,
  options: ResolveFixturesOptions,
): Promise<ResolvedBenchFixture> {
  const base = { id: fixture.id, durationSeconds: fixture.duration_s };
  if (fixture.kind === 'synthetic') {
    const syntheticDir = join(cacheDir, 'synthetic');
    const clipPath = join(syntheticDir, 'talking-head.mp4');
    if (!existsSync(clipPath)) {
      try {
        await mkdir(syntheticDir, { recursive: true });
        await runCappedCommand(
          'bash',
          [join(repoRoot, 'tests', 'fixtures', 'media', 'make.sh'), syntheticDir],
          {
            env: { ...options.env },
            memoryMb: 2048,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          },
        );
      } catch (error) {
        return {
          ...base,
          unavailableReason: `could not build synthetic media: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    const mattePath =
      fixture.reference_matte === undefined
        ? undefined
        : join(syntheticDir, fixture.reference_matte);
    return {
      ...base,
      path: clipPath,
      ...(mattePath === undefined || !existsSync(mattePath)
        ? {}
        : { referenceMattePath: mattePath }),
    };
  }
  if (fixturesRoot === undefined || fixture.path === undefined) {
    return {
      ...base,
      unavailableReason:
        'fixtures root is not known (set CUTROOM_FIXTURES or fixtures_root_default)',
    };
  }
  const sourcePath = join(fixturesRoot, fixture.path);
  if (!existsSync(sourcePath)) {
    return { ...base, unavailableReason: `source media missing at ${sourcePath}` };
  }
  const startSeconds = fixture.start_s ?? 0;
  const extension = extname(sourcePath) === '' ? '.mov' : extname(sourcePath);
  const slicedPath = join(cacheDir, `${fixture.id}${extension}`);
  if (!existsSync(slicedPath)) {
    try {
      await mkdir(cacheDir, { recursive: true });
      await runCappedCommand(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-threads',
          '2',
          '-ss',
          String(startSeconds),
          '-i',
          sourcePath,
          '-t',
          String(fixture.duration_s),
          '-c',
          'copy',
          slicedPath,
        ],
        {
          env: { ...options.env },
          memoryMb: 2048,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
    } catch (error) {
      return {
        ...base,
        unavailableReason: `could not slice fixture with ffmpeg: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const referenceTranscriptPath =
    fixture.reference_transcript === undefined
      ? undefined
      : await sliceReferenceTranscript(
          join(fixturesRoot, fixture.reference_transcript),
          startSeconds,
          fixture.duration_s,
          cacheDir,
          fixture.id,
        );
  return {
    ...base,
    path: slicedPath,
    ...(referenceTranscriptPath === undefined ? {} : { referenceTranscriptPath }),
  };
}

/**
 * Loads and validates `bench/fixtures.yaml` at the repo root.
 *
 * @param repoRoot - Repo root holding the bench folder.
 * @param env - Environment for YAML expansion checks.
 * @returns The parsed fixtures file, or the findings that stop it.
 */
async function loadBenchFixturesFile(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ fixturesFile?: BenchFixturesFile; findings: Finding[] }> {
  let fixturesText: string;
  try {
    fixturesText = await readFile(join(repoRoot, 'bench', 'fixtures.yaml'), 'utf8');
  } catch {
    return {
      findings: [
        finding(BENCH_DATA_CODE, {
          message: 'Could not read bench/fixtures.yaml.',
          hint: 'Run cutroom bench from a Cutroom checkout that has bench/fixtures.yaml.',
          location: { file: 'bench/fixtures.yaml' },
        }),
      ],
    };
  }
  const loaded = loadYamlWithSchema(fixturesText, BenchFixturesFileSchema, {
    file: 'bench/fixtures.yaml',
    env,
  });
  if (!loaded.ok) {
    return {
      findings: loaded.findings.map((item) =>
        finding(BENCH_DATA_CODE, {
          message: item.message,
          hint: item.hint,
          location: {
            ...(item.location.file === undefined ? {} : { file: item.location.file }),
            line: item.location.line,
            column: item.location.column,
            ...(item.location.keyPath === undefined ? {} : { keyPath: item.location.keyPath }),
          },
        }),
      ),
    };
  }
  return { fixturesFile: loaded.data, findings: [] };
}

/**
 * Options for {@link runBenchCommand}; every field has a default.
 */
export interface BenchCommandOptions {
  /** Node filter (`--node`); every registry node when unset. */
  node?: string | undefined;
  /** Engine filter (`--engine`); every engine of the node when unset. */
  engine?: string | undefined;
  /** Fixture filter (`--fixture`); every fixture when unset. */
  fixtureId?: string | undefined;
  /** Repo root holding `bench/` and `py/tools`; cwd by default. */
  repoRoot?: string | undefined;
  /** Fallback root when `repoRoot` is unset (the caller's cwd). */
  cwd?: string | undefined;
  /** Environment handed to tool processes (key names only are read). */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Cancels slicing and engine runs when the user interrupts. */
  signal?: AbortSignal | undefined;
  /** Core runner override for tests; the node-backed runner by default. */
  runner?: BenchEngineRunner | undefined;
  /** Bridge runner seam forwarded to the node-backed runner. */
  bridgeRunner?: AudioBridgeRunner | undefined;
  /** Resolved fixtures override for tests; materialized by default. */
  fixtures?: readonly ResolvedBenchFixture[] | undefined;
  /** Explicit fixtures root for materialization. */
  fixturesRoot?: string | undefined;
  /** Bench media cache folder for materialization. */
  cacheDir?: string | undefined;
  /** Report folder; `<repoRoot>/bench` by default. */
  benchDir?: string | undefined;
  /** Machine locks guarding heavy runs; file locks by default. */
  locks?: Locks | undefined;
  /** Host key stamped on the report; this machine's by default. */
  host?: string | undefined;
  /** ISO timestamp stamped on the report; measured when unset. */
  generatedAt?: string | undefined;
  /** Milliseconds stamped on the envelope; measured when unset. */
  durationMs?: number | undefined;
}

/**
 * The full result of one `cutroom bench` invocation.
 */
export interface BenchCommandResult {
  /** The measured report (empty entries when validation stopped it). */
  report: BenchRunReport;
  /** Findings raised by fixture validation, filters or writes. */
  findings: Finding[];
  /** Frozen exit code: 0 ok, 1 findings error, 2 usage error. */
  exitCode: ExitCode;
  /** Path of the written JSON report (planned path on early failure). */
  reportPath: string;
  /** Path of the written Markdown table (planned path on early failure). */
  markdownPath: string;
  /** The `--json` envelope for this command. */
  envelope: Envelope<BenchRunReport & { reportPath: string; markdownPath: string }>;
  /** Human-readable bench text: the Markdown table and write lines. */
  text: string;
}

/**
 * Formats the human bench text: the Markdown table of the runs and
 * the report paths written, so the terminal table and the files
 * agree line for line.
 *
 * @param result - Bench result pieces to render.
 * @returns Human-readable bench text without a trailing newline.
 */
function formatBenchText(result: {
  report: BenchRunReport;
  reportPath: string;
  markdownPath: string;
  wroteReports: boolean;
}): string {
  const lines = ['cutroom bench', renderBenchMarkdown(result.report)];
  if (result.wroteReports) {
    lines.push(`Wrote ${result.reportPath}`);
    lines.push(`Wrote ${result.markdownPath}`);
  }
  return lines.join('\n');
}

/**
 * Runs `cutroom bench`: validates `bench/fixtures.yaml`,
 * materializes its fixtures, runs the selected engines through
 * {@link runBench} under the machine locks, then writes
 * `bench/<host>.json` and its Markdown table atomically.
 * Unknown filters are usage findings (exit 2); invalid fixture
 * data and report write failures are error findings (exit 1);
 * skipped engines never fail the bench.
 *
 * @param options - Filters, roots, seams and stamps.
 * @returns The report, paths, envelope, text and exit code.
 */
export async function runBenchCommand(
  options: BenchCommandOptions = {},
): Promise<BenchCommandResult> {
  const startedAt = performance.now();
  const repoRoot = resolve(options.repoRoot ?? options.cwd ?? '.');
  const env = options.env ?? process.env;
  const benchDir = resolve(options.benchDir ?? join(repoRoot, 'bench'));
  const host = options.host ?? benchHostKey();
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const reportPath = join(benchDir, benchReportFileName(host));
  const markdownPath = join(benchDir, benchReportFileName(host).replace(/\.json$/, '.md'));
  const durationMs = (): number => options.durationMs ?? Math.round(performance.now() - startedAt);
  /**
   * Builds the command result envelope and its human text together.
   *
   * @param report - Report being returned.
   * @param findings - Findings of this invocation.
   * @param exitCode - Frozen exit code computed by the caller.
   * @param wroteReports - Whether both report files were written.
   * @returns The bench command result.
   */
  const buildResult = (
    report: BenchRunReport,
    findings: Finding[],
    exitCode: ExitCode,
    wroteReports: boolean,
  ): BenchCommandResult => ({
    report,
    findings,
    exitCode,
    reportPath,
    markdownPath,
    envelope: envelope('bench', { ...report, reportPath, markdownPath }, findings, durationMs()),
    text: formatBenchText({ report, reportPath, markdownPath, wroteReports }),
  });

  const loadedFixtures = await loadBenchFixturesFile(repoRoot, env);
  const emptyReport: BenchRunReport = { host, generatedAt, entries: [], runs: [] };
  if (loadedFixtures.fixturesFile === undefined) {
    return buildResult(emptyReport, loadedFixtures.findings, EXIT_CODES.findingsError, false);
  }
  const fixtures =
    options.fixtures ??
    (await resolveBenchFixtures(repoRoot, loadedFixtures.fixturesFile, {
      env,
      ...(options.fixturesRoot === undefined ? {} : { fixturesRoot: options.fixturesRoot }),
      ...(options.cacheDir === undefined ? {} : { cacheDir: options.cacheDir }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }));
  const runner =
    options.runner ??
    createNodeBenchRunner({
      repoRoot,
      env,
      ...(options.bridgeRunner === undefined ? {} : { bridgeRunner: options.bridgeRunner }),
    });
  const scratchDir = await mkdtemp(join(tmpdir(), 'cutroom-bench-'));
  let benchResult;
  try {
    benchResult = await runBench({
      ...(options.node === undefined ? {} : { node: options.node }),
      ...(options.engine === undefined ? {} : { engine: options.engine }),
      ...(options.fixtureId === undefined ? {} : { fixtureId: options.fixtureId }),
      fixtures,
      runner,
      locks: options.locks ?? new FileLocks(),
      signal: options.signal ?? new AbortController().signal,
      host,
      generatedAt,
      outDir: scratchDir,
    });
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
  let findings = benchResult.findings;
  let wroteReports = false;
  try {
    await writeBenchReportFile(benchDir, benchResult.report);
    await writeBenchMarkdownFile(benchDir, benchResult.report);
    wroteReports = true;
  } catch (error) {
    findings = [
      ...findings,
      error instanceof CutroomError
        ? error.finding
        : finding(BENCH_IO_CODE, {
            message: 'Could not write the bench report.',
            data: { benchDir },
          }),
    ];
  }
  const exitCode: ExitCode = findings.some((item) => item.code === 'CR-E8001')
    ? EXIT_CODES.usageError
    : findings.some((item) => item.severity === 'error')
      ? EXIT_CODES.findingsError
      : EXIT_CODES.success;
  return buildResult(benchResult.report, findings, exitCode, wroteReports);
}

/**
 * Adapts {@link runBenchCommand} to the command handler contract
 * `main.ts` dispatches through, mirroring the doctor adapter: the
 * report rides the envelope, findings drive the exit code, and the
 * Markdown table is the human output.
 *
 * @param args - Bench switches (`--node`, `--engine`, `--fixture`).
 * @param context - Run context (repo root, environment, signal).
 * @returns The outcome: report, findings, human lines, exit code.
 */
export async function benchCommand(
  args: { node?: string | undefined; engine?: string | undefined; fixture?: string | undefined },
  context: CommandContext,
): Promise<CommandOutcome> {
  const result = await runBenchCommand({
    ...(args.node === undefined ? {} : { node: args.node }),
    ...(args.engine === undefined ? {} : { engine: args.engine }),
    ...(args.fixture === undefined ? {} : { fixtureId: args.fixture }),
    repoRoot: context.repoRoot,
    cwd: context.cwd,
    env: { ...context.env },
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(context.locks === undefined ? {} : { locks: context.locks }),
  });
  return {
    command: 'bench',
    result: {
      ...result.report,
      reportPath: result.reportPath,
      markdownPath: result.markdownPath,
    },
    findings: result.findings,
    humanLines: result.text.split('\n'),
    exitCode: result.exitCode,
  };
}
