import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

import {
  runBridgeNode,
  type BridgeLogLine,
  type BridgeResponse,
  type RunBridgeOptions,
} from '@cutroom/bridge';
import {
  CutroomError,
  type Asset,
  type Finding,
  type FindingSink,
  type Logger,
  type NodeContext,
  type NodeKind,
} from '@cutroom/core';
import { z } from 'zod';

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
 * generous headroom (voiceclean README, chunking notes). It must
 * also clear torch's CUDA library mappings under the bridge
 * runner's `prlimit --as` cap: the CUDA build fails to import at
 * 4 GiB (``libtorch_cuda.so: failed to map segment``) and cuDNN
 * fails to load its sublibrary during the first convolution at
 * 8 GiB, while 16 GiB runs the real reel-15 clean, so the cap
 * is 16 GiB (address space, not resident memory).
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
 * Forwards one bridge stderr log line to the node logger.
 *
 * @param line - Parsed log line from the tool, with `level` and `msg`.
 * @param log - Logger receiving the forwarded line.
 */
function forwardBridgeLog(line: BridgeLogLine, log: Logger): void {
  const meta: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(line)) {
    if (field !== 'level' && field !== 'msg') {
      meta[field] = value;
    }
  }
  if (line.level === 'debug') {
    log.debug(line.msg, meta);
  } else if (line.level === 'warn' || line.level === 'warning') {
    log.warn(line.msg, meta);
  } else if (line.level === 'error') {
    log.error(line.msg, meta);
  } else {
    log.info(line.msg, meta);
  }
}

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
  return new CutroomError({
    code: 'CR-E2001',
    severity: 'error',
    message,
    hint: 'Fix the node wiring or the tool inputs, then run the node again.',
  });
}

/**
 * Runs one single-output audio bridge operation and hashes its file.
 *
 * Shared by `voice-clean` here and `voice-enhance` in its own file:
 * both call one Python operation on one audio asset, forward its
 * findings and log lines, and return one hashed audio asset, so
 * the behaviour lives in one place. A tool failure (`ok: false`)
 * forwards every finding to the sink and then throws the first
 * error finding, so the run stops with the tool's own words.
 *
 * @param options - Tool, operation, params, folders and sinks.
 * @returns The single produced audio asset, keyed by its SHA-256.
 * @throws {CutroomError} The first error finding on tool failure, or
 *   `CR-E2001` when a successful response names no output file.
 */
export async function runAudioBridgeOperation(options: AudioBridgeRunOptions): Promise<Asset> {
  const response = await options.runner({
    tool: options.tool,
    operation: options.operation,
    params: options.params,
    inputs: { audio: options.input.path },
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
    const failure: Finding | undefined = response.findings.find(
      (toolFinding) => toolFinding.severity === 'error',
    );
    throw failure === undefined
      ? audioOperationFailure(
          `Python tool "${options.tool}" operation "${options.operation}" reported failure without an error finding.`,
        )
      : new CutroomError(failure);
  }
  const outputPath: string | undefined = response.outputs[options.outputName];
  if (outputPath === undefined) {
    throw audioOperationFailure(
      `Python tool "${options.tool}" operation "${options.operation}" returned no "${options.outputName}" output.`,
    );
  }
  // Stream the hash instead of reading the whole file: a cleaned
  // reel take is about 193 MB (constitution C9, tests must not hold
  // it in memory). Reading is the only async step here, and the
  // size comes from stat so no byte is buffered twice.
  const hash = createHash('sha256');
  const stream = createReadStream(outputPath, { highWaterMark: 1024 * 1024 });
  await new Promise<void>((resolveStream, rejectStream) => {
    stream.on('data', (chunk: string | Buffer) => {
      hash.update(chunk);
    });
    stream.on('end', () => {
      resolveStream();
    });
    stream.on('error', (streamError: Error) => {
      rejectStream(streamError);
    });
  });
  const sha256 = hash.digest('hex');
  const { size: byteCount } = await stat(outputPath);
  return {
    key: sha256,
    type: 'audio',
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
