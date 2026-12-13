import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { alphamerge, overlay, run } from '@cutroom/media';
import { z } from 'zod';

import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `composite` node's range-limited alpha read (task P8.06).
 *
 * The matte is planned only for the frame ranges a cue needs the
 * person separated over (see `planMatteRanges` in the core compile
 * ranges planner). This node reads matte alpha only inside those
 * ranges; on every other frame the person is opaque over the base,
 * which is the same picture the pre-P8.06 pipeline produced there
 * and costs no matte work at all. {@link alphaModeAtFrame} is the
 * one place that rule lives, {@link compositeSegments} tiles a
 * timeline with it for reports, and {@link buildCompositeArgs}
 * bakes it into the ffmpeg gate when a back layer is composited.
 *
 * Without a back layer the composite is the person stream itself,
 * whatever the matte says: there is nothing behind the person to
 * show, so the node copies the input through instead of running
 * ffmpeg to rewrite identical frames. The same holds with a back
 * layer but no matte: no range can show the back, so the person
 * stays opaque everywhere. The full behind-the-person composite
 * (back layer, wall occluder, front layer) is task P6.01; this node
 * is the P8.06 range gate in front of it.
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
 */
const COMPOSITE_NODE_VERSION = '1' as const;

/**
 * Output file name inside the node tmpDir.
 */
const COMPOSITE_OUTPUT_NAME = 'composite.mp4';

/**
 * One planned matte range in timeline frames, as the composite
 * reads it: `startFrame` inclusive to `endFrame` exclusive.
 */
export interface CompositeMatteRange {
  /** First frame that reads matte alpha. */
  startFrame: number;
  /** First frame after the range; the person is opaque again here. */
  endFrame: number;
}

/**
 * How the compositor treats the person on one frame: read the matte
 * alpha (`matte`), or keep the person fully opaque over the base
 * (`opaque`).
 */
export type CompositeAlphaMode = 'matte' | 'opaque';

/**
 * One run of consecutive frames sharing one alpha mode, as
 * {@link compositeSegments} tiles a timeline.
 */
export interface CompositeSegment {
  /** First frame of the segment. */
  startFrame: number;
  /** First frame after the segment (exclusive). */
  endFrame: number;
  /** Alpha mode for every frame of the segment. */
  mode: CompositeAlphaMode;
}

/**
 * One whole frame count at the params boundary: at or after 0.
 */
const FrameCountSchema = z
  .number()
  .int()
  .nonnegative()
  .describe('A whole frame count at or after 0.');

/**
 * One matte range at the params boundary; an empty or inverted range
 * is refused because it would silently matte nothing.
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
 * frames were planned at, and the ranges themselves. The ranges
 * ride in params (not in the matte asset) because the matte asset
 * only carries alpha frames; the gate frames are a compile-time
 * decision and belong in the cache key.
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
    .describe('Frames that read matte alpha; every other frame keeps the person opaque.'),
});

/**
 * Parsed params of the `composite` node kind.
 */
export type CompositeParams = z.infer<typeof CompositeParamsSchema>;

/**
 * Decides how the compositor treats the person on one frame: inside
 * any matte range the frame reads matte alpha, everywhere else the
 * person is opaque over the base. Ranges are end-exclusive, matching
 * the planner's spans.
 *
 * @param frame - Timeline frame to test.
 * @param matteRanges - Planned matte ranges, in any order.
 * @returns `matte` when the frame lies in a range, else `opaque`.
 */
export function alphaModeAtFrame(
  frame: number,
  matteRanges: readonly CompositeMatteRange[],
): CompositeAlphaMode {
  for (const range of matteRanges) {
    if (frame >= range.startFrame && frame < range.endFrame) {
      return 'matte';
    }
  }
  return 'opaque';
}

