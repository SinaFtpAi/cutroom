import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Asset, FindingSink, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { alphamerge, overlay, probeMedia, run } from '@cutroom/media';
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
 * ffmpeg to rewrite identical frames. The same holds when no range
 * reads the matte: the person is opaque on every frame, which is
 * the person stream itself. A back layer with ranges but no matte
 * is refused instead: the ranges declare the back must show, and a
 * person-only copy would look like a successful composite. Before
 * encoding, the node probes all three inputs and refuses a rate or
 * size mismatch on any of them, a matte covering different frames
 * than the person, and a back layer at another rate or ending
 * before a matte range ends, because the gate counts matte frames
 * by index and the overlay pairs back frames by index too: a matte
 * at another rate, or a short per-range matte that was never
 * stitched to full length, would open the back at the wrong frames
 * or end the picture early, silently, and a back that ends early
 * would pass the person through opaque for the rest of the range
 * (`eofAction: 'pass'`) while the person-driven output frame count
 * still looked right.
 * The full behind-the-person composite (back layer, wall occluder,
 * front layer) is task P6.01; this node is the P8.06 range gate in
 * front of it.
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
 * Tells whether two rational rates name the same speed.
 *
 * @param first - First rate.
 * @param second - Second rate.
 * @returns True when the rates are equal as speeds.
 */
function ratesMatch(first: Rate, second: Rate): boolean {
  // Cross-multiplication compares speeds without reducing either
  // spelling, so 30000/1001 and 60000/2002 match (the overlay node's
  // rate check does the same).
  return first.num * second.den === second.num * first.den;
}

/**
 * Options for {@link assertCompositeInputsAligned}.
 */
interface AssertCompositeInputsAlignedOptions {
  /** Person video asset: the stream the ranges and the gate count over. */
  person: Asset;
  /** Back layer asset shown behind the person inside the ranges. */
  back: Asset;
  /** Matte asset whose luma the gate reads. */
  matte: Asset;
  /** Validated node params (planned rate and matte ranges). */
  params: CompositeParams;
  /** Cancellation signal forwarded to ffprobe. */
  signal: AbortSignal;
  /** Sink for probe findings. */
  findings: FindingSink;
}

/**
 * Probes the three composite inputs and refuses every mismatch the
 * gate cannot survive: a person, matte, or back rate other than the
 * planned rate (the gate counts matte frames by index and the
 * overlay pairs back frames by index, so another rate opens ranges
 * at the wrong timeline frames and shows the wrong back frames), a
 * matte covering different frames than the person, a matte or back
 * size other than the person size (the overlay would crop), a
 * planned range running past the person stream, and a back layer
 * ending before a planned range ends (the overlay's
 * `eofAction: 'pass'` would then pass the person through opaque
 * for the rest of the range while the output frame count, driven
 * by the person stream, still looked right). Probe failures
 * propagate as their own `CR-E3001`/`CR-E3002` findings.
 *
 * @param options - Input assets, params, signal, and finding sink.
 * @returns The person frame count the ranges were checked against.
 * @throws {CutroomError} `CR-E2001` naming the mismatched input.
 */
