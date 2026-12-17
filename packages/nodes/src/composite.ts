import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Asset, FindingSink, NodeContext, NodeKind } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import {
  alphaModeAtFrame,
  buildCompositeArgs,
  compositeRatesMatch,
  compositeSegments,
  isStillImagePath,
} from '@cutwright/render';
import { z } from 'zod';

import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `composite` node kind (tasks P8.06 and P6.01): the compositor
 * that stacks the base picture, the wall (hidden by the person matte
 * and the occluder), the back layer (hidden by the person matte), the
 * full-frame layer (which drops the person), and the front layer over
 * everything. Layer order, float alpha arithmetic, the 3-channel
 * opaque rule and the x264 CRF 12 master live in
 * `@cutwright/render`'s `buildCompositeArgs`.
 *
 * The matte is read only inside the ranges `planMatteRanges` planned
 * (P8.06); outside them the person is opaque over the base, which is
 * what a missing matte would show anyway. `fullRanges` drops the
 * person on the frames a full-frame sheet covers. With no visible
 * layer (or no matte range) the node copies the base through instead
 * of running an ffmpeg pass that would rewrite identical frames; a
 * behind layer with ranges but no matte is refused rather than
 * silently pasted as a person-only success. Before encoding, the node
 * probes every input and refuses rate, size, frame-count and range
 * mismatches whose silent outcome would be a wrong or truncated
 * picture; after encoding it refuses an output whose frame count is
 * not the base frame count (C4).
 *
 * Backwards export note: the P8.06 helpers moved to the render
 * package with the compositor; they stay re-exported here because
 * existing callers and tests name this module.
 */

/**
 * Memory cap for one composite run, in megabytes. Mirrors the
 * compiler's planned `composite` entry in
 * `packages/core/src/compile.ts` (2048 MB, heavy).
 */
export const COMPOSITE_MEMORY_MB = 2048;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 * Version 2 is the full P6.01 layer stack, so no P8.06 cache entry is
 * reused.
 */
const COMPOSITE_NODE_VERSION = '2' as const;

/** Output file name inside the node tmpDir. */
const COMPOSITE_OUTPUT_NAME = 'composite.mp4';

/**
 * One whole frame count at the params boundary: at or after 0.
 */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/**
 * One matte or full-frame range at the params boundary; an empty or
 * inverted range is refused because it would silently cover nothing.
 */
const CompositeMatteRangeSchema = z
  .strictObject({
    startFrame: FrameCountSchema.describe('First frame that reads matte alpha.'),
    endFrame: FrameCountSchema.describe('First frame after the range, exclusive.'),
  })
  .refine((range) => range.endFrame > range.startFrame, {
    error: 'A matte range must cover at least one frame (endFrame after startFrame).',
  });

/**
 * Params of the `composite` node kind: the rational rate the range
 * frames were planned at and the ranges themselves. The ranges ride in
 * params (not in the matte asset) because the matte asset only carries
 * alpha frames; the gate frames are a compile-time decision and belong
 * in the cache key. `fullRanges` marks frames where a full-frame layer
 * drops the person, so behind graphics may show through.
 */
export const CompositeParamsSchema = z.strictObject({
  rate: z
    .strictObject({
      num: z.number().int().positive().describe('Rate numerator, such as 30000 for NTSC.'),
      den: z.number().int().positive().describe('Rate denominator, such as 1001 for NTSC.'),
    })
    .describe('Rational timeline rate the matte range frames were planned at.'),
  matteRanges: z
    .array(CompositeMatteRangeSchema)
    .default([])
    .describe('Frames that read matte alpha; every other frame keeps the person opaque.'),
  fullRanges: z
    .array(CompositeMatteRangeSchema)
    .default([])
    .describe('Frames where a full-frame layer drops the person entirely.'),
});

/**
 * Parsed params of the `composite` node kind.
 */
export type CompositeParams = z.infer<typeof CompositeParamsSchema>;

