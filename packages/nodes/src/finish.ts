import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding, frameToSeconds } from '@cutwright/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutwright/core';
import {
  alphamerge as alphamergeFilter,
  format as pixelFormatFilter,
  isFourKInput,
  overlay as overlayFilter,
  probeMedia,
  run,
  setpts,
  split as splitFilter,
  unsharp,
} from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { z } from 'zod';

import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The `finish` node kind (task P6.11): finishing treatments on the
 * base video, after the grade and before the compositor. One
 * execution applies one whole-file setting: seeded temporal film
 * grain, vignette, regional blur, sharpen and halation, in that
 * order from first to last repair to last texture (regional blur
 * repairs its region first so the bloom never spreads blurred
 * detail; halation blooms the still-clean highlights; sharpening
 * restores edge bite the two softening steps took; the vignette
 * shapes the light; grain goes last so no later filter sharpens or
 * blends it). Every treatment is deterministic (constitution C3):
 * the grain uses ffmpeg's seeded temporal noise with an explicit
 * seed, never the filter's random default, so two runs of the same
 * params are bit-identical.
 *
 * Preset contract: the preset `look.finish` block (task P6.11,
 * `packages/schema/src/preset.ts`) carries the same values as
 * optional snake_case keys (`grain_strength`, `grain_seed`,
 * `vignette_strength`, `sharpen_amount`, `halation_strength`,
 * `halation_radius_px`, `blur_region`, `blur_sigma_px`,
 * `blur_feather_px`); the compiler passes through only the keys the
 * resolved preset sets, exactly as it does for `grade`. The look
 * station changes those keys per range; a per-range change reaches
 * this node as a separate whole-file execution (chained finish
 * executions, the same shape as the grade node's per-shot exposure),
 * never as a blended value inside one execution. Wiring that chain
 * into the reel plan is P6.09 work in the compiler, not a node
 * change; this kind only promises: given one setting, produce the
 * finished base video at the source frame count, size and rate,
 * with any source audio copied untouched.
 *
 * The filter texts for `noise`, `vignette`, `gblur`, `boxblur`,
 * `drawbox`, `blend` and `lut` are spelled here because the media
 * package has no builders for them (checked against
 * `packages/media/src/filters/video.ts` and `composite.ts`);
 * everything else (split, format, unsharp, overlay, alphamerge,
 * setpts) reuses the media builders. Every value interpolated into
 * a hand-spelled filter is validated in {@link buildFinishArgs}
 * first, so a bad param fails there with `CR-E3003`, never inside
 * ffmpeg. Like every node, it writes its output under `ctx.tmpDir`
 * and returns that path; the executor publishes it into the store.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind
 * interface is that one method, which must probe the source,
 * encode, verify the finished file and stamp its asset in one
 * dispatch (the same shape as the other node kinds in this
 * package).
 */

/**
 * Memory cap for one finish run, in megabytes: decoding one 4K
 * stream (constitution C9, held via `decoders4k: 1`), holding the
 * split branches (blur copy, halo copy) and re-encoding must fit
 * inside it. Mirrors the proxy and punch caps, which decode the
 * same single stream.
 */
export const FINISH_MEMORY_MB = 2048;

/**
 * Default grain seed when a preset sets none. The value itself is
 * arbitrary; what matters is that it is fixed, so the same edit
 * always grows the same grain and the cache key and goldens hold.
 * Kept below ffmpeg's signed 32-bit seed maximum with room for the
 * two chroma seed offsets the builder adds.
 */
export const FINISH_DEFAULT_GRAIN_SEED = 424242;

/**
 * Largest halation radius, in pixels. A finish look radius past this
 * bound is not a usable bloom, and ffmpeg's `gblur` sigma stops at
 * 1024, so an unbounded value would reach ffmpeg and fail there
 * (CR-E2001) instead of failing in the builder with CR-E3003. The
 * bound matches the blur sigma cap below.
 */
export const FINISH_HALATION_RADIUS_MAX_PX = 150;

/**
 * Largest blur sigma, in pixels: the strongest regional blur a look
 * can ask for before the region is a flat wash.
 */
export const FINISH_BLUR_SIGMA_MAX_PX = 150;

/**
 * Largest blur feather, in pixels: the widest soft edge a look can
 * ask for on the blur mask. The builder also refuses a feather past
 * the frame's narrowest side, so a bad value fails with CR-E3003
 * here instead of inside ffmpeg.
 */
export const FINISH_BLUR_FEATHER_MAX_PX = 150;

/**
 * x264 CRF of the finish output: this file is the compositor's
 * master input, so it is encoded near-losslessly at the level the
 * punch node uses for intermediates, never at a delivery CRF.
 */
const FINISH_VIDEO_CRF = 12;

/**
 * Largest halation gate input for the screen blend: the `lut`
 * highlight extraction keeps luma above this limited-range 8-bit
 * value (191 of 255, a 75% white), so only true highlights bloom.
 */
const HALATION_THRESHOLD = 191;

/**
 * Limited-range 8-bit luma span above the halation gate: white is
 * 235 in limited range, so highlights stretch over 235 - 191 = 44
 * steps; the builder multiplies by `255/44` to restretch them to
 * full range before the screen blend.
 */
const HALATION_GATE_SPAN = 44;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const FINISH_NODE_VERSION = '1' as const;

/**
 * Normalized blur rectangle inside the frame, as frame fractions.
 * The corners must stay inside the frame; the builder converts the
 * fractions to probed pixels and refuses sides below 2 px.
 *
 * Keep in step with `FinishBlurRegionPresetSchema` in
 * `packages/schema/src/preset.ts`, which spells the same geometry,
 * bounds and inside-frame refine for the preset `blur_region` key.
 * The two copies stay separate because `@cutwright/nodes` does not
 * depend on `@cutwright/schema` (review P4.05 finding 8); change the
 * bounds or the refine in both places or neither.
 */
export const FinishRegionSchema = z
  .strictObject({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().gt(0).max(1),
    height: z.number().gt(0).max(1),
  })
  .refine((region) => region.x + region.width <= 1 && region.y + region.height <= 1, {
    error: 'blurRegion must lie within the frame',
  });

/**
 * Parsed normalized blur rectangle.
 */
export type FinishRegion = z.infer<typeof FinishRegionSchema>;

/**
 * Params of the `finish` node kind, validated at the boundary and
 * mirrored one-to-one (camelCase) by the preset `look.finish` keys
 * listed in the kind comment. Every strength is 0 to 1 with 0 off,
 * so an empty params object is a plain re-encode of the base video.
 * `blurRegion` is null when regional blur is off; a region set with
 * a zero sigma is refused because the blur would silently do
 * nothing while looking configured. The halation radius, blur sigma
 * and blur feather share the 150 px cap (the `FINISH_*_MAX_PX`
 * constants above), mirrored by the preset keys in
 * `packages/schema/src/preset.ts`; change the caps in both places or
 * neither, because that package does not depend on this one. The
 * builder adds a frame-relative ceiling on top of the schema cap.
 */
export const FinishParamsSchema = z.strictObject({
  grainStrength: z.number().min(0).max(1).default(0),
  grainSeed: z
    .number()
    .int()
    .min(0)
    .max(2147483645)
    .default(FINISH_DEFAULT_GRAIN_SEED)
    .describe(
      'Seed of the deterministic grain pattern; capped two below the signed 32-bit maximum for the chroma seed offsets.',
    ),
  vignetteStrength: z.number().min(0).max(1).default(0),
  sharpenAmount: z.number().min(0).max(1).default(0),
  halationStrength: z.number().min(0).max(1).default(0),
  halationRadiusPx: z.number().min(0).max(FINISH_HALATION_RADIUS_MAX_PX).default(24),
  blurRegion: FinishRegionSchema.nullable().default(null),
  blurSigmaPx: z.number().positive().max(FINISH_BLUR_SIGMA_MAX_PX).default(12),
  blurFeatherPx: z.number().min(0).max(FINISH_BLUR_FEATHER_MAX_PX).default(8),
});

/**
 * Parsed params of the `finish` node kind.
 */
export type FinishParams = z.infer<typeof FinishParamsSchema>;

/**
 * Options for {@link buildFinishArgs}.
 */
export interface BuildFinishArgsOptions {
  /** Source media file to finish (probed before anything is spawned). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed finish params. */
  params: FinishParams;
  /** Displayed source width in pixels (the blur region measures against it). */
  sourceWidth: number;
  /** Displayed source height in pixels. */
  sourceHeight: number;
  /** Exact number of frames the output must contain (the source count). */
  frameCount: Frame;
  /** Source frame rate; stamps the blur mask stream and the `-t` value. */
  frameRate: Rate;
  /** True when the source carries an audio stream to copy through. */
  hasAudio: boolean;
  /** Coded source width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded source height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
}

/**
 * Builds a registered error for one finish failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function finishFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Checks one 0-to-1 strength field for the builder: direct callers
 * bypass the zod boundary, so a NaN or out-of-range value must fail
 * here with `CR-E3003`, never reach a filter expression.
 *
 * @param value - Strength to check.
 * @param field - Params field name for the finding.
 */
function requireStrength(value: number, field: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw finishFailure(
      'CR-E3003',
      `Finish ${field} must be a number from 0 to 1; got ${String(value)}.`,
      `Pass a ${field} such as 0.5, or 0 to switch the treatment off.`,
      { field, value },
    );
  }
}

/**
 * Converts a fractional blur region to probed pixels: rounded to
 * whole pixels, clamped inside the frame, and refused below the
 * 2 px minimum side (a 1 px side would make the mask a sliver the
 * feather blur could erase, silently turning the treatment off).
 *
 * @param region - Blur region as frame fractions.
 * @param sourceWidth - Displayed source width in pixels.
 * @param sourceHeight - Displayed source height in pixels.
 * @returns The pixel rectangle for `drawbox`.
 * @throws {CutwrightError} CR-E3003 when a fraction is outside its
 *   range, the region leaves the frame, or a side rounds below 2 px.
 */
function blurRegionPixels(
  region: FinishRegion,
  sourceWidth: number,
  sourceHeight: number,
): { x: number; y: number; width: number; height: number } {
  const fractions: [string, number][] = [
    ['x', region.x],
    ['y', region.y],
    ['width', region.width],
    ['height', region.height],
  ];
  for (const [field, value] of fractions) {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 1 ||
      ((field === 'width' || field === 'height') && value <= 0)
    ) {
      throw finishFailure(
        'CR-E3003',
        `Finish blur region ${field} must be a frame fraction in range; got ${String(value)}.`,
        'Pass blur region fractions between 0 and 1, with width and height above 0.',
        { field: `blurRegion.${field}`, value },
      );
    }
  }
  if (region.x + region.width > 1 || region.y + region.height > 1) {
    throw finishFailure(
      'CR-E3003',
      'Finish blur region must lie within the frame.',
      'Shrink or move the blur region so its right and bottom edges stay inside the frame.',
      { field: 'blurRegion', value: region },
    );
  }
  const x = Math.round(region.x * sourceWidth);
  const y = Math.round(region.y * sourceHeight);
  const width = Math.min(sourceWidth - x, Math.round(region.width * sourceWidth));
  const height = Math.min(sourceHeight - y, Math.round(region.height * sourceHeight));
  if (width < 2 || height < 2) {
    throw finishFailure(
      'CR-E3003',
      `Finish blur region ${String(width)}x${String(height)} px on a ${String(sourceWidth)}x${String(sourceHeight)} source is below the 2 px minimum side.`,
      'Widen the blur region so both sides round to at least 2 px, or use a larger source.',
      {
        field: 'blurRegion',
        value: region,
        sourceWidth,
        sourceHeight,
        width,
        height,
      },
    );
  }
  return { x, y, width, height };
}

