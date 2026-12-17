import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { plannedNodeKinds } from '../compile.js';
import {
  ENGINE_REGISTRY,
  defaultDeviceForEngine,
  type EngineDevice,
  type EngineSpec,
} from '../engines.js';
import { CutwrightError, finding } from '../findings.js';
import type { Finding } from '../findings.js';
import { FileLocks } from '../locks.js';
import type { LockHandle, Locks } from '../locks.js';
import { aggregateBenchRuns } from './report.js';
import type { BenchRunReport } from './report.js';
import { qualityPasses } from './quality.js';
import type { BenchRun } from '@cutwright/schema';

/**
 * The bench orchestrator of task P8.02: runs every selected engine
 * on every selected fixture, one at a time and under the machine
 * locks (a heavy engine holds the heavy lock, a CUDA engine also
 * the GPU lock, so two heavy engines never run at once), measures
 * wall and CPU time around each run, and folds the runs into the
 * report {@link aggregateBenchRuns} shapes. How an engine actually
 * runs is the injected runner's job: the CLI supplies node-backed
 * runners, tests supply fakes.
 */

/**
 * One bench fixture with its media resolved to a local path by the
 * caller (the CLI slices manifest fixtures and generates synthetic
 * ones into its cache). A fixture whose source is missing carries
 * an unavailable reason instead of a path and records skipped runs.
 */
export interface ResolvedBenchFixture {
  /** Fixture id from `bench/fixtures.yaml`. */
  id: string;
  /** Materialized media path the runner executes on, when available. */
  path?: string | undefined;
  /** Slice length in seconds. */
  durationSeconds: number;
  /** Sliced reference transcript path for quality scoring, when the fixture has one. */
  referenceTranscriptPath?: string | undefined;
  /** Reference matte path beside a synthetic clip, when it has one. */
  referenceMattePath?: string | undefined;
  /**
   * Node kinds this fixture can bench, from `applicable_nodes` in
   * `bench/fixtures.yaml`. Unset means every node applies. A fixture
   * outside the list records a skipped run per engine instead of
   * executing: the synthetic clip has no audio stream for the
   * ffmpeg-decode audio engines, and one failed run there must not
   * overturn a passing manifest result.
   */
  applicableNodes?: readonly string[] | undefined;
  /** Why this fixture cannot run, recorded on every run of it. */
  unavailableReason?: string | undefined;
}

/**
 * What one bench run of one engine on one fixture needs.
 */
export interface BenchRunRequest {
  /** Engine spec being benched. */
  spec: EngineSpec;
  /** Device being benched (the engine registry default device). */
  device: EngineDevice;
  /** Fixture this run executes on. */
  fixture: ResolvedBenchFixture;
  /** Scratch folder this run may write outputs and logs into. */
  outDir: string;
  /** Aborts the run when the user interrupts the bench. */
  signal: AbortSignal;
}

/**
 * What one bench run observed. A runner that cannot run its engine
 * reports `skipped` with a reason (mirroring the bench report) instead
 * of throwing; a throw becomes a `failed` run in the report.
 */
export interface BenchRunOutcome {
  /** Whether the engine ran, never started, or started and errored. */
  status: 'ok' | 'skipped' | 'failed';
  /** Why the run was skipped or failed, in one sentence. */
  reason?: string | undefined;
  /** Measured quality metric value against the spec reference, when scored. */
  qualityValue?: number | undefined;
  /** Output size in bytes, when the runner measured or stamped it. */
  outputBytes?: number | undefined;
  /** Output file paths, whose sizes sum into the run output size. */
  outputPaths?: readonly string[] | undefined;
  /** CPU time in seconds measured outside the orchestrator (for example `/usr/bin/time -v`). */
  cpuTimeSeconds?: number | undefined;
  /** Peak resident memory in megabytes measured outside the orchestrator. */
  peakRssMb?: number | undefined;
}

/**
 * Runs one engine on one fixture: the seam between the bench
 * orchestrator and the real engine executions the CLI wires.
 */
export type BenchEngineRunner = (request: BenchRunRequest) => Promise<BenchRunOutcome>;

