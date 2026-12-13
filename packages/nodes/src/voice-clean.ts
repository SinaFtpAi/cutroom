import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, FindingSink, Logger, NodeContext, NodeKind } from '@cutroom/core';
import { z } from 'zod';

import type { BridgeRunner } from './internal/bridge-helpers.js';
import { bridgeOperationFailure, privateBridgeOutDir } from './internal/bridge-helpers.js';
import { runSingleOutputBridgeOperation } from './internal/single-output.js';

/**
 * Params of the `voice-clean` node kind, validated at the boundary
 * before execution and mirrored by the voiceclean tool's pydantic
 * request model (the bridge contract test compares the two).
 */
export const VoiceCleanParamsSchema = z.strictObject({
  loudnorm: z.boolean().default(false),
});

/**
 * Inferred `voice-clean` node params.
 */
export type VoiceCleanParams = z.infer<typeof VoiceCleanParamsSchema>;

/**
 * The bridge runner seam under its audio spelling, kept for the
 * existing node factories and exports; the neutral definition is
 * {@link BridgeRunner} in `internal/bridge-helpers.ts`.
 */
export type AudioBridgeRunner = BridgeRunner;

/**
 * Runner seam for the `voice-clean` factory.
 */
export type VoiceCleanBridgeRunner = AudioBridgeRunner;

/**
 * Memory cap for one clean, in megabytes. The chain enhances 60 s
 * float chunks at 48 kHz (about 11 MB of audio) and keeps memory
 * flat on long takes, so the cap covers torch plus the model with
 * generous headroom (voiceclean README, chunking notes). It was
 * first tuned for the bridge runner's `prlimit --as` fallback,
 * whose address-space accounting must clear torch's CUDA library
 * mappings: the CUDA build fails to import at 4 GiB
 * (``libtorch_cuda.so: failed to map segment``) and cuDNN fails to
 * load its sublibrary during the first convolution at 8 GiB, while
 * 16 GiB runs the real reel-15 clean. The bridge now prefers a
 * resident-memory systemd scope (section 9), where 16 GiB is
 * headroom rather than address space.
 */
const VOICE_CLEAN_MEMORY_MB = 16384;

/**
 * Bridge timeout for one clean, in milliseconds. The runner default
 * is ten minutes; a long take cleans chunk by chunk on CPU and the
 * first run also downloads the DeepFilterNet weights, so the node
 * allows thirty minutes rather than failing a healthy clean.
 */
const VOICE_CLEAN_TIMEOUT_MS = 30 * 60_000;

/**
 * Options for {@link runAudioBridgeOperation}, the shared execution
 * path of the single-audio-file bridge nodes.
 */
export interface AudioBridgeRunOptions {
  /** Bridge tool directory name under `py/tools`, such as `voiceclean`. */
  tool: string;
  /** Operation the tool should perform, such as `clean`. */
  operation: string;
  /** Output name the response must carry, such as `cleaned`. */
  outputName: string;
  /** Validated node params, sent as the request `params`. */
  params: Record<string, unknown>;
  /** The input audio asset the operation reads. */
  input: Asset;
  /** Folder the tool moves its finished output into. */
  outDir: string;
  /** Scratch folder the tool writes its output to while running. */
  tmpDir: string;
  /** Cancellation signal forwarded to the bridge runner. */
  signal: AbortSignal;
  /** Node logger bridge log lines are forwarded to. */
  log: Logger;
  /** Sink receiving every finding the tool reports. */
  findings: FindingSink;
  /** Runner to invoke; defaults are owned by the node factories. */
  runner: AudioBridgeRunner;
  /** Node memory cap forwarded to the runner, in megabytes. */
  memoryMb: number;
  /** Bridge timeout forwarded to the runner, in milliseconds. */
  timeoutMs: number;
  /** Node kind name stamped on the produced asset. */
  kind: string;
  /** Node kind version stamped on the produced asset. */
  kindVersion: string;
}

/**
 * Runs one single-output audio bridge operation and hashes its file.
 *
 * The audio spelling of {@link runSingleOutputBridgeOperation}:
 * shared by `voice-clean` here and `voice-enhance` in its own file,
 * both of which wire the `audio` input port to one named audio
 * output.
 *
 * @param options - Tool, operation, params, folders and sinks.
 * @returns The single produced audio asset, keyed by its SHA-256.
 * @throws {CutroomError} The first error finding on tool failure, or
 *   `CR-E2001` when a successful response names no output file.
 */
export async function runAudioBridgeOperation(options: AudioBridgeRunOptions): Promise<Asset> {
  // The tool moves its finished output into its `out_dir`; callers stage
  // that folder inside `tmpDir` so the executor can publish the result.
  await mkdir(options.outDir, { recursive: true });
  return runSingleOutputBridgeOperation({
    tool: options.tool,
    operation: options.operation,
    outputName: options.outputName,
    inputName: 'audio',
    outputType: 'audio',
    params: options.params,
    input: options.input,
    // Private under tmpDir: the executor publishes only outputs from
    // inside tmpDir, so the shared work folder is never the outDir.
    outDir: await privateBridgeOutDir(options.tmpDir),
    tmpDir: options.tmpDir,
    signal: options.signal,
    log: options.log,
    findings: options.findings,
    runner: options.runner,
    memoryMb: options.memoryMb,
    timeoutMs: options.timeoutMs,
    kind: options.kind,
    kindVersion: options.kindVersion,
  });
}

/**
 * Builds the `voice-clean` node kind with an injectable bridge runner.
 *
 * The default runner is the real Python bridge; tests inject a fake
 * that writes a stand-in cleaned file, so no DeepFilterNet weights
 * load in unit tests.
 *
 * @param runner - Bridge runner to execute the `clean` operation.
 * @returns The voice-clean node kind.
 */
export function createVoiceCleanNode(
  runner: VoiceCleanBridgeRunner = runBridgeNode,
): NodeKind<VoiceCleanParams, { cleaned: 'audio' }> {
  return {
    kind: 'voice-clean',
    version: '1',
    params: VoiceCleanParamsSchema,
    inputs: { audio: 'audio' },
    outputs: { cleaned: 'audio' },
    resources: { heavy: true, memoryMb: VOICE_CLEAN_MEMORY_MB },
    deterministic: true,
    async execute(context: NodeContext<VoiceCleanParams>): Promise<{ cleaned: Asset }> {
      const input: Asset | undefined = context.inputs.audio;
      if (input === undefined) {
        throw bridgeOperationFailure(
          'The voice-clean node needs an audio input asset, but none was wired to its audio port.',
        );
      }
      const cleaned = await runAudioBridgeOperation({
        tool: 'voiceclean',
        operation: 'clean',
        outputName: 'cleaned',
        params: { ...context.params },
        input,
        outDir: join(context.tmpDir, 'bridge-out'),
        tmpDir: context.tmpDir,
        signal: context.signal,
        log: context.log,
        findings: context.findings,
        runner,
        memoryMb: VOICE_CLEAN_MEMORY_MB,
        timeoutMs: VOICE_CLEAN_TIMEOUT_MS,
        kind: 'voice-clean',
        kindVersion: '1',
      });
      return { cleaned };
    },
  };
}

/**
 * The built-in `voice-clean` node kind, running the real bridge.
 */
export const voiceCleanNode: NodeKind<VoiceCleanParams, { cleaned: 'audio' }> =
  createVoiceCleanNode();