// P8.06 helper names stay importable from this module; their one home
// is now the render package's compositor.
export { alphaModeAtFrame, buildCompositeArgs, compositeSegments };
export type {
  BuildCompositeArgsOptions,
  CompositeAlphaMode,
  CompositeSegment,
} from '@cutwright/render';

/**
 * One probed composite input and the label its finding messages use.
 */
interface ProbedCompositeInput {
  /** Input asset. */
  asset: Asset;
  /** Label used in messages, such as `back layer`. */
  label: string;
  /** True when the input is a behind layer (back or wall). */
  behind: boolean;
  /** True when the input is a single still image looped by the builder. */
  still: boolean;
}

/**
 * Options for {@link assertCompositeInputsAligned}.
 */
interface AssertCompositeInputsAlignedOptions {
  /** Base video asset (whole frame with the person). */
  person: Asset;
  /** Person matte asset, when one is wired. */
  matte: Asset | undefined;
  /** Optional behind, full and front layers. */
  layers: readonly ProbedCompositeInput[];
  /** Optional occluder matte for the wall layer. */
  occluder: Asset | undefined;
  /** Validated node params (planned rate, matte and full ranges). */
  params: CompositeParams;
  /** Cancellation signal forwarded to ffprobe. */
  signal: AbortSignal;
  /** Sink for probe findings. */
  findings: FindingSink;
}

/**
 * The base stream's measured shape after every input passed its
 * alignment checks.
 */
interface CompositeStreamShape {
  /** Base frame count; the master output must match it exactly. */
  frames: number;
  /** Base coded width in pixels. */
  width: number | null;
  /** Base coded height in pixels. */
  height: number | null;
}

/**
 * Probes the base, matte, occluder and layer inputs and refuses every
 * mismatch the composite graph cannot survive: a missing or empty
 * video, a matte or layer at a rate other than the planned rate (the
 * gate counts frames by index), a layer or matte at another size (the
 * overlay would crop), a plan range past the base, and a layer shorter
 * than the base (framesync would repeat its last frame). A still image
 * layer is exempt from frame-count and rate checks: the builder loops
 * it across the timeline. Probe failures propagate as their own
 * `CR-E3001`/`CR-E3002` findings.
 *
 * @param options - Input assets, params, signal and finding sink.
 * @returns The base stream shape the output is checked against.
 * @throws {CutwrightError} `CR-E2001` naming the mismatched input.
 */
