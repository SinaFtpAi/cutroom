import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  BENCH_IO_CODE,
  CutroomError,
  FileLocks,
  benchHostKey,
  benchReportFileName,
  envelope,
  finding,
  renderBenchMarkdown,
  runBench,
} from '@cutroom/core';
import type {
  BenchEngineRunner,
  BenchRunReport,
  Envelope,
  Finding,
  Locks,
  ResolvedBenchFixture,
} from '@cutroom/core';
import type { AudioBridgeRunner } from '@cutroom/nodes';

import { EXIT_CODES } from '../commands.js';
import type { ExitCode } from '../commands.js';
import type { CommandContext, CommandOutcome } from '../render.js';
import { loadBenchFixturesFile } from './bench/fixtures-file.js';
import { resolveBenchFixtures } from './bench/fixtures.js';
import { writeMergedBenchReports } from './bench/write-report.js';
import { createNodeBenchRunner } from './bench/node-runner.js';

export { benchMediaCachePath, syntheticBenchCacheDir } from './bench/cache.js';
export { loadBenchFixturesFile } from './bench/fixtures-file.js';
export { resolveBenchFixtures } from './bench/fixtures.js';
export { writeMergedBenchReports } from './bench/write-report.js';
export {
  createMeasuredBridgeRunner,
  parseTimeMeasurements,
  signalWithTimeout,
} from './bench/measured-bridge.js';
export type { BridgeMeasurement, MeasuredBridgeRunnerOptions } from './bench/measured-bridge.js';
export { createNodeBenchRunner } from './bench/node-runner.js';
export type { NodeBenchRunnerOptions } from './bench/node-runner.js';

/**
 * The `cutroom bench` command (task P8.02, architecture section 7):
 * runs every selected registry engine on the fixed fixtures of
 * `bench/fixtures.yaml` through the real node kinds, one at a time
 * under the machine locks, and writes `bench/<host>.json` plus its
 * Markdown table. Bridge-backed engines run through the measured
 * bridge runner (see `commands/bench/measured-bridge.ts`); an
 * engine with no runner, an unsynced tool env, a non-applicable
 * fixture or a missing fixture is recorded as skipped, never
 * silently dropped. A filtered invocation merges into the existing
 * host report (only the combos it benched are replaced), and usage
 * errors and interrupted runs with nothing recorded never touch
 * the file on disk.
 */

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
  /** The measured report (merged with the host file when written). */
  report: BenchRunReport;
  /** Findings raised by fixture validation, filters or writes. */
  findings: Finding[];
  /** Frozen exit code: 0 ok, 1 findings error, 2 usage error, 130 interrupted. */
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
 * {@link runBench} under the machine locks, then merges the result
 * into `bench/<host>.json` and its Markdown table atomically.
 * Unknown filters are usage findings (exit 2) and never touch the
 * host report; an interrupted bench exits 130 (the frozen
 * interrupted code) and, when it recorded no runs, also leaves the
 * host report untouched; invalid fixture data and report write
 * failures are error findings (exit 1); skipped engines never fail
 * the bench. This stays one function past 50 lines on purpose: the
 * validate, materialize, run, merge-write and exit-code steps
 * share the report, findings and paths, and splitting them would
 * only move that wiring into a context bag (the `align.ts`
 * precedent).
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
  const interrupted =
    findings.some((item) => item.code === 'CR-E4306') || options.signal?.aborted === true;
  const usageError = findings.some((item) => item.code === 'CR-E8001');
  // A usage error measured nothing and an interrupted bench with no
  // recorded runs measured nothing either: neither may erase or
  // replace the host report other invocations measured.
  const shouldWrite = !usageError && !(interrupted && benchResult.report.runs.length === 0);
  let reportToReturn = benchResult.report;
  let wroteReports = false;
  if (shouldWrite) {
    try {
      reportToReturn = await writeMergedBenchReports(benchDir, benchResult.report);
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
  }
  const exitCode: ExitCode = interrupted
    ? EXIT_CODES.interrupted
    : usageError
      ? EXIT_CODES.usageError
      : findings.some((item) => item.severity === 'error')
        ? EXIT_CODES.findingsError
        : EXIT_CODES.success;
  return buildResult(reportToReturn, findings, exitCode, wroteReports);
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
