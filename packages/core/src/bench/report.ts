import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BenchReportSchema, type BenchReportEntry, type BenchRun } from '@cutwright/schema';

import { CutwrightError, finding } from '../findings.js';
import { metricIsLowerBetter } from './quality.js';

/**
 * The bench report of task P8.02: schema validation, aggregation of
 * per-fixture runs into the canonical entries task P8.01 resolution
 * reads, the Markdown table, and the atomic report writers. Entries
 * stay byte-compatible with the P8.01 bench parser (same field
 * names), so `bench/<host>.json` written here drives engine choice
 * there without translation.
 */

/**
 * Finding code for a bench fixture or report that fails its schema.
 */
export const BENCH_DATA_CODE = 'CR-E9220' as const;

/**
 * Finding code for a bench report file that could not be written.
 */
export const BENCH_IO_CODE = 'CR-E9221' as const;

/**
 * One bench report as `cutwright bench` writes it: the host it was
 * measured on, the aggregated entries resolution reads, and the
 * per-fixture runs behind them.
 */
export interface BenchRunReport {
  /** Bench host key: hostname plus CPU model. */
  host: string;
  /** ISO timestamp of the bench run, when stamped. */
  generatedAt?: string | undefined;
  /** One aggregated entry per node, engine and device. */
  entries: BenchReportEntry[];
  /** One evidence row per fixture run, in execution order. */
  runs: BenchRun[];
}

/**
 * Tests whether a value is a valid bench report under the schema in
 * `@cutwright/schema`: the boundary check every report passes before
 * it is written or trusted.
 *
 * @param value - Parsed JSON value or in-memory report to validate.
 * @returns True when the value satisfies the bench report schema.
 */
export function validateBenchReport(value: unknown): boolean {
  return BenchReportSchema.safeParse(value).success;
}

/**
 * Builds the report file name for one host key: spaces and other
 * characters a CPU model name can carry become dashes, so the file
 * name stays one safe path component while the JSON `host` field
 * keeps the exact bench host key resolution matches on.
 *
 * @param host - Bench host key from `benchHostKey`.
 * @returns The report file name, such as `my-host--My-CPU.json`.
 */
export function benchReportFileName(host: string): string {
  const safeHost = host.replaceAll(/[^A-Za-z0-9._-]+/g, '-') || 'unknown-host';
  return `${safeHost}.json`;
}

/**
 * Sums the present numeric values of one run field across runs, or
 * returns undefined when no run measured it, so an unmeasured field
 * stays absent instead of reading as a measured zero.
 *
 * @param runs - Runs in the group being aggregated.
 * @param readValue - Reads the field from one run.
 * @returns The sum, or undefined when unmeasured everywhere.
 */
function sumMeasured(
  runs: readonly BenchRun[],
  readValue: (run: BenchRun) => number | undefined,
): number | undefined {
  let total: number | undefined;
  for (const run of runs) {
    const value = readValue(run);
    if (value !== undefined) {
      total = (total ?? 0) + value;
    }
  }
  return total;
}

/**
 * Folds the runs of one node, engine and device into its aggregated
 * entry: timings and output sum over measured runs, peak memory
 * takes the highest run, quality keeps the worst measured value
 * (the direction comes from the metric name), and the entry passes
 * only when every measured run passed and no run failed. The
 * `qualityPass` field is omitted when no run measured quality
 * (every run skipped, or ok but unscored): an unmeasured engine is
 * not a failed engine, and P8.01 lint reads `qualityPass: false` as
 * a failed quality check, so emitting false here would fail every
 * preset selecting an engine the bench merely could not score. A
 * failed run beside measured runs does count as a failure: the
 * entry then reports false even when every measured run passed.
 *
 * @param runs - Runs of this one entry group.
 * @returns The aggregated entry.
 */
