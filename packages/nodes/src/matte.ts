import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { frameToSeconds, toFrame } from '@cutroom/core';
import { probeMedia } from '@cutroom/media';
import { z } from 'zod';

import type { BridgeRunner } from './internal/bridge-helpers.js';
import { processFailure } from './internal/bridge-helpers.js';
import { runSingleOutputBridgeOperation } from './internal/single-output.js';

/**
 * The `matte` node kind (task P8.06): a thin bridge caller that runs
 * the Python `mattehq` tool's `matte` operation over one planned
 * frame range of one source video and stamps the alpha clip.
 *
 * One execution mattes one range, never the whole file: the compiler
 * plans ranges with `planMatteRanges` (packages/core compile/ranges)
 * and emits one matte execution per range, so the graph cache key,
 * which hashes these params with the input, reuses every range that
 * already has an output when a new cue adds a range. The bridge tool
 * seeks with `startSeconds` and stops after `durationSeconds`, so
 * frames outside the range are never decoded by the matte. Before
 * the tool runs, the node probes the source and refuses a rate
 * other than the params rate (the seconds conversion would seek
 * the wrong frames); after it returns, the node probes the alpha
 * and refuses a frame count other than the planned range length,
 * so a mislabelled or truncated per-range asset is never stamped
 * as the range's matte.
 *
 * The preset engine key is deliberately not a param here: which
 * Python tool runs is the compiler's registry choice (P8.01), and
 * today only `mattehq` implements the operation. When P8.07 lands
 * its CPU engines they join through that registry, not through a
 * bypass param on this node.
 */

/**
 * Memory cap for one matte range run, in megabytes. Mirrors the
 * compiler's planned `matte` entry in `packages/core/src/compile.ts`
 * (4096 MB, heavy, GPU optional) so a plan made before this kind
 * registered budgets the executor the same way.
 */
export const MATTE_MEMORY_MB = 4096;

/**
 * Bridge timeout for one matte range, in milliseconds. A long range
 * on the CPU takes minutes per the tool's own estimate (2.5 s per
 * frame); ninety minutes bounds a hang without timing out a healthy
 * feature-length range.
 */
const MATTE_TIMEOUT_MS = 90 * 60_000;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const MATTE_NODE_VERSION = '1' as const;

/**
 * One whole frame count at the params boundary: at or after 0.
 */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/**
 * Params of the `matte` node kind, validated at the boundary. The
 * range fields are frames (constitution C3); the node converts them
 * to the bridge tool's seconds at its rational `rate` exactly once,
 * in {@link matteBridgeParams}. `device` and `allowCpuFallback` are
 * the mattehq tool's own params, spelled the same as its request
 * model so the bridge contract holds when this kind registers.
 */
export const MatteParamsSchema = z
  .strictObject({
    device: z
      .enum(['auto', 'cuda', 'cpu'])
      .default('auto')
      .describe('Compute device for the matte engine: auto, cuda or cpu.'),
    allowCpuFallback: z
      .boolean()
      .default(true)
      .describe('Run on the CPU when cuda was requested but no GPU is available.'),
    rate: z
      .strictObject({
        num: z.number().int().positive().describe('Rate numerator, such as 30000 for NTSC.'),
        den: z.number().int().positive().describe('Rate denominator, such as 1001 for NTSC.'),
      })
      .describe('Rational source rate the range frames were planned at.'),
    sourceId: z.string().trim().min(1).describe('Source id the range plays from, such as take-a.'),
    startFrame: FrameCountSchema.describe('First frame to matte, inclusive.'),
    endFrame: FrameCountSchema.describe('First frame after the range, exclusive.'),
  })
  .refine((params) => params.endFrame > params.startFrame, {
    error: 'endFrame must be after startFrame: a matte range covers at least one frame.',
  });

/**
 * Parsed params of the `matte` node kind.
 */
export type MatteParams = z.infer<typeof MatteParamsSchema>;

/**
 * The bridge runner matte operations call: the real runner by
 * default, or a fake in tests so the node's mapping can be exercised
 * without spawning Python or loading the ML stack.
 */
export type MatteBridgeRunner = BridgeRunner;

/**
 * Builds the bridge params for one matte execution from the node
 * params: the tool takes seconds, so the planned frame range
 * converts at the params rate, frame-exact through
 * {@link frameToSeconds} (NTSC rates stay exact fractions of a
 * second instead of a rounded fps).
 *
 * @param params - Validated matte node params.
 * @returns Plain bridge params for the `mattehq` `matte` operation.
 */
export function matteBridgeParams(params: MatteParams): Record<string, unknown> {
  return {
    device: params.device,
    allowCpuFallback: params.allowCpuFallback,
    startSeconds: frameToSeconds(toFrame(params.startFrame), params.rate),
    durationSeconds: frameToSeconds(toFrame(params.endFrame - params.startFrame), params.rate),
  };
}

/**
 * Tells whether two rational rates name the same speed.
 *
 * @param first - First rate.
 * @param second - Second rate.
 * @returns True when the rates are equal as speeds.
 */