async function assertCompositeInputsAligned(
  options: AssertCompositeInputsAlignedOptions,
): Promise<CompositeStreamShape> {
  const base = await probeMedia(options.person.path, { signal: options.signal });
  for (const item of base.findings) {
    options.findings.add(item);
  }
  const baseFrames = Number(base.durationFrames);
  if (baseFrames < 1) {
    throw processFailure(
      'The base video has no frames to composite.',
      'Connect a video asset with at least one frame to the video input of the composite node.',
      { reason: 'no-base-frames', path: options.person.path },
    );
  }
  const plannedRate = options.params.rate;
  if (base.frameRate === null || !compositeRatesMatch(base.frameRate, plannedRate)) {
    throw processFailure(
      `The base video frame rate does not match the planned matte range rate of ${String(plannedRate.num)}/${String(plannedRate.den)}.`,
      'Render the base stream at the timeline rate the matte ranges were planned at.',
      { reason: 'base-rate-mismatch', path: options.person.path },
    );
  }
  if (options.matte !== undefined) {
    const matte = await probeMedia(options.matte.path, { signal: options.signal });
    for (const item of matte.findings) {
      options.findings.add(item);
    }
    const matteFrames = Number(matte.durationFrames);
    if (matte.frameRate === null || !compositeRatesMatch(matte.frameRate, plannedRate)) {
      throw processFailure(
        `The matte video frame rate does not match the planned matte range rate of ${String(plannedRate.num)}/${String(plannedRate.den)}.`,
        'Stitch the matte ranges into one full-length alpha video at the timeline rate, aligned with the base video.',
        { reason: 'matte-rate-mismatch', path: options.matte.path },
      );
    }
    if (matteFrames !== baseFrames) {
      throw processFailure(
        `The matte video covers ${String(matteFrames)} frames but the base video has ${String(baseFrames)} frames.`,
        'Stitch the per-range mattes into one full-length alpha video aligned with the base video.',
        { reason: 'matte-length-mismatch', expectedFrames: baseFrames, actualFrames: matteFrames },
      );
    }
    if (matte.width !== base.width || matte.height !== base.height) {
      throw processFailure(
        'The matte video size does not match the base video size.',
        'Matte the base stream at its own size so the alpha aligns pixel for pixel.',
        { reason: 'matte-size-mismatch', path: options.matte.path },
      );
    }
  }
  if (options.occluder !== undefined) {
    const occluder = await probeMedia(options.occluder.path, { signal: options.signal });
    for (const item of occluder.findings) {
      options.findings.add(item);
    }
    const still = isStillImagePath(options.occluder.path);
    if (
      !still &&
      (occluder.frameRate === null || !compositeRatesMatch(occluder.frameRate, plannedRate))
    ) {
      throw processFailure(
        'The occluder matte frame rate does not match the planned matte range rate.',
        'Export the occluder matte at the timeline rate, or pass a single still image.',
        { reason: 'occluder-rate-mismatch', path: options.occluder.path },
      );
    }
    if (occluder.width !== base.width || occluder.height !== base.height) {
      throw processFailure(
        'The occluder matte size does not match the base video size.',
        'Warp the occluder matte to the base size so the wall mask aligns pixel for pixel.',
        { reason: 'occluder-size-mismatch', path: options.occluder.path },
      );
    }
    if (!still && Number(occluder.durationFrames) < baseFrames) {
      throw processFailure(
        `The occluder matte covers ${String(Number(occluder.durationFrames))} frames but the base video has ${String(baseFrames)} frames.`,
        'Render the occluder matte for the whole timeline, or pass one still image.',
        { reason: 'occluder-length-mismatch', path: options.occluder.path },
      );
    }
  }
  for (const layer of options.layers) {
    const probe = await probeMedia(layer.asset.path, { signal: options.signal });
    for (const item of probe.findings) {
      options.findings.add(item);
    }
    if (probe.width !== base.width || probe.height !== base.height) {
      throw processFailure(
        `The ${layer.label} size does not match the base video size.`,
        `Render the ${layer.label} at the timeline size so it covers the whole frame.`,
        { reason: `${layer.label}-size-mismatch`, path: layer.asset.path },
      );
    }
    if (layer.still) {
      continue;
    }
    if (probe.frameRate === null || !compositeRatesMatch(probe.frameRate, plannedRate)) {
      throw processFailure(
        `The ${layer.label} frame rate does not match the planned matte range rate of ${String(plannedRate.num)}/${String(plannedRate.den)}.`,
        `Render the ${layer.label} at the timeline rate the ranges were planned at.`,
        { reason: `${layer.label}-rate-mismatch`, path: layer.asset.path },
      );
    }
    const layerFrames = Number(probe.durationFrames);
    if (layerFrames < baseFrames) {
      throw processFailure(
        `The ${layer.label} covers ${String(layerFrames)} frames but the base video has ${String(baseFrames)} frames.`,
        `Render the ${layer.label} for the whole timeline so no frame repeats its last picture.`,
        {
          reason: `${layer.label}-length-mismatch`,
          expectedFrames: baseFrames,
          actualFrames: layerFrames,
        },
      );
    }
  }
  for (const range of [...options.params.matteRanges, ...options.params.fullRanges]) {
    if (range.endFrame > baseFrames) {
      throw processFailure(
        `Matte range ${String(range.startFrame)}-${String(range.endFrame)} runs past the person stream (${String(baseFrames)} frames).`,
        'Shorten the range to end inside the base video, or plan the ranges against the measured timeline length.',
        {
          reason: 'range-past-base-end',
          startFrame: range.startFrame,
          endFrame: range.endFrame,
          baseFrames,
        },
      );
    }
  }
  return { frames: baseFrames, width: base.width, height: base.height };
}

