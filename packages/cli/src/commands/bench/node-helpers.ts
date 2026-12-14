import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { extractTranscriptWords } from '@cutroom/core';
import type {
  Asset,
  BenchRunOutcome,
  BenchRunRequest,
  EngineDevice,
  Logger,
  Locks,
  NodeContext,
  NodeKind,
  PortType,
  TranscriptWord,
} from '@cutroom/core';
import { hashFileSha256 } from '@cutroom/nodes';

import type { BridgeMeasurement } from './measured-bridge.js';

/**
 * Shared helpers of the node-backed bench runner: stamped input
 * assets, the bench node context, transcript reading for scoring,
 * and the outcome folds every per-kind runner shares.
 */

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
export async function benchAsset(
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
    producedBy: { node: 'bench', kind: 'bench', kindVersion: 'bench', inputs: [] },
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
export function benchContext<Params>(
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
export async function executeBenchKind<Params>(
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
export async function readTranscriptWords(filePath: string): Promise<TranscriptWord[]> {
  try {
    return extractTranscriptWords(JSON.parse(await readFile(filePath, 'utf8')) as unknown);
  } catch {
    return [];
  }
}

/**
 * Tests whether a Python tool env is synced in this checkout, the
 * cpu_bench.sh pre-check: bench never downloads or syncs anything.
 *
 * @param repoRoot - Repo root holding `py/tools`.
 * @param tool - Tool directory name under `py/tools`.
 * @returns True when `py/tools/<tool>/.venv` exists.
 */
export function toolEnvSynced(repoRoot: string, tool: string): boolean {
  return existsSync(join(repoRoot, 'py', 'tools', tool, '.venv'));
}

/**
 * Maps a bench device to the device string a bridge node accepts.
 *
 * @param device - Device being benched.
 * @returns `cpu`, `cuda`, or `auto` for openvino (bridge tools take no openvino device).
 */
export function bridgeDevice(device: EngineDevice): 'cpu' | 'cuda' | 'auto' {
  return device === 'openvino' ? 'auto' : device;
}

/**
 * The standard skipped outcome for an unsynced tool env.
 *
 * @param tool - Tool directory name whose env is missing.
 * @returns The skipped outcome.
 */
export function envSkip(tool: string): BenchRunOutcome {
  return {
    status: 'skipped',
    reason: `env not synced for py/tools/${tool} (run uv sync in that tool folder first)`,
  };
}

/**
 * Folds executed assets and the bridge measurement into one ok
 * outcome, attaching a quality value when the run scored one.
 *
 * @param assets - Assets the node execution produced.
 * @param measurement - Measurements the bridge runner collected.
 * @param qualityValue - Scored quality value, when scored.
 * @returns The ok outcome.
 */
export function okOutcome(
  assets: readonly Asset[],
  measurement: BridgeMeasurement,
  qualityValue?: number,
): BenchRunOutcome {
  return {
    status: 'ok',
    outputPaths: assets.map((asset) => asset.path),
    outputBytes: assets.reduce((total, asset) => total + asset.bytes, 0),
    ...(measurement.cpuTimeSeconds === undefined
      ? {}
      : { cpuTimeSeconds: measurement.cpuTimeSeconds }),
    ...(measurement.peakRssMb === undefined ? {} : { peakRssMb: measurement.peakRssMb }),
    ...(qualityValue === undefined ? {} : { qualityValue }),
  };
}
