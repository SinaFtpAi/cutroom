import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  benchReportFileName,
  mergeBenchReports,
  validateBenchReport,
  writeBenchMarkdownFile,
  writeBenchReportFile,
} from '@cutwright/core';
import type { BenchRunReport } from '@cutwright/core';

/**
 * Merged bench report writing (task P8.02): reads the host report
 * already on disk and merges this invocation into it, so a
 * filtered bench replaces only the combos it measured.
 */

/**
 * Reads the host report already on disk, when one stands valid:
 * the merge base for this invocation. A missing or invalid file
 * reads as undefined, and this invocation's report then stands
 * alone (a corrupt report must not block a fresh bench).
 *
 * @param benchDir - Folder holding host reports.
 * @param host - Bench host key of this invocation.
 * @returns The existing report, or undefined.
 */
export async function loadExistingBenchReport(
  benchDir: string,
  host: string,
): Promise<BenchRunReport | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(benchDir, benchReportFileName(host)), 'utf8'),
    );
    if (!validateBenchReport(parsed)) {
      return undefined;
    }
    const candidate = parsed as BenchRunReport;
    const runs = (parsed as { runs?: BenchRunReport['runs'] }).runs;
    return runs === undefined ? { ...candidate, runs: [] } : candidate;
  } catch {
    return undefined;
  }
}

/**
 * Merges this invocation into the existing host report and writes
 * both files: only the combos this invocation benched replace the
 * stored entries and runs, so a filtered run never erases other
 * nodes' measured results.
 *
 * @param benchDir - Folder holding host reports.
 * @param report - Report measured by this invocation.
 * @returns The merged report that was written.
 */
export async function writeMergedBenchReports(
  benchDir: string,
  report: BenchRunReport,
): Promise<BenchRunReport> {
  const existing = await loadExistingBenchReport(benchDir, report.host);
  const merged = existing === undefined ? report : mergeBenchReports(existing, report);
  await writeBenchReportFile(benchDir, merged);
  await writeBenchMarkdownFile(benchDir, merged);
  return merged;
}
