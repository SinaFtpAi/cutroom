import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import { runBridgeNode } from '@cutwright/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { z } from 'zod';

import {
  forwardBridgeLog,
  processFailure,
  stampJsonAsset,
  throwToolFailure,
} from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';

/**
 * The `music` node kind (task P6.02): a thin bridge caller that runs the
 * Python `music` tool's `build` operation over the picked music section
 * and stamps its finished `bed.wav` as an `audio` asset plus its
 * `music-hits.json` as a `json` asset.
 *
 * The tool fits the beat grid robustly (never from a tempo guess), picks
 * the section on bar boundaries, loops whole bars with crossfades on the
 * beat, and measures kick onsets under 120 Hz, so the bed and the hits
 * agree by construction. The kind is deterministic: the same section
 * and params render the same bed bytes.
 */

/**
 * Memory cap for one music build, in megabytes. The analysis decodes
 * the picked section to mono float32 at 22050 Hz (about 0.09 MB per
 * second of section) and the dominant whole-section copies are the
 * two float64 band-limited signals and their FFTs in the kick/snare
 * strengths (together under about 1.2 MB per second at peak). The
 * onset STFT is transformed in fixed blocks, so its transient copies
 * do not grow with the section, and the beat-period estimate only
 * collects neighbour diffs inside the longest usable period (a few
 * megabytes even for ten minutes). At the rates above, 2 GiB covers
 * a section of more than 25 minutes with headroom for the
 * interpreter and libraries; an open-ended section longer than that
 * needs an explicit end inside the cap, not a bigger one by default.
 * The ffmpeg loop renders one section at a time.
 */
export const MUSIC_MEMORY_MB = 2048;

/**
 * Version of this node kind; bumped when its output can change, and part of
 * every cache key and of each produced asset's provenance.
 */
const MUSIC_NODE_VERSION = '1' as const;

/**
 * Bridge timeout for one build, in milliseconds. Analysis and rendering
 * are linear in the section length (seconds of work per minute of
 * music); ten minutes covers a long reel section on a loaded machine.
 */
const MUSIC_TIMEOUT_MS = 10 * 60_000;

/**
 * Params of the `music` node kind, validated at the boundary before
 * execution and mirrored by the music tool's pydantic request model
 * (the bridge contract test compares the two JSON Schemas).
 *
 * Times are seconds here because they cross the bridge edge to the
 * Python tool, which reads them against the source audio; the compiler
 * (task P6.09) converts edit frames to seconds when it wires this kind.
 * `crossfadeSeconds` is the seam length in the finished bed, so the
 * tool scales it back into source seconds when it trims the loop tail.
 * `fps` is stamped from the node context rate at execution, so hit
 * frames in `music-hits.json` always match the edit frame rate.
 */
export const MusicParamsSchema = z
  .strictObject({
    sectionStartSeconds: z.number().nonnegative().default(0),
    sectionEndSeconds: z.number().positive().optional(),
    durationSeconds: z.number().positive().optional(),
    beatsPerBar: z.number().int().min(2).max(16).default(4),
    crossfadeSeconds: z.number().positive().default(0.01),
    kickThreshold: z.number().min(0).max(1).default(0.3),
    fps: z.number().positive().default(30),
  })
  // A reversed section is a params error at this boundary (the executor
  // reports it with issue summaries), not a generic tool failure later.
  .refine(
    (params) =>
      params.sectionEndSeconds === undefined ||
      params.sectionEndSeconds > params.sectionStartSeconds,
    {
      error: 'sectionEndSeconds must be greater than sectionStartSeconds.',
      path: ['sectionEndSeconds'],
    },
  );

/**
 * Parsed params of the `music` node kind.
 */
export type MusicParams = z.infer<typeof MusicParamsSchema>;

/**
 * The bridge runner operations call: the real runner by default, or a fake
 * in tests so the node's mapping can be exercised without spawning Python.
 */
export type MusicBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Creates the `music` node kind around one bridge runner.
 *
 * Execution runs the Python `build` operation over the `audio` input,
 * forwards its log lines and non-error findings to the context sinks,
 * throws its first error finding on failure, and stamps the finished
 * bed file (hash, size and provenance) as the `bed` asset and the hits
 * JSON as the `hits` asset.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `music` node kind.
 */