function ratesMatch(first: Rate, second: Rate): boolean {
  // Cross-multiplication compares speeds without reducing either
  // spelling, so 30000/1001 and 60000/2002 match (the composite
  // node's rate check does the same).
  return first.num * second.den === second.num * first.den;
}

/**
 * Creates the `matte` node kind around one bridge runner.
 *
 * Execution probes the `video` input and refuses a source rate
 * other than the params rate, because the bridge tool seeks in
 * seconds converted at that rate: a source at another rate would
 * matte the wrong frames and still stamp an alpha clip. It then
 * runs the Python `mattehq` tool over the input restricted to the
 * param range, forwards its log lines and findings, throws its
 * first error on failure, probes the returned alpha and refuses a
 * frame count other than the planned range length, and stamps the
 * finished alpha file as the `matte` asset. The alpha clip starts
 * at `startFrame`: consumers read frame `f` of the source as frame
 * `f - startFrame` of the clip, and the compositor only reads it for
 * frames inside the range.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `matte` node kind.
 * @throws {CutroomError} `CR-E2001` when the source rate or the
 *   returned alpha frame count does not match the planned range.
 */
export function createMatteNode(
  runner: MatteBridgeRunner = runBridgeNode,
): NodeKind<MatteParams, { matte: 'matte' }> {
  return {
    kind: 'matte',
    version: MATTE_NODE_VERSION,
    params: MatteParamsSchema,
    inputs: { video: 'video' },
    outputs: { matte: 'matte' },
    // Mirrors the planned entry in compile.ts: heavy (one ML decode
    // at a time on the shared machine, constitution C9), GPU
    // optional (the tool takes and releases the GPU lock itself on
    // cuda runs, and the executor may hand it a GPU slot). The tool
    // decodes the source itself, so the node also holds the one 4K
    // decoder slot (C9) while it runs.
    resources: { heavy: true, gpu: 'optional', memoryMb: MATTE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<MatteParams>): Promise<{ matte: Asset }> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The matte node has no video input.',
          'Connect a video asset to the video input of the matte node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      // Probe before the bridge runs: the tool seeks in seconds
      // converted at the params rate, so a source at another rate
      // would matte the wrong frames and still stamp an alpha clip
      // that looks like this range's matte.
      const sourceProbe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of sourceProbe.findings) {
        ctx.findings.add(item);
      }
      if (sourceProbe.frameRate === null || !ratesMatch(sourceProbe.frameRate, ctx.params.rate)) {
        throw processFailure(
          `The source video frame rate does not match the planned matte range rate of ${String(ctx.params.rate.num)}/${String(ctx.params.rate.den)}.`,
          'Render the source video at the timeline rate the matte ranges were planned at.',
          { reason: 'source-rate-mismatch', path: video.path },
        );
      }
      // The bridge output folder is a staging folder inside tmpDir,
      // never ctx.outDir: the executor publishes only files returned
      // from inside tmpDir (the same reason grade stages its output).
      const stagingOutDir = join(ctx.tmpDir, 'out');
      await mkdir(stagingOutDir, { recursive: true });
      const matte = await runSingleOutputBridgeOperation({
        tool: 'mattehq',
        operation: 'matte',
        outputName: 'alpha',
        inputName: 'video',
        outputType: 'matte',
        params: matteBridgeParams(ctx.params),
        input: video,
        outDir: stagingOutDir,
        tmpDir: ctx.tmpDir,
        signal: ctx.signal,
        log: ctx.log,
        findings: ctx.findings,
        runner,
        memoryMb: MATTE_MEMORY_MB,
        timeoutMs: MATTE_TIMEOUT_MS,
        kind: 'matte',
        kindVersion: MATTE_NODE_VERSION,
      });
      // Probe the returned alpha before stamping it: a short or
      // mislabelled per-range clip would matte only part of the
      // planned range and pass as this range's matte, because the
      // compositing stitch reads the range from these params, not
      // from the clip itself.
      const alphaProbe = await probeMedia(matte.path, { signal: ctx.signal });
      for (const item of alphaProbe.findings) {
        ctx.findings.add(item);
      }
      const expectedFrames = ctx.params.endFrame - ctx.params.startFrame;
      const actualFrames = Number(alphaProbe.durationFrames);
      if (actualFrames !== expectedFrames) {
        throw processFailure(
          `The matte alpha clip covers ${String(actualFrames)} frames but the planned range ${String(ctx.params.startFrame)}-${String(ctx.params.endFrame)} needs ${String(expectedFrames)} frames.`,
          'Check that the matte tool wrote one alpha frame for every frame of the planned range, then run the node again.',
          {
            reason: 'alpha-frame-count-mismatch',
            expectedFrames,
            actualFrames,
            path: matte.path,
          },
        );
      }
      return { matte };
    },
  };
}

/**
 * The `matte` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const matteNode: NodeKind<MatteParams, { matte: 'matte' }> = createMatteNode();