/**
 * Options for {@link runBench}.
 */
export interface RunBenchOptions {
  /** Node filter (`--node`); every registry node when unset. */
  node?: string | undefined;
  /** Engine filter (`--engine`); every engine of the selection when unset. */
  engine?: string | undefined;
  /** Fixture filter (`--fixture`); every resolved fixture when unset. */
  fixtureId?: string | undefined;
  /** Engine registry to bench; {@link ENGINE_REGISTRY} by default. */
  registry?: readonly EngineSpec[] | undefined;
  /** Fixtures with media resolved by the caller, in bench order. */
  fixtures: readonly ResolvedBenchFixture[];
  /** Engine runner to execute; tests inject fakes. */
  runner: BenchEngineRunner;
  /** Machine locks guarding heavy and GPU runs; file locks by default. */
  locks?: Locks | undefined;
  /** Aborts the bench between runs and forwards to the runner. */
  signal?: AbortSignal | undefined;
  /** Bench host key stamped on the report. */
  host: string;
  /** ISO timestamp stamped on the report; measured when unset. */
  generatedAt?: string | undefined;
  /** Scratch root holding one folder per run. */
  outDir: string;
}

/**
 * Result of one {@link runBench}: the measured report and every
 * finding the bench itself raised (unknown filters, interruption).
 * Individual engine failures live in the report runs, not findings,
 * so one broken engine never stops the bench.
 */
export interface BenchRunResult {
  /** The measured bench report. */
  report: BenchRunReport;
  /** Findings raised by filter validation or interruption. */
  findings: Finding[];
}

/** Runtimes whose engines are heavy even before a node kind declares it. */
const HEAVY_RUNTIMES: ReadonlySet<EngineSpec['runtime']> = new Set([
  'torch',
  'onnxruntime',
  'openvino',
  'ctranslate2',
  'mediapipe',
]);

/**
 * Tests whether one engine run needs the machine heavy lock: the
 * node kind declares itself heavy in the planned ports, or the
 * engine runs a model runtime (the segment and depth tools have no
 * planned kind yet, so their runtime decides).
 *
 * @param spec - Engine spec being benched.
 * @returns True when the run must hold the heavy lock.
 */
function specIsHeavy(spec: EngineSpec): boolean {
  const plannedKind = plannedNodeKinds.find((candidate) => candidate.kind === spec.node);
  if (plannedKind !== undefined) {
    return plannedKind.resources.heavy === true || HEAVY_RUNTIMES.has(spec.runtime);
  }
  return HEAVY_RUNTIMES.has(spec.runtime);
}

/**
 * Tests whether one bench run needs the shared GPU lock: it benches
 * on CUDA, so it must not overlap any other GPU user on the machine.
 *
 * @param device - Device being benched.
 * @returns True when the run must hold the GPU lock.
 */
function deviceNeedsGpuLock(device: EngineDevice): boolean {
  return device === 'cuda';
}

/**
 * Reads the accumulated CPU time of this process and its terminated
 * children in seconds, so a bridge-backed engine run reports the
 * CPU its tool processes burned, not only the parent's.
 *
 * @returns Total CPU seconds across self and waited-for children.
 */
function totalCpuSeconds(): number {
  const selfUsage = process.cpuUsage();
  let childrenSeconds = 0;
  try {
    const childUsage = process.resourceUsage();
    childrenSeconds = (childUsage.userCPUTime + childUsage.systemCPUTime) / 1_000_000;
  } catch {
    childrenSeconds = 0;
  }
  // `process.cpuUsage()` reports microseconds, like `resourceUsage`:
  // both terms divide by 1e6 to land in seconds.
  return (selfUsage.user + selfUsage.system) / 1_000_000 + childrenSeconds;
}

/**
 * Sums the sizes of the output files one run produced, ignoring
 * files that vanished between the run and the measurement.
 *
 * @param outputPaths - Output file paths reported by the runner.
 * @returns Total bytes across readable outputs.
 */
