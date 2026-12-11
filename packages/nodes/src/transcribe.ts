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
 * the gemini engine needs far less, but one kind declares one cap. The
 * bridge applies it as a resident-memory systemd scope when one is
 * available (section 9): torch reserves tens of gigabytes of address
 * space, so an address-space cap at this size fails the import before
 * transcription starts (measured on the GPU PC, 2026-12-10).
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
      // The tool moves its finished output into its `out_dir`, and the
      // executor only publishes outputs inside `tmpDir`, so the staging
      // folder lives under `tmpDir` (never the shared work directory).
      const stagingDir = join(ctx.tmpDir, 'bridge-out');
      await mkdir(stagingDir, { recursive: true });
      const response = await runner({
        tool: 'transcribe',
        operation: 'transcribe',
        params,
        inputs: { audio: audio.path },
        outDir: stagingDir,
        tmpDir: ctx.tmpDir,
        memoryMb: TRANSCRIBE_MEMORY_MB,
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
        throwToolFailure(response.findings, 'transcribe', response.stderrTail);
      }
      const transcriptPath = response.outputs.transcript;
      if (transcriptPath === undefined) {
        throw processFailure(
          'The transcribe tool reported success without a transcript output.',
          'Fix the transcribe tool so it returns its transcript output, or check its log.',
          { reason: 'missing-output', output: 'transcript' },
        );
      }
      return {
        transcript: await stampJsonAsset({
          outputPath: transcriptPath,
          assetType: 'words',
          node: 'transcribe',
          kind: 'transcribe',
          kindVersion: TRANSCRIBE_NODE_VERSION,
          inputs: [audio.key],
          outputName: 'transcript',
          toolName: 'transcribe',
        }),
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
