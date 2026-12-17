import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { evaluateSoakReport } from './evaluate.js';
import { renderSoakMarkdown } from './render.js';
import { SoakEventStream } from './event-stream.js';
import {
  DRILL_START_ISO,
  applyOperatorSetup,
  emptyOperatorScenarioState,
  operatorSetupPayload,
} from './operator-drill.js';
import { collectSoakObservationFromDrill } from './scheduler-sim.js';
import { SoakServerProcess } from './server-process.js';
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
  SoakDraftObservation,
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
export { runEventStreamRestartProbe } from './event-stream.js';

/**
 * Collects one complete local accelerated soak observation: a real
 * child server process serving the real HTTP API and SSE endpoint, real
 * operator clients acting across the 24-hour logical window, fake agent
 * drafts, real worker and per-job child processes with measured kernel
 * peak memory, real disk-free samples and admission probes, one OS
 * process restart, and the logical-clock scheduler simulation.
 *
 * @param options - Optional fixed start instant for clocked records.
 * @returns The raw observation.
 */
export async function collectLocalSoakObservation(
  options: { startIso?: string } = {},
): Promise<SoakObservation> {
  const startIso = options.startIso ?? DRILL_START_ISO;
  const soakRoot = join(homedir(), '.cache');
  await mkdir(soakRoot, { recursive: true });
  const workDir = await mkdtemp(join(soakRoot, 'cutwright-soak-'));
  const dataDir = join(workDir, 'server');
  const server = new SoakServerProcess({
    dataDir,
    eventLogPath: join(dataDir, 'events.jsonl'),
  });
  let eventStream: SoakEventStream | null = null;
  try {
    await server.start();
    const drill = emptyOperatorScenarioState();
    const setup = await server.setup(operatorSetupPayload());
    await applyOperatorSetup(drill, server.baseUrl, setup);
    const owner = drill.operators[0];
    if (owner === undefined) {
      throw new Error('local soak setup created no operators');
    }
    eventStream = new SoakEventStream({
      server,
      operatorName: owner.name,
      operatorId: owner.id,
      projectIds: drill.projects.map((project) => project.id),
    });
    await eventStream.start();
    return await collectSoakObservationFromDrill({
      drill,
      startIso,
      server,
      eventStream,
      workDir,
    });
  } finally {
    if (eventStream !== null) {
      await eventStream.finish().catch(() => undefined);
    }
    await server.stop().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Runs the local accelerated soak and evaluates every row S check.
 *
 * @param options - Optional fixed start instant.
 * @returns The evaluated report.
 */
export async function runLocalSoak(options: { startIso?: string } = {}): Promise<SoakReport> {
  const observation = await collectLocalSoakObservation(options);
  return evaluateSoakReport(observation);
}

/**
 * Runs the local soak and renders the review markdown.
 *
 * @param options - Optional fixed start instant.
 * @returns The markdown report.
 */
export async function generateLocalSoakMarkdown(
  options: { startIso?: string } = {},
): Promise<string> {
  const report = await runLocalSoak(options);
  return renderSoakMarkdown(report);
}