export function createMusicNode(
  runner: MusicBridgeRunner = runBridgeNode,
): NodeKind<MusicParams, { bed: 'audio'; hits: 'json' }> {
  return {
    kind: 'music',
    version: MUSIC_NODE_VERSION,
    params: MusicParamsSchema,
    inputs: { audio: 'audio' },
    outputs: { bed: 'audio', hits: 'json' },
    resources: {
      heavy: true,
      memoryMb: MUSIC_MEMORY_MB,
    },
    deterministic: true,
    /**
     * Runs past 50 lines on purpose: the node-kind interface is this one
     * `execute` method, which must validate the input, stamp the context
     * frame rate, call the bridge, forward findings, and stamp both
     * assets in one dispatch (the same shape as `align.ts`); splitting
     * it would only move the wiring checks into helpers that still need
     * the whole context.
     */
    async execute(ctx: NodeContext<MusicParams>): Promise<Record<'bed' | 'hits', Asset>> {
      const audio = ctx.inputs.audio;
      if (audio === undefined) {
        throw processFailure(
          'The music node has no audio input.',
          'Connect a music audio asset to the audio input of the music node.',
          { reason: 'missing-input', input: 'audio' },
        );
      }
      // Hit frames are stamped by the tool, so the edit frame rate from
      // the context wins over any fps the params carried.
      const params: Record<string, unknown> = {
        sectionStartSeconds: ctx.params.sectionStartSeconds,
        ...(ctx.params.sectionEndSeconds === undefined
          ? {}
          : { sectionEndSeconds: ctx.params.sectionEndSeconds }),
        ...(ctx.params.durationSeconds === undefined
          ? {}
          : { durationSeconds: ctx.params.durationSeconds }),
        beatsPerBar: ctx.params.beatsPerBar,
        crossfadeSeconds: ctx.params.crossfadeSeconds,
        kickThreshold: ctx.params.kickThreshold,
        fps: ctx.rate.num / ctx.rate.den,
      };
      // The tool moves its finished outputs into its `out_dir`, and the
      // executor only publishes outputs inside `tmpDir`, so the staging
      // folder lives under `tmpDir` (never the shared work directory).
      const stagingDir = join(ctx.tmpDir, 'bridge-out');
      await mkdir(stagingDir, { recursive: true });
      const response = await runner({
        tool: 'music',
        operation: 'build',
        params,
        inputs: { audio: audio.path },
        outDir: stagingDir,
        tmpDir: ctx.tmpDir,
        memoryMb: MUSIC_MEMORY_MB,
        timeoutMs: MUSIC_TIMEOUT_MS,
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
        throwToolFailure(response.findings, 'music', response.stderrTail);
      }
      const bedPath = response.outputs.bed;
      if (bedPath === undefined) {
        throw processFailure(
          'The music tool reported success without a bed output.',
          'Fix the music tool so it returns its bed output, or check its log.',
          { reason: 'missing-output', output: 'bed' },
        );
      }
      const hitsPath = response.outputs.hits;
      if (hitsPath === undefined) {
        throw processFailure(
          'The music tool reported success without a hits output.',
          'Fix the music tool so it returns its hits output, or check its log.',
          { reason: 'missing-output', output: 'hits' },
        );
      }
      // Stream the hash instead of reading the whole bed: a looped reel
      // bed is tens of megabytes (constitution C9, tests must not hold
      // it in memory).
      const { sha256, bytes: byteCount } = await hashFileSha256(bedPath);
      return {
        bed: {
          key: sha256,
          type: 'audio',
          path: bedPath,
          sha256,
          bytes: byteCount,
          producedBy: {
            node: 'music',
            kind: 'music',
            kindVersion: MUSIC_NODE_VERSION,
            inputs: [audio.key],
          },
        },
        hits: await stampJsonAsset({
          outputPath: hitsPath,
          assetType: 'json',
          node: 'music',
          kind: 'music',
          kindVersion: MUSIC_NODE_VERSION,
          inputs: [audio.key],
          outputName: 'hits',
          toolName: 'music',
        }),
      };
    },
  };
}

/**
 * The `music` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const musicNode: NodeKind<MusicParams, { bed: 'audio'; hits: 'json' }> = createMusicNode();
