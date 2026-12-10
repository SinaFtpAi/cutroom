import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { BridgeLogLine, BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { runBridgeNode } from '@cutroom/bridge';
import { CutroomError, finding } from '@cutroom/core';
import type { Asset, Finding, NodeContext, NodeKind } from '@cutroom/core';
import { z } from 'zod';

/**
 * The `transcribe` node kind (task P2.07): a thin bridge caller that runs
 * the Python `transcribe` tool's `transcribe` operation and stamps its
 * finished `transcript.json` as a `words` asset.
 *
 * The kind is declared non-deterministic because the `gemini` engine talks
 * to a cloud model whose reply can change between runs (constitution C3
 * exception for cloud transcription), and GPU-optional because the `local`
 * Taraneh engine prefers a GPU but falls back to the CPU (the
 * `allowCpuFallback` param, resolved by the Python tool).
 */

/**
 * Memory cap for one transcribe run, in megabytes. The local Taraneh model
 * (Whisper large-v3 fine-tune, about 3 GB of weights) plus the torch and
 * CTranslate2 runtimes and the decoded audio buffers must fit inside it;
 * the gemini engine needs far less, but one kind declares one cap.
 */
export const TRANSCRIBE_MEMORY_MB = 16_384;

/**
 * Version of this node kind; bumped when its output can change, and part of
 * every cache key and of each produced asset's provenance.
 */
const TRANSCRIBE_NODE_VERSION = '1' as const;

/**
 * Params of the `transcribe` node kind, mirroring the Python request model
 * of the bridge operation (the bridge contract test compares their JSON
 * Schemas): `local` runs the Taraneh model on this machine, `gemini` sends
 * the audio to the OpenRouter cloud model named by `model`.
 */
export const TranscribeParamsSchema = z.strictObject({
  engine: z.enum(['local', 'gemini']).default('local'),
  model: z.string().min(1).optional(),
  device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
  allowCpuFallback: z.boolean().default(true),
});

/**
 * Parsed params of the `transcribe` node kind.
 */
export type TranscribeParams = z.infer<typeof TranscribeParamsSchema>;

/**
 * The bridge runner operations call: the real runner by default, or a fake
 * in tests so the node's mapping can be exercised without spawning Python.
 */
export type TranscribeBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Builds the registered process-failure error for one transcribe run.
 *
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @param cause - Underlying error, when this failure wraps another one.
 * @returns A `CR-E2001` CutroomError carrying the finding.
 */
function processFailure(
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutroomError {
  const built = finding('CR-E2001', { message, hint, data });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Forwards one bridge log line to the node context logger.
 *
 * Bridge levels `debug`, `warn` and `error` map onto the same logger
 * methods, and every other level (including `info` and tool-specific
 * levels) maps to `info`. Tool-specific fields travel as the meta record;
 * a bare line forwards no meta.
 *
 * @param ctx - Node context whose logger sink receives the line.
 * @param line - One log line from the Python tool.
 */
function forwardBridgeLog(ctx: NodeContext<TranscribeParams>, line: BridgeLogLine): void {
  const { level, msg, ...meta } = line;
  const metaRecord: Record<string, unknown> | undefined =
    Object.keys(meta).length === 0 ? undefined : meta;
  switch (level) {
    case 'debug':
      ctx.log.debug(msg, metaRecord);
      break;
    case 'warn':
      ctx.log.warn(msg, metaRecord);
      break;
    case 'error':
      ctx.log.error(msg, metaRecord);
      break;
    default:
      ctx.log.info(msg, metaRecord);
      break;
  }
}

/**
 * Reads a caught unknown value as its message.
 *
 * @param error - Value caught while reading the transcript output.
 * @returns The error message, or a generic line for non-Error values.
 */
function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}

/**
 * Throws the tool's first error finding for a failed bridge response, or a
 * synthesized process failure when the tool reported none.
 *
 * @param findings - Every finding of the failed bridge response.
 * @returns Never; this function always throws.
 * @throws {CutroomError} The first error finding, or `CR-E2001`.
 */
function throwToolFailure(findings: Finding[]): never {
  const errorFinding = findings.find((item) => item.severity === 'error') ?? findings[0];
  if (errorFinding !== undefined) {
    throw new CutroomError(errorFinding);
  }
  throw processFailure(
    'The transcribe tool failed without reporting an error.',
    'Read the tool log for this run and fix the failing tool or its inputs.',
    { reason: 'tool-failed-without-finding' },
  );
}

/**
 * Creates the `transcribe` node kind around one bridge runner.
 *
 * Execution runs the Python `transcribe` operation over the `audio` input,
 * forwards its log lines and non-error findings to the context sinks,
 * throws its first error finding on failure, and stamps the finished
 * transcript file (hash, size and provenance) as the `transcript` asset.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `transcribe` node kind.
 */
export function createTranscribeNode(
  runner: TranscribeBridgeRunner = runBridgeNode,
): NodeKind<TranscribeParams, { transcript: 'words' }> {
  return {
    kind: 'transcribe',
    version: TRANSCRIBE_NODE_VERSION,
    params: TranscribeParamsSchema,
    inputs: { audio: 'audio' },
    outputs: { transcript: 'words' },
    resources: {
      heavy: true,
      gpu: 'optional',
      memoryMb: TRANSCRIBE_MEMORY_MB,
    },
    deterministic: false,
    async execute(ctx: NodeContext<TranscribeParams>): Promise<Record<'transcript', Asset>> {
      const audio = ctx.inputs.audio;
      if (audio === undefined) {
        throw processFailure(
          'The transcribe node has no audio input.',
          'Connect an audio asset to the audio input of the transcribe node.',
          { reason: 'missing-input', input: 'audio' },
        );
      }
      // An unset model stays off the wire so the tool applies its configured
      // default instead of receiving an empty override.
      const params: Record<string, unknown> = {
        engine: ctx.params.engine,
        ...(ctx.params.model === undefined ? {} : { model: ctx.params.model }),
        device: ctx.params.device,
        allowCpuFallback: ctx.params.allowCpuFallback,
      };
      const response = await runner({
        tool: 'transcribe',
        operation: 'transcribe',
        params,
        inputs: { audio: audio.path },
        outDir: ctx.outDir,
        tmpDir: ctx.tmpDir,
        memoryMb: TRANSCRIBE_MEMORY_MB,
        signal: ctx.signal,
        onLog: (line) => {
          forwardBridgeLog(ctx, line);
        },
      });
      for (const item of response.findings) {
        if (item.severity !== 'error') {
          ctx.findings.add(item);
        }
      }
      if (!response.ok) {
        throwToolFailure(response.findings);
      }
      const transcriptPath = response.outputs.transcript;
      if (transcriptPath === undefined) {
        throw processFailure(
          'The transcribe tool reported success without a transcript output.',
          'Fix the transcribe tool so it returns its transcript output, or check its log.',
          { reason: 'missing-output', output: 'transcript' },
        );
      }
      let content: Buffer;
      try {
        content = await readFile(transcriptPath);
      } catch (error) {
        throw processFailure(
          'The transcript output of the transcribe tool could not be read.',
          'Check that the transcribe tool finished writing its transcript output.',
          { reason: 'unreadable-transcript', path: transcriptPath, detail: errorDetail(error) },
          error,
        );
      }
      const sha256 = createHash('sha256').update(content).digest('hex');
      return {
        transcript: {
          key: sha256,
          type: 'words',
          path: transcriptPath,
          sha256,
          bytes: content.byteLength,
          producedBy: {
            node: 'transcribe',
            kind: 'transcribe',
            kindVersion: TRANSCRIBE_NODE_VERSION,
            inputs: [audio.key],
          },
        },
      };
    },
  };
}

/**
 * The `transcribe` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const transcribeNode: NodeKind<TranscribeParams, { transcript: 'words' }> =
  createTranscribeNode();