/**
 * Builds the seeded temporal grain filter text: luma noise at the
 * strength scaled to ffmpeg's 0-to-100 scale (strength 1 is 50, a
 * heavy film grain; the punch node's story look sits near 0.45
 * sharpening, and grain past 50 starts to fight the picture),
 * chroma at half strength so colour speckle stays under the luma
 * grain, temporal flag on every plane so the pattern moves per
 * frame like film, and explicit seeds (base, base+1, base+2) so
 * two runs are bit-identical. The filter's own default seed is
 * random per run and must never be left in.
 *
 * @param strength - Grain strength, 0 to 1.
 * @param seed - Grain seed, already validated by the caller.
 * @returns Filter text such as `noise=c0s=25:c0f=t:c0_seed=424242:...`.
 */
function grainFilterText(strength: number, seed: number): string {
  const lumaStrength = Math.round(strength * 50);
  const chromaStrength = Math.round(lumaStrength / 2);
  return [
    `noise=c0s=${String(lumaStrength)}:c0f=t:c0_seed=${String(seed)}`,
    `c1s=${String(chromaStrength)}:c1f=t:c1_seed=${String(seed + 1)}`,
    `c2s=${String(chromaStrength)}:c2f=t:c2_seed=${String(seed + 2)}`,
  ].join(':');
}