/**
 * Stamps the finished composite file as a video asset.
 *
 * @param outputPath - Finished composite inside tmpDir.
 * @param inputKeys - Provenance input asset keys.
 * @returns The stamped asset.
 */
async function stampComposite(outputPath: string, inputKeys: readonly string[]): Promise<Asset> {
  let sha256: string;
  let bytes: number;
  try {
    ({ sha256, bytes } = await hashFileSha256(outputPath));
  } catch (error) {
    throw processFailure(
      'The composite output file could not be read.',
      'Check that the composite node finished writing its output, then run the node again.',
      { reason: 'unreadable-output', path: outputPath },
      error,
    );
  }
  return {
    key: sha256,
    type: 'video',
    path: outputPath,
    sha256,
    bytes,
    producedBy: {
      node: 'composite',
      kind: 'composite',
      kindVersion: COMPOSITE_NODE_VERSION,
      inputs: [...inputKeys],
    },
  };
}

/**
 * Creates the `composite` node kind.
 *
 * Inputs: `video` is the base picture (whole frame, person included);
 * `matte` the person alpha; `occluder` the room-object matte; and
 * `wall`, `back`, `full`, `front` the optional rendered layers.
 * Execution copies the base through when no visible layer exists (or
 * no matte range reads the matte), refuses a behind layer without its
 * matte, probes every input, runs the float compositor under ffmpeg,
 * verifies the output frame count, and stamps the master.
 *
 * @returns The `composite` node kind.
 */