async function assertCompositeInputsAligned(
  options: AssertCompositeInputsAlignedOptions,
): Promise<number> {
  const probes = {
    person: await probeMedia(options.person.path, { signal: options.signal }),
    back: await probeMedia(options.back.path, { signal: options.signal }),
    matte: await probeMedia(options.matte.path, { signal: options.signal }),
  };
  for (const probe of [probes.person, probes.back, probes.matte]) {
    for (const item of probe.findings) {
      options.findings.add(item);
    }
  }
  const personFrames = Number(probes.person.durationFrames);
  if (personFrames < 1) {
    throw processFailure(
      'The person video has no frames to composite.',
      'Connect a video asset with at least one frame to the person input of the composite node.',
      { reason: 'no-person-frames', path: options.person.path },
    );
  }
  if (Number(probes.back.durationFrames) < 1) {
    throw processFailure(
      'The back layer video has no frames to show behind the person.',
      'Connect a back layer video with at least one frame to the composite node.',
      { reason: 'no-back-frames', path: options.back.path },
    );
  }
  const plannedRate = options.params.rate;
  if (probes.person.frameRate === null || !ratesMatch(probes.person.frameRate, plannedRate)) {
    throw processFailure(
      `The person video frame rate does not match the planned matte range rate of ${String(plannedRate.num)}/${String(plannedRate.den)}.`,
      'Render the person stream at the timeline rate the matte ranges were planned at.',
      { reason: 'person-rate-mismatch', path: options.person.path },
    );
  }
  if (probes.matte.frameRate === null || !ratesMatch(probes.matte.frameRate, plannedRate)) {
    throw processFailure(
      `The matte clip frame rate does not match the planned matte range rate of ${String(plannedRate.num)}/${String(plannedRate.den)}.`,
      'Stitch the matte ranges into one full-length alpha clip at the timeline rate, aligned with the person video.',
      { reason: 'matte-rate-mismatch', path: options.matte.path },
    );
  }
  if (probes.back.frameRate === null || !ratesMatch(probes.back.frameRate, plannedRate)) {
    throw processFailure(
      `The back layer frame rate does not match the planned matte range rate of ${String(plannedRate.num)}/${String(plannedRate.den)}.`,
      'Render the back layer at the timeline rate the matte ranges were planned at.',
      { reason: 'back-rate-mismatch', path: options.back.path },
    );
  }
  const matteFrames = Number(probes.matte.durationFrames);
  if (matteFrames !== personFrames) {
    throw processFailure(
      `The matte clip covers ${String(matteFrames)} frames but the person video has ${String(personFrames)} frames.`,
      'Stitch the per-range mattes into one full-length alpha clip aligned with the person video.',
      { reason: 'matte-length-mismatch', expectedFrames: personFrames, actualFrames: matteFrames },
    );
  }
  if (probes.matte.width !== probes.person.width || probes.matte.height !== probes.person.height) {
    throw processFailure(
      'The matte clip size does not match the person video size.',
      'Matte the person stream at its own size so the alpha aligns pixel for pixel.',
      { reason: 'matte-size-mismatch', path: options.matte.path },
    );
  }
  if (probes.back.width !== probes.person.width || probes.back.height !== probes.person.height) {
    throw processFailure(
      'The back layer size does not match the person video size.',
      'Render the back layer at the timeline size so it covers the whole frame behind the person.',
      { reason: 'back-size-mismatch', path: options.back.path },
    );
  }
  for (const range of options.params.matteRanges) {
    if (range.endFrame > personFrames) {
      throw processFailure(
        `Matte range ${String(range.startFrame)}-${String(range.endFrame)} runs past the person video (${String(personFrames)} frames).`,
        'Shorten the matte range to end inside the person video, or plan the ranges against the measured timeline length.',
        {
          reason: 'range-past-person-end',
          startFrame: range.startFrame,
          endFrame: range.endFrame,
          personFrames,
        },
      );
    }
  }
  // The back layer must cover every range, not just exist: the
  // overlay runs with eofAction 'pass', so a back ending mid-range
  // would silently show the opaque person for the rest of the
  // range, and the person-driven output frame count would still
  // match, hiding the truncation.
  const backFrames = Number(probes.back.durationFrames);
  for (const range of options.params.matteRanges) {
    if (range.endFrame > backFrames) {
      throw processFailure(
        `The back layer covers ${String(backFrames)} frames but matte range ${String(range.startFrame)}-${String(range.endFrame)} needs back frames up to ${String(range.endFrame)}.`,
        'Render the back layer long enough to cover every matte range, then run the node again.',
        {
          reason: 'back-length-mismatch',
          startFrame: range.startFrame,
          endFrame: range.endFrame,
          backFrames,
          path: options.back.path,
        },
      );
    }
  }
  return personFrames;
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
 * Execution: with no back layer, or with no matte range, the
 * composite is the person stream unchanged (nothing can show
 * behind an opaque person), copied through byte for byte. A back
 * layer with ranges but no matte is refused, because the ranges
 * declare the back must show. With back and matte wired it probes
 * the inputs, runs {@link buildCompositeArgs} under ffmpeg,
 * verifies the output frame count, and stamps the encoded master.
 * A missing person stream is a wiring failure before anything runs.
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
    // and encode on the shared machine, constitution C9). One ffmpeg
    // pass decodes back, person and matte together, so the node also
    // holds the one 4K decoder slot (C9) while it runs.
    resources: { heavy: true, memoryMb: COMPOSITE_MEMORY_MB, decoders4k: 1 },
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
      if (back === undefined || ctx.params.matteRanges.length === 0) {
        // Nothing can show behind the person: no back layer to
        // reveal, or no range reads the matte so the person is
        // opaque on every frame. The composite is the person
        // stream itself.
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
      if (matte === undefined) {
        // A back layer is wired and ranges declare it must show,
        // but no matte was connected: copying the person through
        // would stamp a person-only video as a successful composite.
        throw processFailure(
          'The composite node has a back layer and matte ranges but no matte input.',
          'Connect the matte asset that covers the planned ranges, or remove the back layer and the matte ranges.',
          { reason: 'missing-matte', rangeCount: ctx.params.matteRanges.length },
        );
      }
      const personFrames = await assertCompositeInputsAligned({
        person,
        back,
        matte,
        params: ctx.params,
        signal: ctx.signal,
        findings: ctx.findings,
      });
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
        // The encoded picture must cover the whole person stream:
        // a short matte that ended the encode early would otherwise
        // stamp a truncated composite as a success. (A short back
        // cannot truncate the output, since the person stream drives
        // the frame count; the pre-encode probe refuses it instead.)
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        for (const item of outputProbe.findings) {
          ctx.findings.add(item);
        }
        if (Number(outputProbe.durationFrames) !== personFrames) {
          throw processFailure(
            `The composite output has ${String(Number(outputProbe.durationFrames))} frames but the person video has ${String(personFrames)} frames.`,
            'Check that the back and matte clips cover the whole person video, then run the node again.',
            {
              reason: 'output-frame-count-mismatch',
              expectedFrames: personFrames,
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
