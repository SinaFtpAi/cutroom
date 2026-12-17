/**
 * The `cutwright bench` feature (task P8.02): quality scoring, the
 * sequential measured orchestrator, and the report shape engine
 * resolution reads. The CLI command in `packages/cli` wires real
 * engine runners into {@link runBench}.
 */

export {
  extractTranscriptWords,
  metricIsLowerBetter,
  qualityPasses,
  wordErrorRate,
  wordsWithinRatio,
} from './quality.js';
export type { TranscriptWord } from './quality.js';
export {
  BENCH_DATA_CODE,
  BENCH_IO_CODE,
  aggregateBenchRuns,
  benchReportFileName,
  mergeBenchReports,
  renderBenchMarkdown,
  validateBenchReport,
  writeBenchMarkdownFile,
  writeBenchReportFile,
} from './report.js';
export type { BenchRunReport } from './report.js';
export { runBench } from './run.js';
export type {
  BenchEngineRunner,
  BenchRunOutcome,
  BenchRunRequest,
  BenchRunResult,
  ResolvedBenchFixture,
  RunBenchOptions,
} from './run.js';
