import { extname } from 'node:path';

import { CutwrightError, wordErrorRate, wordsWithinRatio } from '@cutwright/core';
import type { BenchEngineRunner, BenchRunOutcome, BenchRunRequest } from '@cutwright/core';
import {
  createAlignNode,
  createTranscribeNode,
  createVoiceCleanNode,
  createVoiceEnhanceNode,
} from '@cutwright/nodes';
import type { AudioBridgeRunner } from '@cutwright/nodes';

import { createMeasuredBridgeRunner } from './measured-bridge.js';
import type { BridgeMeasurement } from './measured-bridge.js';
import {
  benchAsset,
  benchContext,
  bridgeDevice,
  envSkip,
  executeBenchKind,
  okOutcome,
  readTranscriptWords,
  toolEnvSynced,
} from './node-helpers.js';

/**
 * The node-backed bench runner (task P8.02): executes the benchable
 * node kinds through their real factories on one fixture, scored
 * against the fixture reference where one exists. Everything else
 * records a skipped run naming the missing runner, so a full bench
 * lists every registry engine honestly. Bridge-backed kinds run
 * through the measured bridge runner (see `measured-bridge.ts`).
 */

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
 * Runs one transcribe bench (the `taraneh` local engine or the
 * `gemini` cloud engine) and scores it by word error rate against
 * the fixture reference transcript when the fixture carries one.
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @param request - The bench run request.
 * @param bridgeRunner - Bridge runner handed to the node factory.
 * @param measurement - Measurement sink for this run.
 * @returns The run outcome with measurements and quality.
 */
async function transcribeBench(
  options: NodeBenchRunnerOptions,
  request: BenchRunRequest,
  bridgeRunner: AudioBridgeRunner,
  measurement: BridgeMeasurement,
): Promise<BenchRunOutcome> {
  const { spec, fixture, device } = request;
  if (!toolEnvSynced(options.repoRoot, 'transcribe')) {
    return envSkip('transcribe');
  }
  if (spec.name === 'gemini' && (options.env.OPENROUTER_API_KEY ?? '') === '') {
    return {
      status: 'skipped',
      reason: 'OPENROUTER_API_KEY is not set, so the gemini engine cannot run',
    };
  }
  const kind = createTranscribeNode(bridgeRunner);
  const params =
    spec.name === 'gemini'
      ? kind.params.parse({ engine: 'gemini', device: 'auto', allowCpuFallback: true })
      : kind.params.parse({
          engine: 'local',
          device: bridgeDevice(device),
          allowCpuFallback: false,
        });
  const audio = await benchAsset(fixture.path ?? '', 'audio', fixture.id);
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
  return okOutcome(assets, measurement, qualityValue);
}

/**
 * Runs the align bench: forced alignment of the fixture reference
 * transcript against the fixture audio, scored by the share of
 * reference words timed within tolerance of the aligned words.
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @param request - The bench run request.
 * @param bridgeRunner - Bridge runner handed to the node factory.
 * @param measurement - Measurement sink for this run.
 * @returns The run outcome with measurements and quality.
 */
async function alignBench(
  options: NodeBenchRunnerOptions,
  request: BenchRunRequest,
  bridgeRunner: AudioBridgeRunner,
  measurement: BridgeMeasurement,
): Promise<BenchRunOutcome> {
  const { fixture, device } = request;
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
  const params = kind.params.parse({ device: bridgeDevice(device), allowCpuFallback: false });
  const audio = await benchAsset(fixture.path ?? '', 'audio', fixture.id);
  const transcript = await benchAsset(fixture.referenceTranscriptPath, 'words', fixture.id);
  const assets = await executeBenchKind(kind, benchContext(params, { audio, transcript }, request));
  let qualityValue: number | undefined;
  if (assets[0] !== undefined) {
    const referenceWords = await readTranscriptWords(fixture.referenceTranscriptPath);
    const candidateWords = await readTranscriptWords(assets[0].path);
    qualityValue = wordsWithinRatio(referenceWords, candidateWords, 0.02);
  }
  return okOutcome(assets, measurement, qualityValue);
}

/**
 * Runs the voice-clean bench on the fixture audio. The tool decodes
 * any media through ffmpeg, so a manifest slice needs no wav
 * extraction; no quality reference exists yet, so the run records
 * time and output size only (and therefore no quality verdict).
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @param request - The bench run request.
 * @param bridgeRunner - Bridge runner handed to the node factory.
 * @param measurement - Measurement sink for this run.
 * @returns The run outcome with measurements.
 */
