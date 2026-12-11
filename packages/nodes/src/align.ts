import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { z } from 'zod';

import {
  forwardBridgeLog,
  processFailure,
  stampJsonAsset,
  throwToolFailure,
} from './internal/bridge-helpers.js';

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
 * must fit inside it. The size also clears torch's CUDA library
 * mappings under the bridge runner's `prlimit --as` fallback (the
 * voice-clean node measured 16 GiB for the same torch build); the
 * bridge prefers a resident-memory systemd scope (section 9), where
 * it is headroom.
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
      // The tool moves its finished output into its `out_dir`, and the
      // executor only publishes outputs inside `tmpDir`, so the staging
      // folder lives under `tmpDir` (never the shared work directory).
      const stagingDir = join(ctx.tmpDir, 'bridge-out');
      await mkdir(stagingDir, { recursive: true });
      const response = await runner({
        tool: 'align',
        operation: 'align',
        params: {
          device: ctx.params.device,
          allowCpuFallback: ctx.params.allowCpuFallback,
        },
        inputs: { audio: audio.path, transcript: transcript.path },
        outDir: stagingDir,
        tmpDir: ctx.tmpDir,
        memoryMb: ALIGN_MEMORY_MB,
        signal: ctx.signal,
        onLog: (line) => {
          forwardBridgeLog(line, ctx.log);
        },
      });
      for (const item of response.findings) {
        if (item.severity !== 'error') {
          ctx.findings.add(item);
        }
      }
      if (!response.ok) {
        throwToolFailure(response.findings, 'align', response.stderrTail);
      }
      const wordsPath = response.outputs.words;
      if (wordsPath === undefined) {
        throw processFailure(
          'The align tool reported success without a words output.',
          'Fix the align tool so it returns its words output, or check its log.',
          { reason: 'missing-output', output: 'words' },
        );
      }
      return {
        words: await stampJsonAsset({
          outputPath: wordsPath,
          assetType: 'words',
          node: 'align',
          kind: 'align',
          kindVersion: ALIGN_NODE_VERSION,
          inputs: [audio.key, transcript.key],
          outputName: 'words',
          toolName: 'align',
        }),
      };
    },
  };
}

/**
 * The `align` node kind with the real bridge runner: the shared instance
 * planners and executors register.
 */
export const alignNode: NodeKind<AlignParams, { words: 'words' }> = createAlignNode();