/**
 * Builds the vignette filter text for one strength: ffmpeg's
 * `angle` shrinks the darkened falloff as it grows, so strength
 * maps onto the angle linearly from the filter's own default
 * (PI/5 at strength 0, never emitted) down to a fifth of it at
 * strength 1. The curve is a chosen look, pinned by the golden
 * stills; what the contract promises is monotonic darkening with
 * corners below centre, not a measured photographic falloff.
 *
 * @param strength - Vignette strength, 0 to 1.
 * @returns Filter text such as `vignette=angle=0.326725`.
 */
function vignetteFilterText(strength: number): string {
  const angle = (Math.PI / 5) * (1 - 0.8 * strength);
  return `vignette=angle=${angle.toFixed(6)}`;
}

/**
 * Builds ffmpeg arguments for one finish encode, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments. One decode feeds the graph: `setpts=PTS-STARTPTS`
 * canonicalises the input timestamps (the same stamp the
 * compositor contract requires on every input), regional blur and
 * halation each split the stream into a treated copy composited
 * back (`overlay` through a feathered mask; `blend` screen for the
 * bloom), then sharpen, vignette and grain run as one sequential
 * chain ending in the `yuv420p` stamp. The encode passes both
 * `-frames:v N` and the matching `-t`, copies the source audio
 * untouched (finish drops and reorders no frames), and strips all
 * source metadata. 4K inputs run with `-threads 2` on decode and
 * encode (C9).
 *
 * @param options - Input, output, params and probed sizes.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3003 for invalid sizes, strengths,
 *   seed, radii or blur region; CR-E3101 for a zero frame count;
 *   CR-E1001 for an invalid frame or rate (from the time conversion).
 */