async function voiceCleanBench(
  options: NodeBenchRunnerOptions,
  request: BenchRunRequest,
  bridgeRunner: AudioBridgeRunner,
  measurement: BridgeMeasurement,
): Promise<BenchRunOutcome> {
  if (!toolEnvSynced(options.repoRoot, 'voiceclean')) {
    return envSkip('voiceclean');
  }
  const kind = createVoiceCleanNode(bridgeRunner);
  const params = kind.params.parse({ loudnorm: false });
  const audio = await benchAsset(request.fixture.path ?? '', 'audio', request.fixture.id);
  const assets = await executeBenchKind(kind, benchContext(params, { audio }, request));
  return okOutcome(assets, measurement);
}

/**
 * Runs the voice-enhance bench. The tool contract is wav in, wav
 * out (ClearVoice reads no container), so a non-wav fixture slice
 * records a skipped run instead of a doomed failed run; fixtures
 * carrying audio for this node declare it through
 * `applicable_nodes` plus a wav slice.
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @param request - The bench run request.
 * @param bridgeRunner - Bridge runner handed to the node factory.
 * @param measurement - Measurement sink for this run.
 * @returns The run outcome with measurements, or a skipped reason.
 */
async function voiceEnhanceBench(
  options: NodeBenchRunnerOptions,
  request: BenchRunRequest,
  bridgeRunner: AudioBridgeRunner,
  measurement: BridgeMeasurement,
): Promise<BenchRunOutcome> {
  const fixturePath = request.fixture.path ?? '';
  if (extname(fixturePath).toLowerCase() !== '.wav') {
    return {
      status: 'skipped',
      reason: 'voice-enhance bench needs a wav fixture (the enhance tool takes wav in, wav out)',
    };
  }
  if (!toolEnvSynced(options.repoRoot, 'voiceenhance')) {
    return envSkip('voiceenhance');
  }
  const kind = createVoiceEnhanceNode(bridgeRunner);
  const params = kind.params.parse({});
  const audio = await benchAsset(fixturePath, 'audio', request.fixture.id);
  const assets = await executeBenchKind(kind, benchContext(params, { audio }, request));
  return okOutcome(assets, measurement);
}

/**
 * Executes one node-backed bench request, or records why it cannot
 * run yet (no runner, unsynced env, missing key, reference or wav).
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @param request - The bench run request.
 * @returns The run outcome with measurements and quality.
 */
async function runNodeBenchRequest(
  options: NodeBenchRunnerOptions,
  request: BenchRunRequest,
): Promise<BenchRunOutcome> {
  const { spec, fixture } = request;
  if (fixture.path === undefined) {
    return { status: 'skipped', reason: 'fixture media was not resolved' };
  }
  const measurement: BridgeMeasurement = {};
  const bridgeRunner =
    options.bridgeRunner ??
    createMeasuredBridgeRunner({ repoRoot: options.repoRoot, env: options.env, measurement });
  if (spec.node === 'transcribe' && (spec.name === 'taraneh' || spec.name === 'gemini')) {
    return transcribeBench(options, request, bridgeRunner, measurement);
  }
  if (spec.node === 'align' && spec.name === 'wav2vec2-persian-ctc') {
    return alignBench(options, request, bridgeRunner, measurement);
  }
  if (spec.node === 'voice-clean' && spec.name === 'deepfilternet') {
    return voiceCleanBench(options, request, bridgeRunner, measurement);
  }
  if (spec.node === 'voice-enhance' && spec.name === 'mossformer2') {
    return voiceEnhanceBench(options, request, bridgeRunner, measurement);
  }
  return {
    status: 'skipped',
    reason: `no bench runner registered for node ${spec.node} engine ${spec.name} yet`,
  };
}

/**
 * Creates the bench engine runner backed by the real node kinds.
 * A thrown node failure becomes a failed run outcome carrying the
 * finding message, so one broken engine never stops the bench.
 *
 * @param options - Repo root, environment and bridge runner seam.
 * @returns The bench engine runner for the bench command.
 */
export function createNodeBenchRunner(options: NodeBenchRunnerOptions): BenchEngineRunner {
  return async (request) => {
    try {
      return await runNodeBenchRequest(options, request);
    } catch (error) {
      return {
        status: 'failed',
        reason:
          error instanceof CutwrightError
            ? error.finding.message
            : error instanceof Error
              ? error.message
              : String(error),
      };
    }
  };
}