function aggregateEntry(runs: readonly BenchRun[]): BenchReportEntry {
  const firstRun = runs[0];
  const measuredRuns = runs.filter((run) => run.status === 'ok');
  const qualityRuns = runs.filter((run) => run.qualityValue !== undefined);
  const qualityMetric = qualityRuns[0]?.qualityMetric ?? firstRun?.qualityMetric;
  let worstQualityValue: number | undefined;
  if (qualityMetric !== undefined && qualityRuns.length > 0) {
    const measuredValues = qualityRuns.flatMap((run) =>
      run.qualityValue === undefined ? [] : [run.qualityValue],
    );
    worstQualityValue = metricIsLowerBetter(qualityMetric)
      ? Math.max(...measuredValues)
      : Math.min(...measuredValues);
  }
  const hasFailedRun = runs.some((run) => run.status === 'failed');
  const allMeasuredPassed =
    qualityRuns.length > 0 && qualityRuns.every((run) => run.qualityPass === true);
  // No measured quality means no verdict: omit the field instead of
  // reporting a failure nobody measured (see the docstring above).
  const qualityPass = qualityRuns.length === 0 ? undefined : allMeasuredPassed && !hasFailedRun;
  const peakRssValues = runs.flatMap((run) => (run.peakRssMb === undefined ? [] : [run.peakRssMb]));
  const fixtureIds = [...new Set(runs.map((run) => run.fixture))];
  const wallTimeSeconds = sumMeasured(measuredRuns, (run) => run.wallTimeSeconds);
  const cpuTimeSeconds = sumMeasured(measuredRuns, (run) => run.cpuTimeSeconds);
  const outputBytes = sumMeasured(measuredRuns, (run) => run.outputBytes);
  return {
    node: firstRun?.node ?? '',
    engine: firstRun?.engine ?? '',
    ...(firstRun?.device === undefined ? {} : { device: firstRun.device }),
    ...(qualityPass === undefined ? {} : { qualityPass }),
    ...(qualityMetric === undefined ? {} : { qualityMetric }),
    ...(worstQualityValue === undefined ? {} : { qualityValue: worstQualityValue }),
    ...(wallTimeSeconds === undefined ? {} : { wallTimeSeconds }),
    ...(cpuTimeSeconds === undefined ? {} : { cpuTimeSeconds }),
    ...(peakRssValues.length === 0 ? {} : { peakRssMb: Math.max(...peakRssValues) }),
    ...(outputBytes === undefined ? {} : { outputBytes }),
    fixtureIds,
  };
}

/**
 * Aggregates per-fixture runs into one entry per node, engine and
 * device, sorted by node then engine then device so reports read
 * the same on every host.
 *
 * @param runs - Bench runs in execution order.
 * @returns Aggregated entries, one per measured group.
 */
export function aggregateBenchRuns(runs: readonly BenchRun[]): BenchReportEntry[] {
  const groups = new Map<string, BenchRun[]>();
  for (const run of runs) {
    const key = `${run.node}/${run.engine}/${run.device ?? ''}`;
    const group = groups.get(key) ?? [];
    group.push(run);
    groups.set(key, group);
  }
  return [...groups.values()].map((groupRuns) => aggregateEntry(groupRuns)).sort(compareEntries);
}

/**
 * Orders two aggregated entries by node, then engine, then device,
 * so merged and freshly aggregated reports read the same.
 *
 * @param left - First entry.
 * @param right - Second entry.
 * @returns Negative when left sorts first, positive when right does.
 */
function compareEntries(left: BenchReportEntry, right: BenchReportEntry): number {
  if (left.node !== right.node) {
    return left.node < right.node ? -1 : 1;
  }
  if (left.engine !== right.engine) {
    return left.engine < right.engine ? -1 : 1;
  }
  const leftDevice = left.device ?? '';
  const rightDevice = right.device ?? '';
  return leftDevice < rightDevice ? -1 : leftDevice > rightDevice ? 1 : 0;
}

/**
 * Keys one entry or run by node, engine and device: the combo a
 * filtered bench replaces in an existing host report.
 *
 * @param subject - Entry or run to key.
 * @returns The combo key.
 */
function comboKey(subject: { node: string; engine: string; device?: string | undefined }): string {
  return `${subject.node}/${subject.engine}/${subject.device ?? ''}`;
}

/**
 * Merges one bench invocation into the report already on disk: only
 * the node, engine and device combos this invocation benched are
 * replaced, so a filtered run (`--node transcribe`) never erases
 * other nodes' measured entries. The merged report carries the new
 * invocation's timestamp, entries sorted like a fresh aggregation,
 * and the kept evidence runs ahead of the new ones.
 *
 * @param existing - Report read from the host file, when one stood.
 * @param next - Report measured by this invocation.
 * @returns The merged report to write.
 */
export function mergeBenchReports(existing: BenchRunReport, next: BenchRunReport): BenchRunReport {
  const replacedKeys = new Set(next.entries.map((entry) => comboKey(entry)));
  // A combo can carry runs but no entry only in hand-written files;
  // replacing by run keys too keeps the evidence consistent.
  for (const run of next.runs) {
    replacedKeys.add(comboKey(run));
  }
  return {
    host: next.host,
    ...(next.generatedAt === undefined ? {} : { generatedAt: next.generatedAt }),
    entries: [
      ...existing.entries.filter((entry) => !replacedKeys.has(comboKey(entry))),
      ...next.entries,
    ].sort(compareEntries),
    runs: [...existing.runs.filter((run) => !replacedKeys.has(comboKey(run))), ...next.runs],
  };
}