export function buildFinishArgs(options: BuildFinishArgsOptions): string[] {
  const { params } = options;
  if (!Number.isInteger(options.sourceWidth) || options.sourceWidth < 1) {
    throw finishFailure(
      'CR-E3003',
      `Finish source width must be a positive whole number of pixels; got ${String(options.sourceWidth)}.`,
      'Probe the source again for its full-resolution size.',
      { field: 'sourceWidth', value: options.sourceWidth },
    );
  }
  if (!Number.isInteger(options.sourceHeight) || options.sourceHeight < 1) {
    throw finishFailure(
      'CR-E3003',
      `Finish source height must be a positive whole number of pixels; got ${String(options.sourceHeight)}.`,
      'Probe the source again for its full-resolution size.',
      { field: 'sourceHeight', value: options.sourceHeight },
    );
  }
  requireStrength(params.grainStrength, 'grainStrength');
  requireStrength(params.vignetteStrength, 'vignetteStrength');
  requireStrength(params.sharpenAmount, 'sharpenAmount');
  requireStrength(params.halationStrength, 'halationStrength');
  if (
    !Number.isInteger(params.grainSeed) ||
    params.grainSeed < 0 ||
    params.grainSeed > 2147483645
  ) {
    throw finishFailure(
      'CR-E3003',
      `Finish grain seed must be a whole number from 0 to 2147483645; got ${String(params.grainSeed)}.`,
      'Pass a fixed grain seed such as 424242.',
      { field: 'grainSeed', value: params.grainSeed },
    );
  }
  if (
    typeof params.halationRadiusPx !== 'number' ||
    !Number.isFinite(params.halationRadiusPx) ||
    params.halationRadiusPx < 0 ||
    params.halationRadiusPx > FINISH_HALATION_RADIUS_MAX_PX
  ) {
    throw finishFailure(
      'CR-E3003',
      `Finish halation radius must be from 0 to ${String(FINISH_HALATION_RADIUS_MAX_PX)} px; got ${String(params.halationRadiusPx)}.`,
      'Pass a halation radius such as 24 px, or 0 for a tight bloom.',
      { field: 'halationRadiusPx', value: params.halationRadiusPx },
    );
  }
  // Frame-relative ceiling: a radius wider than the widest frame side
  // spreads the bloom past the whole picture, so refuse it here with
  // CR-E3003 instead of letting ffmpeg fail on the gblur sigma.
  const largestFrameSidePx = Math.max(options.sourceWidth, options.sourceHeight);
  if (params.halationRadiusPx > largestFrameSidePx) {
    throw finishFailure(
      'CR-E3003',
      `Finish halation radius ${String(params.halationRadiusPx)} px is wider than the ${String(options.sourceWidth)}x${String(options.sourceHeight)} frame (widest side ${String(largestFrameSidePx)} px).`,
      'Pass a halation radius at most the widest side of the frame, such as 24 px.',
      {
        field: 'halationRadiusPx',
        value: params.halationRadiusPx,
        sourceWidth: options.sourceWidth,
        sourceHeight: options.sourceHeight,
        maxPx: largestFrameSidePx,
      },
    );
  }
  if (
    typeof params.blurSigmaPx !== 'number' ||
    !Number.isFinite(params.blurSigmaPx) ||
    params.blurSigmaPx <= 0 ||
    params.blurSigmaPx > FINISH_BLUR_SIGMA_MAX_PX
  ) {
    throw finishFailure(
      'CR-E3003',
      `Finish blur sigma must be above 0 and at most ${String(FINISH_BLUR_SIGMA_MAX_PX)} px; got ${String(params.blurSigmaPx)}.`,
      'Pass a blur sigma such as 12 px.',
      { field: 'blurSigmaPx', value: params.blurSigmaPx },
    );
  }
  if (
    typeof params.blurFeatherPx !== 'number' ||
    !Number.isFinite(params.blurFeatherPx) ||
    params.blurFeatherPx < 0 ||
    params.blurFeatherPx > FINISH_BLUR_FEATHER_MAX_PX
  ) {
    throw finishFailure(
      'CR-E3003',
      `Finish blur feather must be from 0 to ${String(FINISH_BLUR_FEATHER_MAX_PX)} px; got ${String(params.blurFeatherPx)}.`,
      'Pass a blur feather such as 8 px, or 0 for a hard edge.',
      { field: 'blurFeatherPx', value: params.blurFeatherPx },
    );
  }
  // Frame-relative ceiling: the feather box-blurs the mask on both
  // axes, so a feather past the narrowest frame side washes the mask
  // across the whole frame; refuse it here with CR-E3003.
  const smallestFrameSidePx = Math.min(options.sourceWidth, options.sourceHeight);
  if (params.blurFeatherPx > smallestFrameSidePx) {
    throw finishFailure(
      'CR-E3003',
      `Finish blur feather ${String(params.blurFeatherPx)} px is wider than the narrowest side (${String(smallestFrameSidePx)} px) of the ${String(options.sourceWidth)}x${String(options.sourceHeight)} frame.`,
      'Pass a blur feather at most the narrowest side of the frame, such as 8 px, or 0 for a hard edge.',
      {
        field: 'blurFeatherPx',
        value: params.blurFeatherPx,
        sourceWidth: options.sourceWidth,
        sourceHeight: options.sourceHeight,
        maxPx: smallestFrameSidePx,
      },
    );
  }
  if (options.frameCount < 1) {
    throw finishFailure(
      'CR-E3101',
      `Finish encode needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the source again so the finish frame count is the source frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }

  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const durationText = durationSeconds.toFixed(DURATION_DECIMALS);
  const { sourceWidth, sourceHeight } = options;

  // The graph: one decode, branch treatments (regional blur, then
  // halation) composited back in finish order, then the sequential
  // chain. Labels advance `current` so each stage reads as written.
  const parts: string[] = [`[0:v]${setpts('PTS-STARTPTS')}[v0]`];
  let current = 'v0';

  if (params.blurRegion !== null) {
    const rectangle = blurRegionPixels(params.blurRegion, sourceWidth, sourceHeight);
    // Feathered mask: a black frame with a white rectangle, softened
    // by boxblur, copied into the blurred copy's alpha channel by
    // alphamerge (second input luma becomes alpha), so overlay
    // shows the blur only inside the rectangle with a soft edge.
    // The mask source is sized and timed from the probed source so
    // framesync never starves either branch.
    parts.push(`[${current}]${splitFilter(2)}[rb_base][rb_src]`);
    parts.push(
      `[rb_src]gblur=sigma=${String(params.blurSigmaPx)},${pixelFormatFilter('yuva420p')}[rb_blur]`,
    );
    parts.push(
      `color=c=black:s=${String(sourceWidth)}x${String(sourceHeight)}:r=${String(options.frameRate.num)}/${String(options.frameRate.den)}:d=${durationText}[mask0]`,
    );
    parts.push(
      `[mask0]drawbox=x=${String(rectangle.x)}:y=${String(rectangle.y)}:w=${String(rectangle.width)}:h=${String(rectangle.height)}:color=white:t=fill,${pixelFormatFilter('gray')},boxblur=luma_radius=${String(Math.round(params.blurFeatherPx))}:luma_power=1[mask]`,
    );
    parts.push(`[rb_blur][mask]${alphamergeFilter()}[rb_alpha]`);
    parts.push(`[rb_base][rb_alpha]${overlayFilter({ x: 0, y: 0 })}[rbout]`);
    current = 'rbout';
  }

  if (params.halationStrength > 0) {
    // Highlight extraction at a fixed 8-bit scale: the branch is
    // formatted to yuv420p first so the lut gate constants mean the
    // same thing at any source bit depth, chroma is zeroed (the
    // screen blend must not tint), and the gate restretches
    // highlights from the 44-step span above the threshold. Screen
    // blending can only add light, so black halo pixels leave the
    // base untouched.
    parts.push(`[${current}]${splitFilter(2)}[h_base][h_src]`);
    parts.push(
      `[h_src]${pixelFormatFilter('yuv420p')},lut=y='if(gt(val,${String(HALATION_THRESHOLD)}),(val-${String(HALATION_THRESHOLD)})*255/${String(HALATION_GATE_SPAN)},0)':u=0:v=0,gblur=sigma=${String(params.halationRadiusPx)}[h_halo]`,
    );
    parts.push(
      `[h_base][h_halo]blend=all_mode=screen:all_opacity=${String(params.halationStrength)}[hout]`,
    );
    current = 'hout';
  }

  // Sequential chain in finish order: sharpen (media unsharp at the
  // punch node's matrix defaults, amount scaled to ffmpeg's -2 to 5
  // range so strength 1 stays a strong but sane 1.5), vignette,
  // grain last, then the pixel-format stamp the encode continues in.
  const sequential: string[] = [];
  if (params.sharpenAmount > 0) {
    sequential.push(unsharp({ lumaAmount: params.sharpenAmount * 1.5 }));
  }
  if (params.vignetteStrength > 0) {
    sequential.push(vignetteFilterText(params.vignetteStrength));
  }
  if (params.grainStrength > 0) {
    sequential.push(grainFilterText(params.grainStrength, params.grainSeed));
  }
  sequential.push(pixelFormatFilter('yuv420p'));
  parts.push(`[${current}]${sequential.join(',')}[vout]`);
  const graph = parts.join(';');

  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath, '-filter_complex', graph, '-map', '[vout]');
  if (options.hasAudio) {
    args.push('-map', '0:a:0', '-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(FINISH_VIDEO_CRF),
    '-preset',
    'veryfast',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
  );
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push('-map_chapters', '-1', '-frames:v', String(options.frameCount), '-t', durationText);
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertFinishOutput}.
 */
export interface AssertFinishOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was finished, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the source count). */
  expectedFrameCount: number;
  /** Exact displayed width the output must have (the source width). */
  expectedWidth: number;
  /** Exact displayed height the output must have (the source height). */
  expectedHeight: number;
  /** Probe result of the finished finish file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished file holds the source frame count, size and
 * H.264 codec, throwing CR-E3101 on any mismatch. Exported as the
 * test seam for the post-encode guard `execute` runs before the
 * output is renamed into place: a normal encode cannot disagree,
 * so tests drive this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutwrightError} CR-E3101 when frames, codec or size disagree.
 */
export function assertFinishOutput(options: AssertFinishOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw finishFailure(
      'CR-E3101',
      `Finish frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the finish so it is encoded again with the exact source frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  if (
    options.outputProbe.video?.codecName !== 'h264' ||
    options.outputProbe.width !== options.expectedWidth ||
    options.outputProbe.height !== options.expectedHeight
  ) {
    throw finishFailure(
      'CR-E3101',
      `Finish size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the finish so it is encoded again at the source size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth,
        expectedHeight: options.expectedHeight,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
}

/**
 * Creates the `finish` node kind.
 *
 * @returns The `finish` node kind.
 */
export function createFinishNode(): NodeKind<FinishParams, { video: 'video' }> {
  return {
    kind: 'finish',
    version: FINISH_NODE_VERSION,
    params: FinishParamsSchema,
    inputs: { video: 'video' },
    outputs: { video: 'video' },
    // No gpu declaration: the treatments are CPU ffmpeg filters, so
    // taking the machine GPU lock would block real GPU work for the
    // whole finish (constitution C9).
    resources: { heavy: true, memoryMb: FINISH_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<FinishParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw finishFailure(
          'CR-E2001',
          'The finish node has no video input.',
          'Connect a video asset to the video input of the finish node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.video === null || probe.frameRate === null) {
        throw finishFailure(
          'CR-E3002',
          `Media file has no usable video stream to finish: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate' },
        );
      }
      if (probe.durationFrames < 1) {
        throw finishFailure(
          'CR-E3002',
          `Media file has no frames to finish: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const frameCount = probe.durationFrames;
      const sourceSize = displayedSize(probe.width, probe.height, probe.rotation);
      if (sourceSize === null) {
        throw finishFailure(
          'CR-E3002',
          `Media file reports no picture size to finish: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      // The node contract: outputs are written under `ctx.tmpDir`
      // and those paths returned; the executor publishes them into
      // the store (`ctx.outDir`/`workDir`) atomically on success.
      const outputPath = join(ctx.tmpDir, 'finished.mp4');
      const tempPath = tempSiblingPath(outputPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const argv = buildFinishArgs({
          inputPath: video.path,
          outputPath: tempPath,
          params: ctx.params,
          sourceWidth: sourceSize.width,
          sourceHeight: sourceSize.height,
          frameCount,
          frameRate: probe.frameRate,
          hasAudio: probe.audio !== null,
          inputWidth: probe.width,
          inputHeight: probe.height,
        });
        await run('ffmpeg', argv, { memoryMb: FINISH_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertFinishOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(frameCount),
          expectedWidth: sourceSize.width,
          expectedHeight: sourceSize.height,
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for
        // the executor to publish.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the finish output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished finish output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Finished ${video.path}: ${String(Number(frameCount))} frames at ${String(sourceSize.width)}x${String(sourceSize.height)}.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'finish',
            kind: 'finish',
            kindVersion: FINISH_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `finish` node kind: the shared instance planners and
 * executors register.
 */
export const finishNode: NodeKind<FinishParams, { video: 'video' }> = createFinishNode();
