import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { BridgeLogLine, BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { runBridgeNode } from '@cutroom/bridge';
import { CutroomError, finding } from '@cutroom/core';
import type { Asset, Finding, NodeContext, NodeKind } from '@cutroom/core';
import { z } from 'zod';

/**
 * The `align` node kind (task P2.08): a thin bridge caller that runs the
 * Python `align` tool's `align` operation over an `audio` and a
 * `transcript` input and stamps its finished `words.json` as a `words`
 * asset.
 *
 * Forced alignment against a local wav2vec2 model is deterministic (the
 * same audio, transcript and model give the same word times), so the kind
 * promises byte-identical outputs across runs. It is GPU-optional: the
 * model prefers a GPU but falls back to the CPU (the `allowCpuFallback`
 * param, resolved by the Python tool).
 */

/**
 * Memory cap for one align run, in megabytes. The wav2vec2-large model
 * (about 1.2 GB of weights), the torch runtime and the decoded waveform
 * must fit inside it, and it must also clear torch's CUDA library
 * mappings under the bridge runner's `prlimit --as` cap (the voice-clean
 * node measured 16 GiB as the working cap for the same torch build).
 */
export const ALIGN_MEMORY_MB = 16_384;

/**
 * Version of this node kind; bumped when its output can change, and part of
 * every cache key and of each produced asset's provenance.
 */
const ALIGN_NODE_VERSION = '1' as const;

/**
 * Params of the `align` node kind, mirroring the Python request model of
 * the bridge operation (the bridge contract test compares their JSON
 * Schemas): `auto` uses CUDA when a GPU answers, `cuda` requires one and
 * `cpu` forces the CPU.
 */
export const AlignParamsSchema = z.strictObject({
  device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
  allowCpuFallback: z.boolean().default(true),
});

/**
 * Parsed params of the `align` node kind.
 */
export type AlignParams = z.infer<typeof AlignParamsSchema>;

/**
 * The bridge runner operations call: the real runner by default, or a fake
 * in tests so the node's mapping can be exercised without spawning Python.
 */
export type AlignBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Builds the registered process-failure error for one align run.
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
function forwardBridgeLog(ctx: NodeContext<AlignParams>, line: BridgeLogLine): void {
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
 * @param error - Value caught while reading the words output.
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
    'The align tool failed without reporting an error.',
    'Read the tool log for this run and fix the failing tool or its inputs.',
    { reason: 'tool-failed-without-finding' },
  );
}

/**
 * Creates the `align` node kind around one bridge runner.
 *
 * Execution runs the Python `align` operation over the `audio` and
 * `transcript` inputs, forwards its log lines and non-error findings
 * (including `CR-W5101` envelope warnings) to the context sinks, throws
 * its first error finding on failure, and stamps the finished
 * `words.json` file (hash, size and provenance) as the `words` asset.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `align` node kind.
 */
export function createAlignNode(
  runner: AlignBridgeRunner = runBridgeNode,
): NodeKind<AlignParams, { words: 'words' }> {
  return {
    kind: 'align',
    version: ALIGN_NODE_VERSION,
    params: AlignParamsSchema,
    inputs: { audio: 'audio', transcript: 'words' },
    outputs: { words: 'words' },
    resources: {
      heavy: true,
      gpu: 'optional',
      memoryMb: ALIGN_MEMORY_MB,
    },
    deterministic: true,
    /**
     * Runs past 50 lines on purpose: the node-kind interface is this one
     * `execute` method, which must validate both inputs, call the bridge,
     * forward findings, and stamp the asset in one dispatch (the same
     * shape as `transcribe.ts`); splitting it would only move the wiring
     * checks into helpers that still need the whole context.
     */
    async execute(ctx: NodeContext<AlignParams>): Promise<Record<'words', Asset>> {
      const audio = ctx.inputs.audio;
      if (audio === undefined) {
        throw processFailure(
          'The align node has no audio input.',
          'Connect an audio asset to the audio input of the align node.',
          { reason: 'missing-input', input: 'audio' },
        );
      }
      const transcript = ctx.inputs.transcript;
      if (transcript === undefined) {
        throw processFailure(
          'The align node has no transcript input.',
          'Connect a words asset to the transcript input of the align node.',
          { reason: 'missing-input', input: 'transcript' },
        );
      }
      const response = await runner({
        tool: 'align',
        operation: 'align',
        params: {
          device: ctx.params.device,
          allowCpuFallback: ctx.params.allowCpuFallback,
        },
        inputs: { audio: audio.path, transcript: transcript.path },
        outDir: ctx.outDir,
        tmpDir: ctx.tmpDir,
        memoryMb: ALIGN_MEMORY_MB,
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
      const wordsPath = response.outputs.words;
      if (wordsPath === undefined) {
        throw processFailure(
          'The align tool reported success without a words output.',
          'Fix the align tool so it returns its words output, or check its log.',
          { reason: 'missing-output', output: 'words' },
        );
      }
      let content: Buffer;
      try {
        content = await readFile(wordsPath);
      } catch (error) {
        throw processFailure(
          'The words output of the align tool could not be read.',
          'Check that the align tool finished writing its words output.',
          { reason: 'unreadable-words', path: wordsPath, detail: errorDetail(error) },
          error,
        );
      }
      const sha256 = createHash('sha256').update(content).digest('hex');
      return {
        words: {
          key: sha256,
          type: 'words',
          path: wordsPath,
          sha256,
          bytes: content.byteLength,
          producedBy: {
            node: 'align',
            kind: 'align',
            kindVersion: ALIGN_NODE_VERSION,
            inputs: [audio.key, transcript.key],
          },
        },
      };
    },
  };
}

/**
 * The `align` node kind with the real bridge runner: the shared instance
 * planners and executors register.
 */
export const alignNode: NodeKind<AlignParams, { words: 'words' }> = createAlignNode();