/**
 * Tiles `[0, totalFrames)` with alternating opaque and matte
 * segments: matte segments are the (merged, clamped) planned
 * ranges, opaque segments fill the gaps. Adjacent or overlapping
 * input ranges merge into one matte segment, ranges past the
 * timeline end clamp to it, and the result always has no gaps or
 * overlaps, which is what a run report needs to state how many
 * frames read a matte.
 *
 * @param totalFrames - Timeline length in frames.
 * @param matteRanges - Planned matte ranges, in any order.
 * @returns Segments tiling the timeline in frame order.
 */
export function compositeSegments(
  totalFrames: number,
  matteRanges: readonly CompositeMatteRange[],
): CompositeSegment[] {
  if (totalFrames <= 0) {
    return [];
  }
  const sorted = matteRanges
    .map((range) => ({
      startFrame: Math.max(0, range.startFrame),
      endFrame: Math.min(totalFrames, range.endFrame),
    }))
    .filter((range) => range.endFrame > range.startFrame)
    .sort((first, second) => first.startFrame - second.startFrame);
  // Overlapping or touching ranges extend one matte segment instead
  // of opening a second one over the same frames.
  const matteSpans: CompositeMatteRange[] = [];
  for (const range of sorted) {
    const last: CompositeMatteRange | undefined = matteSpans[matteSpans.length - 1];
    if (last !== undefined && range.startFrame <= last.endFrame) {
      last.endFrame = Math.max(last.endFrame, range.endFrame);
    } else {
      matteSpans.push({ ...range });
    }
  }
  const tiled: CompositeSegment[] = [];
  let position = 0;
  for (const span of matteSpans) {
    if (span.startFrame > position) {
      tiled.push({ startFrame: position, endFrame: span.startFrame, mode: 'opaque' });
    }
    tiled.push({ startFrame: span.startFrame, endFrame: span.endFrame, mode: 'matte' });
    position = span.endFrame;
  }
  if (position < totalFrames) {
    tiled.push({ startFrame: position, endFrame: totalFrames, mode: 'opaque' });
  }
  return tiled;
}

/**
 * Options for {@link buildCompositeArgs}.
 */
export interface BuildCompositeArgsOptions {
  /** Back-layer video path: what shows behind the person. */
  backPath: string;
  /** Person video path: the stream the matte cuts out. */
  personPath: string;
  /** Full-length aligned alpha video path (the matte asset). */
  mattePath: string;
  /** Output path inside the node tmpDir. */
  outputPath: string;
  /** Frames that read matte alpha; the person is opaque elsewhere. */
  matteRanges: readonly CompositeMatteRange[];
}

/**
 * Builds the ffmpeg gate expression over the frame counter `N` (the
 * `geq` frame-number variable): the matte pixel `p(X,Y)` passes
 * inside a planned range and becomes 255 (fully opaque) outside
 * one. An empty range list is the constant 255, so no `between()`
 * term is emitted. Commas inside the expression are escaped (`\,`)
 * because the filtergraph parser treats a bare comma as a filter
 * separator even inside the quoted `geq` value.
 *
 * @param matteRanges - Planned matte ranges.
 * @returns The `geq` luma expression text.
 */
function matteGateExpression(matteRanges: readonly CompositeMatteRange[]): string {
  if (matteRanges.length === 0) {
    return '255';
  }
  const inside = matteRanges
    .map((range) => `between(N\\,${String(range.startFrame)}\\,${String(range.endFrame - 1)})`)
    .join('+');
  return `if(gt(${inside}\\,0)\\,p(X\\,Y)\\,255)`;
}

/**
 * Builds ffmpeg arguments (without the `ffmpeg` executable) for the
 * behind-the-person composite with the matte gate applied: the back
 * layer under the person, the person carrying matte alpha inside
 * the planned ranges and full opacity outside them. Every input is
 * re-timed with `setpts=PTS-STARTPTS` so the three streams start
 * together (the matte clip and the person stream must be aligned by
 * the wiring; this builder does not shift either). Audio follows
 * the person stream when present (`1:a?`).
 *
 * @param options - Input paths, output path, and matte ranges.
 * @returns ffmpeg arguments in spawn order.
 */