export function createCompositeNode(): NodeKind<CompositeParams, { video: 'video' }> {
  return {
    kind: 'composite',
    version: COMPOSITE_NODE_VERSION,
    params: CompositeParamsSchema,
    inputs: { video: 'video' },
    optionalInputs: {
      back: 'video',
      matte: 'matte',
      wall: 'video',
      occluder: 'matte',
      front: 'video',
      full: 'video',
    },
    outputs: { video: 'video' },
    // One ffmpeg pass decodes base, matte, occluder and layers together
    // on the shared machine (constitution C9): heavy, the one 4K decoder
    // slot, and the compiler's 2048 MB budget. buildCompositeArgs refuses
    // a 4K stack with more than one input so one pass never exceeds that
    // one-decoder slot.
    resources: { heavy: true, memoryMb: COMPOSITE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<CompositeParams>): Promise<{ video: Asset }> {
      const base = ctx.inputs.video;
      if (base === undefined) {
        throw processFailure(
          'The composite node has no base video input.',
          'Connect a video asset to the video input of the composite node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      await mkdir(ctx.tmpDir, { recursive: true });
      const outputPath = join(ctx.tmpDir, COMPOSITE_OUTPUT_NAME);
      const { matte, back, wall, occluder, front, full } = ctx.inputs;
      const behindWired = back !== undefined || wall !== undefined;
      const behindVisible =
        behindWired && (ctx.params.matteRanges.length > 0 || ctx.params.fullRanges.length > 0);
      const layerWired = front !== undefined || full !== undefined;
      if (!layerWired && !behindVisible) {
        // Nothing can show behind an opaque person and no layer paints
        // over the frame: the composite is the base stream itself.
        try {
          await copyFile(base.path, outputPath);
        } catch (error) {
          throw processFailure(
            'The composite pass-through copy could not be written.',
            'Check that the composite node temporary folder exists and is writable.',
            { reason: 'unwritable-output', path: outputPath },
            error,
          );
        }
        return {
          video: await stampComposite(outputPath, [
            base.key,
            ...(back === undefined ? [] : [back.key]),
            ...(matte === undefined ? [] : [matte.key]),
          ]),
        };
      }
      if (behindVisible && matte === undefined) {
        // A behind layer is wired and ranges declare it must show, but
        // no matte was connected: copying the base through would stamp
        // a person-only video as a successful composite.
        throw processFailure(
          'The composite node has a behind layer and matte ranges but no matte input.',
          'Connect the matte asset that covers the planned ranges, or remove the behind layer and the matte ranges.',
          { reason: 'missing-matte', rangeCount: ctx.params.matteRanges.length },
        );
      }
      // Only a visible behind layer needs the matte and the behind
      // inputs; an out-of-range back layer is hidden by the opaque
      // person and never reaches ffmpeg.
      const layers: ProbedCompositeInput[] = [];
      if (behindVisible && wall !== undefined) {
        layers.push({
          asset: wall,
          label: 'wall layer',
          behind: true,
          still: isStillImagePath(wall.path),
        });
      }
      if (behindVisible && back !== undefined) {
        layers.push({
          asset: back,
          label: 'back layer',
          behind: true,
          still: isStillImagePath(back.path),
        });
      }
      if (full !== undefined) {
        layers.push({
          asset: full,
          label: 'full layer',
          behind: false,
          still: isStillImagePath(full.path),
        });
      }
      if (front !== undefined) {
        layers.push({
          asset: front,
          label: 'front layer',
          behind: false,
          still: isStillImagePath(front.path),
        });
      }
      const shape = await assertCompositeInputsAligned({
        person: base,
        matte: behindVisible ? matte : undefined,
        layers,
        occluder: behindVisible && wall !== undefined ? occluder : undefined,
        params: ctx.params,
        signal: ctx.signal,
        findings: ctx.findings,
      });
      const tempPath = tempSiblingPath(outputPath);
      try {
        await run(
          'ffmpeg',
          buildCompositeArgs({
            personPath: base.path,
            ...(behindVisible && matte !== undefined ? { mattePath: matte.path } : {}),
            ...(behindVisible && wall !== undefined ? { wallPath: wall.path } : {}),
            ...(behindVisible && back !== undefined ? { backPath: back.path } : {}),
            ...(behindVisible && wall !== undefined && occluder !== undefined
              ? { occluderPath: occluder.path }
              : {}),
            ...(front === undefined ? {} : { frontPath: front.path }),
            ...(full === undefined ? {} : { fullPath: full.path }),
            outputPath: tempPath,
            matteRanges: ctx.params.matteRanges,
            fullRanges: ctx.params.fullRanges,
            frameCount: shape.frames,
            frameRate: ctx.params.rate,
            inputWidth: shape.width,
            inputHeight: shape.height,
          }),
          { memoryMb: COMPOSITE_MEMORY_MB, signal: ctx.signal },
        );
        // The encoded picture must cover the whole base stream: a short
        // or truncated encode must never be stamped as a success.
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        for (const item of outputProbe.findings) {
          ctx.findings.add(item);
        }
        if (Number(outputProbe.durationFrames) !== shape.frames) {
          throw processFailure(
            `The composite output has ${String(Number(outputProbe.durationFrames))} frames but the base video has ${String(shape.frames)} frames.`,
            'Check that the layers cover the whole base video, then run the node again.',
            {
              reason: 'output-frame-count-mismatch',
              expectedFrames: shape.frames,
              actualFrames: Number(outputProbe.durationFrames),
            },
          );
        }
        // No half-written output survives a failure (C4): the temp
        // file renames into place only after ffmpeg succeeds.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw processFailure(
          'The composite ffmpeg run failed.',
          'Read the run log for the ffmpeg error, fix the base, matte, occluder or layer input, and run again.',
          { reason: 'ffmpeg-failed', outputPath },
          error,
        );
      }
      const inputKeys = [
        base.key,
        ...(behindVisible && matte !== undefined ? [matte.key] : []),
        ...(behindVisible && wall !== undefined ? [wall.key] : []),
        ...(behindVisible && back !== undefined ? [back.key] : []),
        ...(behindVisible && wall !== undefined && occluder !== undefined ? [occluder.key] : []),
        ...(full === undefined ? [] : [full.key]),
        ...(front === undefined ? [] : [front.key]),
      ];
      return { video: await stampComposite(outputPath, inputKeys) };
    },
  };
}

/**
 * The `composite` node kind, ready to register.
 */
export const compositeNode: NodeKind<CompositeParams, { video: 'video' }> = createCompositeNode();