/**
 * Formats one optional measured number for the Markdown table, or a
 * dash when the run never measured it.
 *
 * @param value - Measured value, when present.
 * @param digitsAfterPoint - Fraction digits for seconds-like values.
 * @returns The table cell text.
 */
function formatMeasured(value: number | undefined, digitsAfterPoint: number): string {
  return value === undefined ? '-' : value.toFixed(digitsAfterPoint);
}

/**
 * Renders the bench report as a Markdown table: one row per fixture
 * run, the same evidence shape as the bench report, so a bench result
 * pastes into a report or review as-is.
 *
 * @param report - Bench report to render.
 * @returns Markdown text without a trailing newline.
 */
export function renderBenchMarkdown(report: BenchRunReport): string {
  const lines: string[] = [
    `# cutwright bench: ${report.host}`,
    '',
    `Generated: ${report.generatedAt ?? 'unknown'}`,
    '',
    '| node | engine | device | fixture | status | wall_s | cpu_s | rss_mb | output_bytes | quality | pass |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const run of report.runs) {
    const qualityText =
      run.qualityValue === undefined
        ? '-'
        : `${run.qualityMetric ?? 'quality'}=${String(run.qualityValue)}`;
    const passText = run.qualityPass === undefined ? '-' : String(run.qualityPass);
    const reasonText = run.reason === undefined ? '' : ` (${run.reason})`;
    lines.push(
      `| ${run.node} | ${run.engine} | ${run.device ?? '-'} | ${run.fixture} | ${run.status}${reasonText} | ${formatMeasured(run.wallTimeSeconds, 2)} | ${formatMeasured(run.cpuTimeSeconds, 2)} | ${formatMeasured(run.peakRssMb, 0)} | ${run.outputBytes === undefined ? '-' : String(run.outputBytes)} | ${qualityText} | ${passText} |`,
    );
  }
  return lines.join('\n');
}

/**
 * Writes text to one path atomically: a sibling temp file first,
 * then a rename over the final name, so a reader never sees a
 * half-written report (constitution C4).
 *
 * @param finalPath - Path of the finished file.
 * @param text - File content.
 * @returns Resolves once the final file stands complete.
 */
async function writeFileAtomically(finalPath: string, text: string): Promise<void> {
  const tempPath = `${finalPath}.tmp-${String(process.pid)}`;
  await writeFile(tempPath, text, 'utf8');
  await rename(tempPath, finalPath);
}

/**
 * Validates and writes one bench report to `<benchDir>/<host>.json`
 * (the host key sanitized for a file name), atomically. An invalid
 * report is refused with CR-E9220 before any file is touched; a
 * filesystem failure becomes CR-E9221.
 *
 * @param benchDir - Folder holding host reports (`bench/` in a repo).
 * @param report - Report to validate and write.
 * @returns The path written.
 * @throws {CutwrightError} CR-E9220 when the report fails its schema,
 *   CR-E9221 when the write fails.
 */
export async function writeBenchReportFile(
  benchDir: string,
  report: BenchRunReport,
): Promise<string> {
  if (!validateBenchReport(report)) {
    throw new CutwrightError(finding(BENCH_DATA_CODE));
  }
  const finalPath = join(benchDir, benchReportFileName(report.host));
  try {
    await mkdir(benchDir, { recursive: true });
    await writeFileAtomically(finalPath, `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    throw new CutwrightError(
      finding(BENCH_IO_CODE, {
        message: `Could not write the bench report to ${finalPath}.`,
        data: { path: finalPath },
      }),
      { cause: error },
    );
  }
  return finalPath;
}

/**
 * Writes the Markdown table of one bench report beside its JSON
 * report (`<host>.md`), atomically, so the table a human reads and
 * the JSON resolution reads always come from the same run.
 *
 * @param benchDir - Folder holding host reports.
 * @param report - Report whose Markdown table is written.
 * @returns The path written.
 * @throws {CutwrightError} CR-E9221 when the write fails.
 */
export async function writeBenchMarkdownFile(
  benchDir: string,
  report: BenchRunReport,
): Promise<string> {
  const markdownName = benchReportFileName(report.host).replace(/\.json$/, '.md');
  const finalPath = join(benchDir, markdownName);
  try {
    await mkdir(benchDir, { recursive: true });
    await writeFileAtomically(finalPath, `${renderBenchMarkdown(report)}\n`);
  } catch (error) {
    throw new CutwrightError(
      finding(BENCH_IO_CODE, {
        message: `Could not write the bench Markdown table to ${finalPath}.`,
        data: { path: finalPath },
      }),
      { cause: error },
    );
  }
  return finalPath;
}