export function buildCompositeArgs(options: BuildCompositeArgsOptions): string[] {
  // The gated alpha: matte luma inside the ranges, opaque white
  // outside. The matte clip is a grayscale video whose luma IS the
  // alpha (mattehq writes white for the person), so the gate reads
  // the gray plane directly; geq walks it pixel by pixel, which is
  // slow but exact per frame, and the range count is small (one
  // term per planned range).
  const gate = `geq=lum='${matteGateExpression(options.matteRanges)}'`;
  const filter = [
    '[0:v]setpts=PTS-STARTPTS[back]',
    '[1:v]setpts=PTS-STARTPTS,format=yuva420p[person]',
    `[2:v]setpts=PTS-STARTPTS,format=gray,${gate}[gated]`,
    `[person][gated]${alphamerge()}[personA]`,
    `[back][personA]${overlay({ x: 0, y: 0, eofAction: 'pass' })}[out]`,
  ].join(';');
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.backPath,
    '-i',
    options.personPath,
    '-i',
    options.mattePath,
    '-filter_complex',
    filter,
    '-map',
    '[out]',
    '-map',
    '1:a?',
    '-c:v',
    'libx264',
    '-crf',
    '12',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'copy',
    options.outputPath,
  ];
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
 * Execution: with no back layer, or a back layer but no matte
 * input, the composite is the person stream unchanged (nothing can
 * show behind an opaque person), copied through byte for byte.
 * With both wired it runs {@link buildCompositeArgs} under ffmpeg
 * and stamps the encoded master. A missing person stream is a
 * wiring failure before anything runs.
 *
 * @returns The `composite` node kind.
 */
export function createCompositeNode(): NodeKind<CompositeParams, { video: 'video' }> {
  return {
    kind: 'composite',
    version: COMPOSITE_NODE_VERSION,
    params: CompositeParamsSchema,
    inputs: { video: 'video' },
    optionalInputs: { back: 'video', matte: 'matte' },
    outputs: { video: 'video' },
    // Mirrors the planned entry in compile.ts: heavy (a full decode
    // and encode on the shared machine, constitution C9).
    resources: { heavy: true, memoryMb: COMPOSITE_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<CompositeParams>): Promise<{ video: Asset }> {
      const person = ctx.inputs.video;
      if (person === undefined) {
        throw processFailure(
          'The composite node has no person video input.',
          'Connect a video asset to the video input of the composite node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      await mkdir(ctx.tmpDir, { recursive: true });
      const outputPath = join(ctx.tmpDir, COMPOSITE_OUTPUT_NAME);
      const back = ctx.inputs.back;
      const matte = ctx.inputs.matte;
      if (back === undefined || matte === undefined) {
        // Nothing can show behind the person: no back layer to
        // reveal, or no matte to cut the person out with. The
        // composite is the person stream itself.
        try {
          await copyFile(person.path, outputPath);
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
            person.key,
            ...(back === undefined ? [] : [back.key]),
            ...(matte === undefined ? [] : [matte.key]),
          ]),
        };
      }
      const tempPath = tempSiblingPath(outputPath);
      try {
        await run(
          'ffmpeg',
          buildCompositeArgs({
            backPath: back.path,
            personPath: person.path,
            mattePath: matte.path,
            outputPath: tempPath,
            matteRanges: ctx.params.matteRanges,
          }),
          { memoryMb: COMPOSITE_MEMORY_MB, signal: ctx.signal },
        );
        // No half-written output survives a failure (C4): the temp
        // file renames into place only after ffmpeg succeeds.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw processFailure(
          'The composite ffmpeg run failed.',
          'Read the run log for the ffmpeg error, fix the back, person or matte input, and run again.',
          { reason: 'ffmpeg-failed', outputPath },
          error,
        );
      }
      return {
        video: await stampComposite(outputPath, [person.key, back.key, matte.key]),
      };
    },
  };
}

/**
 * The `composite` node kind, ready to register.
 */
export const compositeNode: NodeKind<CompositeParams, { video: 'video' }> = createCompositeNode();