async function outputBytesForPaths(outputPaths: readonly string[]): Promise<number> {
  let totalBytes = 0;
  for (const outputPath of outputPaths) {
    try {
      totalBytes += (await stat(outputPath)).size;
    } catch {
      // A vanished output counts as zero bytes, not a bench failure.
      continue;
    }
  }
  return totalBytes;
}

/**
 * Reads one thrown value into a one-sentence bench run reason.
 *
 * @param error - The thrown value from a runner or a lock.
 * @returns The reason text, truncated to a table-safe length.
 */
function runFailureReason(error: unknown): string {
  const rawReason =
    error instanceof CutwrightError
      ? error.finding.message
      : error instanceof Error
        ? error.message
        : String(error);
  return rawReason.length > 500 ? `${rawReason.slice(0, 497)}...` : rawReason;
}

/**
 * Selects the specs a bench run covers, reporting unknown filters
 * as usage findings instead of silently benching nothing.
 *
 * @param options - Bench options carrying the filters and registry.
 * @returns The selected specs and any filter findings.
 */
function selectSpecs(options: RunBenchOptions): {
  specs: EngineSpec[];
  findings: Finding[];
} {
  const registry = options.registry ?? ENGINE_REGISTRY;
  const findings: Finding[] = [];
  let specs = registry;
  if (options.node !== undefined) {
    specs = specs.filter((spec) => spec.node === options.node);
    if (specs.length === 0) {
      findings.push(
        finding('CR-E8001', {
          message: `Unknown bench node filter: ${options.node}.`,
          hint: 'Pass --node with a node kind from the engine registry, such as transcribe.',
          data: { node: options.node },
        }),
      );
      return { specs: [], findings };
    }
  }
  if (options.engine !== undefined) {
    const filtered = specs.filter((spec) => spec.name === options.engine);
    if (filtered.length === 0) {
      findings.push(
        finding('CR-E8001', {
          message: `Unknown bench engine filter: ${options.engine}.`,
          hint: 'Pass --engine with an engine name from the engine registry for that node.',
          data: { engine: options.engine },
        }),
      );
      return { specs: [], findings };
    }
    specs = filtered;
  }
  return { specs: [...specs], findings };
}

/**
 * Executes one engine on one fixture under its machine locks and
 * measures it. Lock acquisition and the run itself share one
 * try/finally so a failed run never leaks a held lock into the
 * next run. This stays one function past 50 lines on purpose:
 * lock scope, run, timing and quality judging share one outcome,
 * and splitting them would only move that wiring into a bag.
 *
 * @param options - Bench options (locks, signal, scratch root).
 * @param spec - Engine spec being benched.
 * @param device - Device being benched.
 * @param fixture - Fixture this run executes on.
 * @returns The recorded per-fixture run.
 */
async function executeOneRun(
  options: RunBenchOptions,
  spec: EngineSpec,
  device: EngineDevice,
  fixture: ResolvedBenchFixture,
): Promise<BenchRun> {
  const signal = options.signal ?? new AbortController().signal;
  const runOutDir = join(
    options.outDir,
    `${spec.node}-${spec.name}-${fixture.id}`.replaceAll(/[^A-Za-z0-9._-]+/g, '-'),
  );
  const locks = options.locks ?? new FileLocks();
  const heldLocks: LockHandle[] = [];
  const startedAt = performance.now();
  const cpuStartedAt = totalCpuSeconds();
  let outcome: BenchRunOutcome;
  try {
    if (specIsHeavy(spec)) {
      heldLocks.push(await locks.acquireHeavy(signal));
    }
    if (deviceNeedsGpuLock(device)) {
      heldLocks.push(await locks.acquireGpu(signal));
    }
    await mkdir(runOutDir, { recursive: true });
    outcome = await options.runner({ spec, device, fixture, outDir: runOutDir, signal });
  } catch (error) {
    outcome = { status: 'failed', reason: runFailureReason(error) };
  } finally {
    for (const heldLock of heldLocks.reverse()) {
      await heldLock.release();
    }
  }
  const wallTimeSeconds = (performance.now() - startedAt) / 1000;
  const measuredCpuSeconds = Math.max(0, totalCpuSeconds() - cpuStartedAt);
  const outputBytes =
    outcome.outputBytes ??
    (outcome.outputPaths === undefined
      ? undefined
      : await outputBytesForPaths(outcome.outputPaths));
  const qualityPass =
    outcome.qualityValue === undefined
      ? undefined
      : qualityPasses(spec.quality, outcome.qualityValue);
  return {
    node: spec.node,
    engine: spec.name,
    device,
    fixture: fixture.id,
    status: outcome.status,
    ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    wallTimeSeconds,
    cpuTimeSeconds: outcome.cpuTimeSeconds ?? measuredCpuSeconds,
    ...(outcome.peakRssMb === undefined ? {} : { peakRssMb: outcome.peakRssMb }),
    ...(outputBytes === undefined ? {} : { outputBytes }),
    ...(outcome.qualityValue === undefined
      ? {}
      : {
          qualityMetric: spec.quality.metric,
          qualityValue: outcome.qualityValue,
          qualityPass,
        }),
  };
}

