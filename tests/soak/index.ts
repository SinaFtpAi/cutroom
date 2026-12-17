import { evaluateSoakReport } from './evaluate.js';
import { renderSoakMarkdown } from './render.js';
import { DRILL_START_ISO, runOperatorDrill } from './operator-drill.js';
import { collectSoakObservationFromDrill } from './scheduler-sim.js';
import type { SoakObservation, SoakReport } from './types.js';

export { evaluateSoakReport, p95 } from './evaluate.js';
export { renderSoakMarkdown } from './render.js';
export { SOAK_CONSTANTS, SOAK_ROW_CHECK_IDS } from './types.js';
export type {
  SoakBlockedCandidate,
  SoakCheckId,
  SoakCheckResult,
  SoakClaimObservation,
  SoakDiskObservation,
  SoakEditObservation,
  SoakEventStreamObservation,
  SoakJobObservation,
  SoakKillObservation,
  SoakMemorySample,
  SoakObservation,
  SoakOperatorAction,
  SoakOperatorObservation,
  SoakProjectObservation,
  SoakReport,
  SoakUrgentCheck,
} from './types.js';
export type { OperatorDrillResult } from './operator-drill.js';

/**
 * Collects one complete local accelerated soak observation: the real
 * HTTP operator drill (five operators, three projects, twenty edits) plus
 * the logical-clock scheduler simulation (24 hours, pressure, kills,
 * restart and event-stream reconnect).
 *
 * @param options - Optional start instant and skip-drill hook for tests.
 * @returns The raw observation.
 */
export async function collectLocalSoakObservation(
  options: {
    startIso?: string;
    drill?: Awaited<ReturnType<typeof runOperatorDrill>>;
  } = {},
): Promise<SoakObservation> {
  const startIso = options.startIso ?? DRILL_START_ISO;
  const drill = options.drill ?? (await runOperatorDrill(startIso));
  return await collectSoakObservationFromDrill({ drill, startIso });
}

/**
 * Runs the local accelerated soak and evaluates every row S check.
 *
 * @param options - Optional start instant and pre-run drill result.
 * @returns The evaluated report.
 */
export async function runLocalSoak(
  options: {
    startIso?: string;
    drill?: Awaited<ReturnType<typeof runOperatorDrill>>;
  } = {},
): Promise<SoakReport> {
  const observation = await collectLocalSoakObservation(options);
  return evaluateSoakReport(observation);
}

/**
 * Runs the local soak and renders the review markdown.
 *
 * @param options - Optional start instant and pre-run drill result.
 * @returns The markdown report.
 */
export async function generateLocalSoakMarkdown(
  options: {
    startIso?: string;
    drill?: Awaited<ReturnType<typeof runOperatorDrill>>;
  } = {},
): Promise<string> {
  const report = await runLocalSoak(options);
  return renderSoakMarkdown(report);
}
