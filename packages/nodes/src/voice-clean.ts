import { runBridgeNode, type BridgeResponse, type RunBridgeOptions } from '@cutroom/bridge';
import {
  CutroomError,
  finding,
  type Asset,
  type FindingSink,
  type Logger,
  type NodeContext,
  type NodeKind,
  type PortType,
} from '@cutroom/core';
import { z } from 'zod';

import { forwardBridgeLog, throwToolFailure } from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';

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
 * Runs one bridge operation and resolves with its validated response.
 *
 * This is the seam the node factories accept so unit tests can fake
 * the Python tool while the default node runs the real bridge;
 * {@link runBridgeNode} satisfies it unchanged.
 */
export type AudioBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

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
 * Options for {@link runSingleOutputBridgeOperation}, the shared
 * execution path of every single-output bridge node (the audio nodes
 * in this file and `voice-enhance`, and the `grade` video node): one
 * input port in, one named output file out, findings and log lines
 * forwarded, the produced file hashed and stamped once here instead
 * of re-implemented per node.
 */
export interface SingleOutputBridgeRunOptions {
  /** Bridge tool directory name under `py/tools`, such as `grade`. */
  tool: string;
  /** Operation the tool should perform, such as `grade`. */
  operation: string;
  /** Output name the response must carry, such as `graded`. */
  outputName: string;
  /** Input port name carrying the one input asset, such as `video`. */
  inputName: string;
  /** Port type stamped on the produced asset, such as `video`. */
  outputType: PortType;
  /** Validated node params, sent as the request `params`. */
  params: Record<string, unknown>;
  /** The input asset the operation reads. */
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
/**
 * Builds the bridge process-failure error for one audio operation.
 *
 * Shared by `voice-clean` here and `voice-enhance` in its own file:
 * both fail node wiring the same way, so the `CR-E2001` code, hint
 * and shape live here once. The code is the registered bridge
 * failure `CR-E2001`; the message names the missing wiring or
 * output so the user can fix the plan.
 *
 * @param message - One sentence naming what went wrong.
 * @returns A CutroomError carrying the finding.
 */
export function audioOperationFailure(message: string): CutroomError {
  return new CutroomError(
    finding('CR-E2001', {
      message,
      hint: 'Fix the node wiring or the tool inputs, then run the node again.',
    }),
  );
}

/**
 * Runs one single-output bridge operation and hashes its file.
 *
 * Shared by `voice-clean` and `voice-enhance` (through
 * {@link runAudioBridgeOperation}) and by the `grade` video node:
 * each calls one Python operation on one input asset at one named
 * port, forwards its findings and log lines, and returns one hashed
 * asset of the caller's port type under the named output, so the
 * behaviour lives in one place. A tool failure (`ok: false`)
 * forwards every finding to the sink and then throws the first
 * error finding, so the run stops with the tool's own words.
 *
 * @param options - Tool, operation, ports, params, folders and sinks.
 * @returns The single produced asset, keyed by its SHA-256.
 * @throws {CutroomError} The first error finding on tool failure, or
 *   `CR-E2001` when a successful response names no output file.
 */
export async function runSingleOutputBridgeOperation(
  options: SingleOutputBridgeRunOptions,
): Promise<Asset> {
  const response = await options.runner({
    tool: options.tool,
    operation: options.operation,
    params: options.params,
    inputs: { [options.inputName]: options.input.path },
    outDir: options.outDir,
    tmpDir: options.tmpDir,
    signal: options.signal,
    memoryMb: options.memoryMb,
    timeoutMs: options.timeoutMs,
    onLog: (line) => {
      forwardBridgeLog(line, options.log);
    },
  });
  for (const toolFinding of response.findings) {
    options.findings.add(toolFinding);
  }
  if (!response.ok) {
    // Shared with the other bridge nodes: the thrown error carries
    // the tool's own detail, or its last stderr lines, in message.
    throwToolFailure(response.findings, options.tool, response.stderrTail);
  }
  const outputPath: string | undefined = response.outputs[options.outputName];
  if (outputPath === undefined) {
    throw audioOperationFailure(
      `Python tool "${options.tool}" operation "${options.operation}" returned no "${options.outputName}" output.`,
    );
  }
  // Stream the hash instead of reading the whole file: a cleaned
  // reel take is about 193 MB and a graded 4K asset can be
  // gigabytes (constitution C9, tests must not hold either in
  // memory).
  const { sha256, bytes: byteCount } = await hashFileSha256(outputPath);
  return {
    key: sha256,
    type: options.outputType,
    path: outputPath,
    sha256,
    bytes: byteCount,
    producedBy: {
      node: options.kind,
      kind: options.kind,
      kindVersion: options.kindVersion,
      inputs: [options.input.key],
    },
  };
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
  return runSingleOutputBridgeOperation({
    tool: options.tool,
    operation: options.operation,
    outputName: options.outputName,
    inputName: 'audio',
    outputType: 'audio',
    params: options.params,
    input: options.input,
    outDir: options.outDir,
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
        throw audioOperationFailure(
          'The voice-clean node needs an audio input asset, but none was wired to its audio port.',
        );
      }
      const cleaned = await runAudioBridgeOperation({
        tool: 'voiceclean',
        operation: 'clean',
        outputName: 'cleaned',
        params: { ...context.params },
        input,
        outDir: context.outDir,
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