/**
 * Runs the bench: every selected engine on every selected fixture,
 * sequentially, each under its machine locks, measured for wall and
 * CPU time and judged against its registry quality spec. A fixture
 * with no resolved media records a skipped run per engine (the
 * skip pattern), and a runner failure records a failed run;
 * neither stops the bench. Unknown filters return usage findings
 * and an empty report. This stays one function past 50 lines on
 * purpose: spec and fixture selection, the per-combo skip rules
 * and the interruption report share the runs list, and splitting
 * them would only move that state into a context bag.
 *
 * @param options - Filters, fixtures, runner, locks and host stamp.
 * @returns The measured report and the bench-level findings.
 */
export async function runBench(options: RunBenchOptions): Promise<BenchRunResult> {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const emptyReport: BenchRunReport = {
    host: options.host,
    generatedAt,
    entries: [],
    runs: [],
  };
  const { specs, findings } = selectSpecs(options);
  if (findings.length > 0) {
    return { report: emptyReport, findings };
  }
  let fixtures = options.fixtures;
  if (options.fixtureId !== undefined) {
    fixtures = fixtures.filter((fixture) => fixture.id === options.fixtureId);
    if (fixtures.length === 0) {
      return {
        report: emptyReport,
        findings: [
          finding('CR-E8001', {
            message: `Unknown bench fixture filter: ${options.fixtureId}.`,
            hint: 'Pass --fixture with an id from bench/fixtures.yaml.',
            data: { fixture: options.fixtureId },
          }),
        ],
      };
    }
  }
  const signal = options.signal ?? new AbortController().signal;
  const runs: BenchRun[] = [];
  for (const spec of specs) {
    const device = defaultDeviceForEngine(spec);
    for (const fixture of fixtures) {
      if (signal.aborted) {
        return {
          report: { host: options.host, generatedAt, entries: aggregateBenchRuns(runs), runs },
          findings: [
            ...findings,
            finding('CR-E4306', {
              message: 'The bench was interrupted before it finished.',
              hint: 'Run cutwright bench again; runs already recorded in the report stand.',
            }),
          ],
        };
      }
      if (fixture.applicableNodes !== undefined && !fixture.applicableNodes.includes(spec.node)) {
        runs.push({
          node: spec.node,
          engine: spec.name,
          device,
          fixture: fixture.id,
          status: 'skipped',
          reason: `fixture ${fixture.id} does not apply to node ${spec.node}`,
          wallTimeSeconds: 0,
        });
        continue;
      }
      if (fixture.unavailableReason !== undefined || fixture.path === undefined) {
        runs.push({
          node: spec.node,
          engine: spec.name,
          device,
          fixture: fixture.id,
          status: 'skipped',
          reason: fixture.unavailableReason ?? 'fixture media was not resolved',
          wallTimeSeconds: 0,
        });
        continue;
      }
      runs.push(await executeOneRun(options, spec, device, fixture));
    }
  }
  return {
    report: { host: options.host, generatedAt, entries: aggregateBenchRuns(runs), runs },
    findings,
  };
}
