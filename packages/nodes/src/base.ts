import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { buildCappedCommand, detectMemoryCapKind, isFourKInput, probeMedia } from '@cutroom/media';
import type { Readable } from 'node:stream';
import { z } from 'zod';

import { CameraDocumentSchema } from './camera.js';
import type { CameraDocument } from './camera.js';
import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `base` node kind (task P4.07, feature F-35): renders
 * `base.mp4` from P4.06 camera rows, porting the Studio series kit
 * `build.py` `base` command. Per frame the node area-downscales the
 * source to the `work` share (kit WORK 0.6; reel 15 overrides to
 * 0.75 so zoom 1.30 stays a downscale), then warps sub-pixel onto
 * the output grid with that frame's camera row: bicubic (Keys,
 * A = -0.75, the OpenCV INTER_CUBIC kernel the kit uses), border
 * replicate for layouts `F` and `P`, black border for `S` (its top
 * band sits under the bench, above the source). When an alpha is
 * wired, the kit matte-split grade is applied on the warped frame:
 * the person carries the S-curve contrast, the background carries
 * desaturation and exposure, blended by the warped, feather-blurred
 * alpha mask (kit `person_contrast`, `bg_saturation`,
 * `bg_exposure_stops`, `bg_feather_px`). The output is a master
 * encode (CRF 12, dense keyframes: one GOP per second, bt709 tv)
 * holding exactly one frame per camera row, so the frame count is
 * the timeline frame count by construction; a short input refuses
 * with CR-E3503 instead of padding.
 *
 * Inputs: `video` is the cut, graded picture on the reel timeline
 * at source size (the row x0/y0/scale geometry is in source
 * pixels); `camera` is the P4.06 `camera.json` document. The
 * optional `alpha` is a gray video on the same reel timeline at
 * `alphaScale` of the source size (the kit takes-alpha shape,
 * already segment-cut onto reel frames by its producer); it is
 * warped bilinearly with a black border like the kit, blurred to
 * the feather width, and only then blended. Without an alpha the
 * warp is a plain resample of the (already graded) input.
 */

/**
 * Memory cap for one base run, in megabytes: one 4K decoder at a
 * time (constitution C9, held via `decoders4k: 1`), the work-size
 * raw frame, the float warp intermediate and the output frame stay
 * inside it; the machine heavy lock is declared because a 4K
 * decode plus a per-frame warp is heavy shared-machine work.
 */
export const BASE_MEMORY_MB = 2048;

/** Version of this node kind; bumped when its output can change. */
const BASE_NODE_VERSION = '1' as const;

/** even output dimension check (yuv420p subsampling needs even sizes). */
const EvenPositiveIntSchema = z
  .number()
  .int()
  .positive()
  .refine((value) => value % 2 === 0, { error: 'must be an even whole number' });

/**
 * Params of the `base` node kind. The surface starts from the
 * compiler's base params (`format.width/height/fps`) and adds the
 * kit render values: the `work` downscale share, the `alphaScale`
 * between the wired alpha and the source, the `cameraOutputWidth`
 * the camera rows were planned at (row scales are relative to it;
 * the kit OUT_W 1080), and the matte-split grade values carried
 * identity by default so a plain warp of graded footage needs no
 * split numbers. The split exposure uses the kit exponent
 * (stops / 2.2); the feather is the kit `bg_feather_px` blur width
 * in output pixels (the kit blurs with sigma = feather / 2).
 */
export const BaseParamsSchema = z.strictObject({
  format: z.strictObject({
    width: EvenPositiveIntSchema,
    height: EvenPositiveIntSchema,
    fps: z.number().positive(),
  }),
  work: z.number().positive().max(1).default(0.6),
  alphaScale: z.number().positive().default(0.5),
  cameraOutputWidth: z.number().int().positive().default(1080),
  personContrast: z.number().positive().default(1),
  bgSaturation: z.number().nonnegative().default(1),
  bgExposureStops: z.number().default(0),
  bgFeatherPx: z.number().nonnegative().default(0),
});

/**
 * Parsed params of the `base` node kind.
 */
export type BaseParams = z.infer<typeof BaseParamsSchema>;

/**
 * Options for {@link buildBaseDecodeArgs}.
 */
export interface BuildBaseDecodeArgsOptions {
  /** Input video path (the graded cut picture). */
  inputPath: string;
  /** Work-share width in pixels the decode must produce. */
  workWidth: number;
  /** Work-share height in pixels the decode must produce. */
  workHeight: number;
  /** Exact frame count to decode (the camera row count). */
  frameCount: number;
  /** True for a 4K input: caps decoder threads at 2 (constitution C9). */
  fourK?: boolean | undefined;
}

/**
 * Builds the ffmpeg arguments that decode the input to work-size
 * rgb24 raw frames on stdout: one area downscale to the work share
 * (the kit decode filter), bt709 tv in, frame count capped at the
 * timeline frames, so the pipe can never deliver more frames than
 * there are camera rows. Autorotation stays on (no
 * `-noautorotate`): a rotated MOV decodes in display orientation,
 * which is the orientation the camera rows were planned in.
 *
 * @param options - Input path, work size, frame cap and 4K flag.
 * @returns ffmpeg arguments in spawn order, ending in `-` (the pipe).
 */
export function buildBaseDecodeArgs(options: BuildBaseDecodeArgsOptions): string[] {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (options.fourK === true) {
    args.push('-threads', '2');
  }
  args.push(
    '-i',
    options.inputPath,
    '-frames:v',
    String(options.frameCount),
    '-vf',
    `scale=${String(options.workWidth)}:${String(options.workHeight)}:flags=area:in_color_matrix=bt709:in_range=tv,format=rgb24`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-',
  );
  return args;
}

/**
 * Builds the ffmpeg arguments that decode the wired alpha to gray
 * raw frames at the alpha size, frame-capped like the picture.
 *
 * @param inputPath - Alpha video path.
 * @param alphaWidth - Alpha width in pixels.
 * @param alphaHeight - Alpha height in pixels.
 * @param frameCount - Exact frame count to decode.
 * @returns ffmpeg arguments in spawn order, ending in `-` (the pipe).
 */
function buildBaseAlphaDecodeArgs(
  inputPath: string,
  alphaWidth: number,
  alphaHeight: number,
  frameCount: number,
): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-i',
    inputPath,
    '-frames:v',
    String(frameCount),
    '-vf',
    `scale=${String(alphaWidth)}:${String(alphaHeight)}:flags=area,format=gray`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'gray',
    '-',
  ];
}

/**
 * Options for {@link buildBaseEncodeArgs}.
 */
export interface BuildBaseEncodeArgsOptions {
  /** Output `base.mp4` path. */
  outputPath: string;
  /** Output width in pixels. */
  width: number;
  /** Output height in pixels. */
  height: number;
  /** Timeline frame rate, stamped on the raw input and the GOP. */
  rate: Rate;
  /** True for a 4K-class output: caps encoder threads at 2 (C9). */
  fourK?: boolean | undefined;
}

/**
 * Builds the ffmpeg arguments for the master encode: raw rgb24 on
 * stdin becomes libx264 CRF 12 yuv420p with dense keyframes (one
 * GOP per second of timeline, the media master preset), bt709 tv
 * tags and faststart, mirroring the kit encoder at the timeline
 * rate instead of its hard-coded 30.
 *
 * @param options - Output path, size, rate and 4K flag.
 * @returns ffmpeg arguments in spawn order.
 */
export function buildBaseEncodeArgs(options: BuildBaseEncodeArgsOptions): string[] {
  const gop = String(Math.max(1, Math.round(options.rate.num / options.rate.den)));
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-s',
    `${String(options.width)}x${String(options.height)}`,
    '-r',
    `${String(options.rate.num)}/${String(options.rate.den)}`,
    '-i',
    '-',
  ];
  if (options.fourK === true) {
    args.push('-threads', '2');
  }
  args.push(
    '-vf',
    'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '12',
    '-g',
    gop,
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    '-movflags',
    '+faststart',
    options.outputPath,
  );
  return args;
}

/**
 * Builds a registered error for one base-render failure.
 *
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function baseFailure(message: string, hint: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding('CR-E3503', { message, hint, data }));
}

/**
 * Validates the camera document the warp consumes: the frames
 * field must equal the row count, row numbers must tile the reel
 * from frame 0 with no gap, every scale must be positive and
 * finite, every layout must be F, S or P, and every window origin
 * must be finite. The base render writes exactly one output frame
 * per row, so a gap or a count mismatch here would silently
 * desynchronise picture and framing; it refuses instead.
 *
 * @param document - Parsed P4.06 camera document.
 * @throws {CutroomError} CR-E3503 for any of the faults above, and
 *   for an empty document.
 */
export function validateBaseCameraRows(document: CameraDocument): void {
  if (document.frames < 1 || document.rows.length !== document.frames) {
    throw baseFailure(
      `Camera document declares ${String(document.frames)} frames but holds ${String(document.rows.length)} rows.`,
      'Re-run the camera node so its frames field matches its rows, then run the base render again.',
      { frames: document.frames, rows: document.rows.length, reason: 'frames-rows-mismatch' },
    );
  }
  for (const [index, row] of document.rows.entries()) {
    const layoutValue: string = row.layout;
    if (
      row.f !== index ||
      !Number.isFinite(row.x0) ||
      !Number.isFinite(row.y0) ||
      !Number.isFinite(row.scale) ||
      row.scale <= 0 ||
      (layoutValue !== 'F' && layoutValue !== 'S' && layoutValue !== 'P')
    ) {
      throw baseFailure(
        `Camera row ${String(index)} is invalid (frame ${String(row.f)}, layout "${row.layout}", scale ${String(row.scale)}).`,
        'Re-run the camera node, or fix the row the message names in camera.json.',
        {
          row: index,
          f: row.f,
          layout: row.layout,
          scale: row.scale,
          reason: 'camera-row-invalid',
        },
      );
    }
  }
}

/**
 * Keys cubic convolution weight for one tap distance (the OpenCV
 * INTER_CUBIC kernel, coefficient A = -0.75 the kit warp uses).
 * Weights reproduce constants and linear ramps exactly, which the
 * warp tests pin.
 *
 * @param distance - Absolute tap distance in source pixels.
 * @returns The interpolation weight.
 */
function cubicWeight(distance: number): number {
  const a = -0.75;
  const d = Math.abs(distance);
  if (d < 1) {
    return (a + 2) * d * d * d - (a + 3) * d * d + 1;
  }
  if (d < 2) {
    return a * d * d * d - 5 * a * d * d + 8 * a * d - 4 * a;
  }
  return 0;
}

/**
 * Options for {@link warpRgbFrame}: one work-size rgb24 frame and
 * one camera row's geometry in source pixels.
 */
export interface WarpRgbFrameOptions {
  /** Work-share rgb24 source frame, row-major, 3 bytes per pixel. */
  source: Uint8Array;
  /** Work frame width in pixels. */
  sourceWidth: number;
  /** Work frame height in pixels. */
  sourceHeight: number;
  /** Output width in pixels (the base format width). */
  outputWidth: number;
  /** Output height in pixels (the base format height). */
  outputHeight: number;
  /** Camera row window left edge, in source pixels. */
  x0: number;
  /** Camera row window top edge, in source pixels (may be negative for S). */
  y0: number;
  /** Camera row scale (source to reference-output pixels). */
  scale: number;
  /** Work share the source frame was downscaled by. */
  work: number;
  /** Output width the camera rows were planned at. */
  referenceWidth: number;
  /** Outside-source rule: replicate the edge (`F`/`P`) or black (`S`). */
  border: 'replicate' | 'constant';
}

/**
 * Bicubic tap positions and weights for one axis mapping.
 *
 * @param outputSize - Output pixels along the axis.
 * @param origin - Window origin along the axis, in the sampled buffer's coordinates.
 * @param step - Source pixels per output pixel along the axis.
 * @param bufferSize - Buffer extent along the axis.
 * @param border - Outside rule for tap indices.
 * @returns Flat tap indices (4 per output pixel, -1 = outside under
 *   constant border) and weights, 4 per output pixel.
 */
function axisTaps(
  outputSize: number,
  origin: number,
  step: number,
  bufferSize: number,
  border: 'replicate' | 'constant',
): { indices: Int32Array; weights: Float64Array } {
  const indices = new Int32Array(outputSize * 4);
  const weights = new Float64Array(outputSize * 4);
  for (let out = 0; out < outputSize; out += 1) {
    const src = origin + out * step;
    const base = Math.floor(src);
    for (let tap = 0; tap < 4; tap += 1) {
      const index = base - 1 + tap;
      const at = out * 4 + tap;
      weights[at] = cubicWeight(src - index);
      if (border === 'replicate') {
        indices[at] = Math.min(Math.max(index, 0), bufferSize - 1);
      } else {
        indices[at] = index >= 0 && index < bufferSize ? index : -1;
      }
    }
  }
  return { indices, weights };
}

/**
 * Warps one work-size rgb24 frame onto the output grid for one camera
 * row (the kit `warpAffine` with INTER_CUBIC and inverse map): an
 * output pixel samples the work frame at
 * `(x0 + ox / effScale) * work`, where `effScale` rescales the row
 * scale from the reference width the rows were planned at to this
 * output width. The warp is separable bicubic (horizontal pass to a
 * float intermediate, then vertical), matching the kit kernel and
 * its border rules; results round-to-nearest and clamp like OpenCV
 * saturation.
 *
 * @param options - Source frame, output size and row geometry.
 * @returns The warped output rgb24 frame.
 */
export function warpRgbFrame(options: WarpRgbFrameOptions): Uint8Array {
  const effScale = options.scale * (options.outputWidth / options.referenceWidth);
  const step = options.work / effScale;
  const xTaps = axisTaps(
    options.outputWidth,
    options.x0 * options.work,
    step,
    options.sourceWidth,
    options.border,
  );
  const yTaps = axisTaps(
    options.outputHeight,
    options.y0 * options.work,
    step,
    options.sourceHeight,
    options.border,
  );
  // Horizontal pass into a float intermediate at source height:
  // separable, so each pass needs only 4 taps per pixel.
  const intermediate = new Float32Array(options.outputWidth * options.sourceHeight * 3);
  for (let y = 0; y < options.sourceHeight; y += 1) {
    const srcRow = y * options.sourceWidth * 3;
    const dstRow = y * options.outputWidth * 3;
    for (let ox = 0; ox < options.outputWidth; ox += 1) {
      const at = ox * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let tap = 0; tap < 4; tap += 1) {
        const index = xTaps.indices[at + tap] ?? -1;
        if (index < 0) {
          continue;
        }
        const w = xTaps.weights[at + tap] ?? 0;
        const offset = srcRow + index * 3;
        r += w * (options.source[offset] ?? 0);
        g += w * (options.source[offset + 1] ?? 0);
        b += w * (options.source[offset + 2] ?? 0);
      }
      const outOffset = dstRow + ox * 3;
      intermediate[outOffset] = r;
      intermediate[outOffset + 1] = g;
      intermediate[outOffset + 2] = b;
    }
  }
  const out = new Uint8Array(options.outputWidth * options.outputHeight * 3);
  for (let oy = 0; oy < options.outputHeight; oy += 1) {
    const at = oy * 4;
    for (let ox = 0; ox < options.outputWidth; ox += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let tap = 0; tap < 4; tap += 1) {
        const index = yTaps.indices[at + tap] ?? -1;
        if (index < 0) {
          continue;
        }
        const w = yTaps.weights[at + tap] ?? 0;
        const offset = (index * options.outputWidth + ox) * 3;
        r += w * (intermediate[offset] ?? 0);
        g += w * (intermediate[offset + 1] ?? 0);
        b += w * (intermediate[offset + 2] ?? 0);
      }
      const outOffset = (oy * options.outputWidth + ox) * 3;
      out[outOffset] = Math.min(255, Math.max(0, Math.round(r)));
      out[outOffset + 1] = Math.min(255, Math.max(0, Math.round(g)));
      out[outOffset + 2] = Math.min(255, Math.max(0, Math.round(b)));
    }
  }
  return out;
}

/**
 * Options for {@link warpAlphaFrame}: one alpha-size gray frame and
 * one camera row's geometry.
 */
export interface WarpAlphaFrameOptions {
  /** Alpha-size gray source frame, row-major, 1 byte per pixel. */
  source: Uint8Array;
  /** Alpha frame width in pixels. */
  sourceWidth: number;
  /** Alpha frame height in pixels. */
  sourceHeight: number;
  /** Output width in pixels. */
  outputWidth: number;
  /** Output height in pixels. */
  outputHeight: number;
  /** Camera row window left edge, in source pixels. */
  x0: number;
  /** Camera row window top edge, in source pixels. */
  y0: number;
  /** Camera row scale (source to reference-output pixels). */
  scale: number;
  /** Alpha pixels per source pixel. */
  alphaScale: number;
  /** Output width the camera rows were planned at. */
  referenceWidth: number;
}

/**
 * Warps one alpha frame bilinearly onto the output grid with a black
 * border (the kit alpha warp: INTER_LINEAR, border constant 0).
 * Alpha coordinates are the row's source coordinates times
 * `alphaScale`, so a half-scale alpha samples at half the source
 * positions.
 *
 * @param options - Alpha frame, output size and row geometry.
 * @returns The warped alpha mask in 0..1 floats at output size.
 */
export function warpAlphaFrame(options: WarpAlphaFrameOptions): Float32Array {
  const effScale = options.scale * (options.outputWidth / options.referenceWidth);
  const step = options.alphaScale / effScale;
  const originX = options.x0 * options.alphaScale;
  const originY = options.y0 * options.alphaScale;
  const out = new Float32Array(options.outputWidth * options.outputHeight);
  for (let oy = 0; oy < options.outputHeight; oy += 1) {
    const srcY = originY + oy * step;
    const y0 = Math.floor(srcY);
    const fy = srcY - y0;
    for (let ox = 0; ox < options.outputWidth; ox += 1) {
      const srcX = originX + ox * step;
      const x0 = Math.floor(srcX);
      const fx = srcX - x0;
      let value = 0;
      for (const [yy, wy] of [
        [y0, 1 - fy],
        [y0 + 1, fy],
      ] as const) {
        if (yy < 0 || yy >= options.sourceHeight) {
          continue;
        }
        for (const [xx, wx] of [
          [x0, 1 - fx],
          [x0 + 1, fx],
        ] as const) {
          if (xx < 0 || xx >= options.sourceWidth) {
            continue;
          }
          value += wy * wx * (options.source[yy * options.sourceWidth + xx] ?? 0);
        }
      }
      out[oy * options.outputWidth + ox] = Math.min(1, Math.max(0, value / 255));
    }
  }
  return out;
}

/**
 * One sliding-window box blur direction (edge-replicated), the
 * building block of {@link blurAlphaMask}.
 *
 * @param source - Float mask.
 * @param width - Mask width in pixels.
 * @param height - Mask height in pixels.
 * @param radius - Box half-width in pixels.
 * @param horizontal - True to blur along rows, false along columns.
 * @returns The blurred mask at the same size.
 */
function boxBlurDirection(
  source: Float32Array,
  width: number,
  height: number,
  radius: number,
  horizontal: boolean,
): Float32Array {
  const out = new Float32Array(source.length);
  const count = 2 * radius + 1;
  const clampX = (x: number): number => Math.min(Math.max(x, 0), width - 1);
  const clampY = (y: number): number => Math.min(Math.max(y, 0), height - 1);
  if (horizontal) {
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      let sum = 0;
      for (let i = -radius; i <= radius; i += 1) {
        sum += source[row + clampX(i)] ?? 0;
      }
      for (let x = 0; x < width; x += 1) {
        out[row + x] = sum / count;
        sum -= source[row + clampX(x - radius)] ?? 0;
        sum += source[row + clampX(x + radius + 1)] ?? 0;
      }
    }
  } else {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let i = -radius; i <= radius; i += 1) {
        sum += source[clampY(i) * width + x] ?? 0;
      }
      for (let y = 0; y < height; y += 1) {
        out[y * width + x] = sum / count;
        sum -= source[clampY(y - radius) * width + x] ?? 0;
        sum += source[clampY(y + radius + 1) * width + x] ?? 0;
      }
    }
  }
  return out;
}

/**
 * Blurs a 0..1 alpha mask to the feather width (the kit
 * `GaussianBlur` at sigma = feather / 2). Three sliding box passes
 * approximate the Gaussian at variance radius^2 per pass with
 * radius = round(sigma), in linear time regardless of feather
 * width; the blend edge this feeds spans the feather, where the
 * box-triple and Gaussian curves agree to within a percent. Sigma
 * 0 (or negative) is the identity. Constant masks stay constant
 * and values stay inside 0..1 because every pass is an average of
 * edge-replicated neighbours.
 *
 * @param mask - Source mask in 0..1, row-major.
 * @param width - Mask width in pixels.
 * @param height - Mask height in pixels.
 * @param sigma - Gaussian sigma in pixels.
 * @returns The blurred mask at the same size.
 */
export function blurAlphaMask(
  mask: Float32Array,
  width: number,
  height: number,
  sigma: number,
): Float32Array {
  if (sigma <= 0) {
    return Float32Array.from(mask);
  }
  const radius = Math.max(1, Math.round(sigma));
  let current = mask;
  // Three box passes approximate one Gaussian pass (variance adds).
  for (let pass = 0; pass < 3; pass += 1) {
    current = boxBlurDirection(current, width, height, radius, true);
    current = boxBlurDirection(current, width, height, radius, false);
  }
  return current;
}

/**
 * Options for {@link applySplitGrade}.
 */
export interface ApplySplitGradeOptions {
  /** Warped rgb24 frame, row-major, 3 bytes per pixel. */
  frame: Uint8Array;
  /** Frame width in pixels. */
  width: number;
  /** Frame height in pixels. */
  height: number;
  /** Feathered person mask in 0..1 at frame size. */
  mask: Float32Array;
  /** Person S-curve gain (kit `person_contrast`); 1 is identity. */
  personContrast: number;
  /** Background saturation multiplier (kit `bg_saturation`); 1 keeps colour. */
  bgSaturation: number;
  /** Background exposure in stops (kit `bg_exposure_stops`), exponent / 2.2. */
  bgExposureStops: number;
}

/**
 * Applies the kit matte-split grade to one warped frame: the
 * person (mask 1) gets the S-curve contrast, the background
 * (mask 0) gets the saturation and exposure treatment, blended by
 * the feathered mask. The maths is the kit's term for term
 * (`s_curve`, luma-weighted desaturation, exposure `2^(stops/2.2)`),
 * including its rounding (`+0.5` then floor after scaling to
 * 0..255). Neutral values (contrast 1, saturation 1, exposure 0)
 * are the exact identity for any mask.
 *
 * @param options - Warped frame, mask and split-grade values.
 * @returns The graded rgb24 frame.
 */
export function applySplitGrade(options: ApplySplitGradeOptions): Uint8Array {
  const out = new Uint8Array(options.frame.length);
  const exposure = 2 ** (options.bgExposureStops / 2.2);
  const curveA = options.personContrast - 1;
  const pixelCount = options.width * options.height;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 3;
    const r = (options.frame[offset] ?? 0) / 255;
    const g = (options.frame[offset + 1] ?? 0) / 255;
    const b = (options.frame[offset + 2] ?? 0) / 255;
    // Person path: the kit S-curve, clipped to 0..1.
    const curve = (x: number): number => {
      const shaped = x + curveA * (x - 0.5) * (1 - (2 * x - 1) ** 2);
      return Math.min(1, Math.max(0, shaped));
    };
    // Background path: desaturate toward luma, then expose.
    const luma = r * 0.2126 + g * 0.7152 + b * 0.0722;
    const bgR = Math.min(1, Math.max(0, (luma + options.bgSaturation * (r - luma)) * exposure));
    const bgG = Math.min(1, Math.max(0, (luma + options.bgSaturation * (g - luma)) * exposure));
    const bgB = Math.min(1, Math.max(0, (luma + options.bgSaturation * (b - luma)) * exposure));
    const mask = Math.min(1, Math.max(0, options.mask[pixel] ?? 0));
    const blendedR = curve(r) * mask + bgR * (1 - mask);
    const blendedG = curve(g) * mask + bgG * (1 - mask);
    const blendedB = curve(b) * mask + bgB * (1 - mask);
    out[offset] = Math.min(255, Math.max(0, Math.floor(blendedR * 255 + 0.5)));
    out[offset + 1] = Math.min(255, Math.max(0, Math.floor(blendedG * 255 + 0.5)));
    out[offset + 2] = Math.min(255, Math.max(0, Math.floor(blendedB * 255 + 0.5)));
  }
  return out;
}

/**
 * Pull reader over one raw-frame pipe: yields exact-size frames in
 * decode order and pauses the pipe when more than two frames are
 * buffered, so a warp slower than the decoder cannot grow memory
 * without bound (constitution C9). Ending (EOF, stream error,
 * close, or `end()` from the abort path) makes `next()` resolve
 * null once the buffered frames are drained.
 */
class FramePipeReader {
  /** Buffered chunks not yet consumed, oldest first. */
  readonly #chunks: Buffer[] = [];
  /** Total buffered bytes across `#chunks`. */
  #buffered = 0;
  /** True when no more bytes will arrive. */
  #ended = false;
  /** Resolver of the one pending `next()` wait, if any. */
  #waiter: (() => void) | null = null;
  /** Exact frame size in bytes. */
  readonly #frameBytes: number;
  /** The pipe stream, paused when the buffer is full. */
  readonly #stream: Readable;

  /**
   * @param stream - Decoder stdout pipe.
   * @param frameBytes - Exact raw frame size in bytes.
   */
  constructor(stream: Readable, frameBytes: number) {
    this.#stream = stream;
    this.#frameBytes = frameBytes;
    stream.on('data', (chunk: Buffer) => {
      this.#chunks.push(chunk);
      this.#buffered += chunk.length;
      if (this.#buffered >= frameBytes * 2) {
        stream.pause();
      }
      this.#wake();
    });
    const finish = (): void => {
      this.#ended = true;
      this.#wake();
    };
    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', finish);
  }

  /**
   * Wakes the pending `next()` wait, if any.
   */
  #wake(): void {
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.();
  }

  /**
   * Ends the reader: `next()` resolves null after buffered frames
   * drain. Called on abort so a pending wait cannot hang.
   */
  end(): void {
    this.#ended = true;
    this.#wake();
  }

  /**
   * Takes the next exact-size frame, waiting for the pipe when no
   * complete frame is buffered yet.
   *
   * @returns The frame bytes, or null when the pipe ended short.
   */
  async next(): Promise<Uint8Array | null> {
    while (this.#buffered < this.#frameBytes && !this.#ended) {
      // A paused pipe withholds its EOF, so resume before waiting:
      // the data handler (or the end handler) wakes us either way.
      this.#stream.resume();
      await new Promise<void>((resolve) => {
        this.#waiter = resolve;
      });
    }
    if (this.#buffered < this.#frameBytes) {
      return null;
    }
    const frame = new Uint8Array(this.#frameBytes);
    let filled = 0;
    while (filled < this.#frameBytes) {
      const chunk = this.#chunks[0];
      if (chunk === undefined) {
        break;
      }
      const needed = this.#frameBytes - filled;
      if (chunk.length <= needed) {
        frame.set(chunk, filled);
        filled += chunk.length;
        this.#chunks.shift();
      } else {
        frame.set(chunk.subarray(0, needed), filled);
        filled += needed;
        this.#chunks[0] = chunk.subarray(needed);
      }
    }
    this.#buffered -= this.#frameBytes;
    this.#stream.resume();
    return frame;
  }
}

/**
 * One finished child outcome, kept as data so `execute` maps every
 * failure to its finding in one place.
 */
interface ChildOutcome {
  /** Exit code, or null when signalled. */
  code: number | null;
  /** Killing signal name, or null on a normal exit. */
  signal: string | null;
  /** Bounded stderr tail lines, oldest first. */
  stderrTail: string[];
}

/**
 * Reads the stdout pipe of one spawned ffmpeg child.
 *
 * @param child - Spawned child with piped stdio.
 * @param label - Child role for the failure message, such as `decoder`.
 * @returns The stdout readable stream.
 * @throws {CutroomError} CR-E2001 when the child has no stdout pipe.
 */
function pipeStdout(child: ChildProcess, label: string): Readable {
  const stdout = child.stdout;
  if (stdout === null) {
    throw processFailure(
      `The base ${label} process has no stdout pipe.`,
      'Re-run the base node; if it repeats, check the ffmpeg installation with cutroom doctor.',
      { reason: 'stdout-missing', process: label },
    );
  }
  return stdout;
}

/**
 * Spawns one capped ffmpeg child with piped stdio and collects its
 * stderr tail (bounded, last 200 lines like the media runner).
 *
 * @param executable - Capped executable from `buildCappedCommand`.
 * @param args - Arguments for the executable.
 * @param capMb - Memory cap forwarded to the capped command.
 * @param kind - Cap mechanism from `detectMemoryCapKind`.
 * @returns The child process and a promise of its outcome.
 */
function spawnCapped(
  executable: string,
  args: readonly string[],
  capMb: number,
  kind: Parameters<typeof buildCappedCommand>[3],
): { child: ChildProcess; outcome: Promise<ChildOutcome> } {
  const capped = buildCappedCommand(executable, [...args], capMb, kind);
  const child = spawn(capped.executable, capped.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const stderrTail: string[] = [];
  let buffer = '';
  child.stderr.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      stderrTail.push(buffer.slice(0, newline));
      if (stderrTail.length > 200) {
        stderrTail.shift();
      }
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  });
  const outcome = new Promise<ChildOutcome>((resolve) => {
    child.on('error', () => {
      resolve({ code: null, signal: null, stderrTail: [...stderrTail] });
    });
    child.on('close', (code, signal) => {
      if (buffer.length > 0) {
        stderrTail.push(buffer);
      }
      resolve({ code, signal, stderrTail: [...stderrTail] });
    });
  });
  return { child, outcome };
}

/**
 * Reads one JSON input document at the node boundary.
 *
 * @param path - Input asset path.
 * @param label - Document name for messages, such as `camera`.
 * @returns The parsed JSON value.
 * @throws {CutroomError} CR-E4303 when the file cannot be read;
 *   CR-E3503 when it is not valid JSON.
 */
async function readJsonDocument(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not read the ${label} file: ${path}.`,
        hint: `Check that the ${label} asset exists and is readable, then run again.`,
        location: { file: path },
        data: { path, label, reason: `${label}-unreadable` },
      }),
      { cause: error },
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw baseFailure(
      `The ${label} file is not valid JSON: ${path}.`,
      `Wire the ${label} asset this node reads, then run again.`,
      { path, label, reason: `${label}-invalid-json` },
    );
  }
}

/**
 * Creates the `base` node kind: decode the graded cut picture once
 * at the work share, warp every frame with its camera row, apply
 * the matte-split grade when an alpha is wired, and master-encode
 * exactly the camera row count of frames.
 *
 * @returns The base node kind.
 */
export function createBaseNode(): NodeKind<BaseParams, { base: 'video' }> {
  return {
    kind: 'base',
    version: BASE_NODE_VERSION,
    params: BaseParamsSchema,
    inputs: { video: 'video', camera: 'json' },
    // Optional alpha: the split grade applies only when a producer
    // wires a matte; without one the warp resamples graded footage.
    optionalInputs: { alpha: 'matte' },
    outputs: { base: 'video' },
    // One 4K decoder stream plus the warp buffers; heavy because a
    // full-reel decode and per-frame warp is shared-machine work.
    resources: { heavy: true, memoryMb: BASE_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<BaseParams>): Promise<{ base: Asset }> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The base node has no video input.',
          'Connect the graded cut video asset to the video input of the base node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const cameraInput = ctx.inputs.camera;
      if (cameraInput === undefined) {
        throw processFailure(
          'The base node has no camera input.',
          'Connect the camera.json asset from the camera node to the camera input of the base node.',
          { reason: 'missing-input', input: 'camera' },
        );
      }
      const alphaInput: Asset | undefined = ctx.inputs.alpha;
      const params = ctx.params;
      const rate: Rate = ctx.rate;
      const fpsFloat = rate.num / rate.den;
      if (Math.abs(params.format.fps - fpsFloat) > 1e-6) {
        throw baseFailure(
          `Base format fps ${String(params.format.fps)} does not match the run rate ${String(rate.num)}/${String(rate.den)}.`,
          'Set the base format fps to the timeline frame rate, or fix the run rate to the format fps.',
          { formatFps: params.format.fps, rate, reason: 'format-fps-mismatch' },
        );
      }
      const cameraResult = CameraDocumentSchema.safeParse(
        await readJsonDocument(cameraInput.path, 'camera'),
      );
      if (!cameraResult.success) {
        throw baseFailure(
          `Camera file does not match the camera.json shape: ${cameraInput.path}.`,
          'Wire the camera.json document the camera node wrote, then run again.',
          { path: cameraInput.path, reason: 'camera-invalid' },
        );
      }
      const document = cameraResult.data;
      validateBaseCameraRows(document);
      if (Math.abs(document.fps - fpsFloat) > 0.01) {
        throw baseFailure(
          `Camera rate ${String(document.fps)} fps does not match the base rate ${String(fpsFloat)} fps.`,
          'Re-run the camera node at the timeline frame rate.',
          { cameraFps: document.fps, expectedFps: fpsFloat, reason: 'camera-rate-mismatch' },
        );
      }

      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.width === null || probe.height === null) {
        throw baseFailure(
          `Input video has no readable picture size: ${video.path}.`,
          'Wire a video asset with a picture stream to the base video input.',
          { path: video.path, reason: 'video-size-missing' },
        );
      }
      // Display size: a rotated source decodes rotated (autorotate
      // is on), and the camera rows are planned in display pixels.
      const quarterTurn = Math.abs(probe.rotation % 180) > 1;
      const sourceWidth = quarterTurn ? probe.height : probe.width;
      const sourceHeight = quarterTurn ? probe.width : probe.height;
      const outputWidth = params.format.width;
      const outputHeight = params.format.height;
      // Every row window must fit the source picture (1 px slack
      // for the camera node's 2-decimal rounding): a landscape or
      // wrong-size input would warp the wrong pixels silently.
      for (const row of document.rows) {
        const effScale = row.scale * (outputWidth / params.cameraOutputWidth);
        const windowWidth = outputWidth / effScale;
        const windowHeight = outputHeight / effScale;
        if (windowWidth > sourceWidth + 1 || windowHeight > sourceHeight + 1) {
          throw baseFailure(
            `Camera row ${String(row.f)} windows ${String(Math.round(windowWidth))}x${String(Math.round(windowHeight))} source pixels, larger than the ${String(sourceWidth)}x${String(sourceHeight)} input.`,
            'Wire the source-size graded picture the camera rows were planned for (2160x3840 display size for the kit geometry).',
            {
              frame: row.f,
              windowWidth,
              windowHeight,
              sourceWidth,
              sourceHeight,
              reason: 'window-larger-than-source',
            },
          );
        }
      }
      const workWidth = Math.max(1, Math.round(sourceWidth * params.work));
      const workHeight = Math.max(1, Math.round(sourceHeight * params.work));
      const alphaWidth = Math.max(1, Math.round(sourceWidth * params.alphaScale));
      const alphaHeight = Math.max(1, Math.round(sourceHeight * params.alphaScale));
      const fourK = isFourKInput(sourceWidth, sourceHeight);

      const outputPath = join(ctx.tmpDir, 'out', 'base.mp4');
      const tempPath = tempSiblingPath(outputPath);
      await mkdir(dirname(outputPath), { recursive: true });

      const capKind = await detectMemoryCapKind();
      const decoder = spawnCapped(
        'ffmpeg',
        buildBaseDecodeArgs({
          inputPath: video.path,
          workWidth,
          workHeight,
          frameCount: document.frames,
          fourK,
        }),
        BASE_MEMORY_MB,
        capKind,
      );
      const alphaDecoder =
        alphaInput === undefined
          ? undefined
          : spawnCapped(
              'ffmpeg',
              buildBaseAlphaDecodeArgs(alphaInput.path, alphaWidth, alphaHeight, document.frames),
              BASE_MEMORY_MB,
              capKind,
            );
      const encoder = spawnCapped(
        'ffmpeg',
        buildBaseEncodeArgs({
          outputPath: tempPath,
          width: outputWidth,
          height: outputHeight,
          rate,
          fourK,
        }),
        BASE_MEMORY_MB,
        capKind,
      );

      const pictureReader = new FramePipeReader(
        pipeStdout(decoder.child, 'decoder'),
        workWidth * workHeight * 3,
      );
      const alphaReader =
        alphaDecoder === undefined
          ? undefined
          : new FramePipeReader(
              pipeStdout(alphaDecoder.child, 'alpha decoder'),
              alphaWidth * alphaHeight,
            );

      const children: ChildProcess[] = [decoder.child, encoder.child];
      if (alphaDecoder !== undefined) {
        children.push(alphaDecoder.child);
      }
      const stopAll = (): void => {
        pictureReader.end();
        alphaReader?.end();
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGTERM');
            // A capped wrapper can leave its scope child behind on
            // SIGTERM, so escalate to SIGKILL after a grace window
            // instead of letting the outcome wait forever.
            const timer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
              }
            }, 3000);
            timer.unref();
          }
        }
      };
      const onAbort = (): void => {
        stopAll();
      };
      if (!ctx.signal.aborted) {
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }

      let failure: unknown;
      let written = 0;
      try {
        let currentSegment = '';
        for (const row of document.rows) {
          if (ctx.signal.aborted) {
            throw processFailure(
              'Base render was aborted.',
              'Run the base render again to resume from the last good node output.',
              { reason: 'aborted' },
            );
          }
          const frame = await pictureReader.next();
          if (frame === null) {
            throw baseFailure(
              `Input video ended at frame ${String(written)} of ${String(document.frames)} camera rows.`,
              'Wire the full graded cut picture (one frame per camera row), then run again.',
              { frame: written, frames: document.frames, reason: 'short-decode' },
            );
          }
          let warped = warpRgbFrame({
            source: frame,
            sourceWidth: workWidth,
            sourceHeight: workHeight,
            outputWidth,
            outputHeight,
            x0: row.x0,
            y0: row.y0,
            scale: row.scale,
            work: params.work,
            referenceWidth: params.cameraOutputWidth,
            border: row.layout === 'S' ? 'constant' : 'replicate',
          });
          if (alphaReader !== undefined) {
            const alphaFrame = await alphaReader.next();
            if (alphaFrame === null) {
              throw baseFailure(
                `Alpha video ended at frame ${String(written)} of ${String(document.frames)} camera rows.`,
                'Wire the alpha with one frame per camera row, then run again.',
                { frame: written, frames: document.frames, reason: 'short-alpha-decode' },
              );
            }
            const warpedAlpha = blurAlphaMask(
              warpAlphaFrame({
                source: alphaFrame,
                sourceWidth: alphaWidth,
                sourceHeight: alphaHeight,
                outputWidth,
                outputHeight,
                x0: row.x0,
                y0: row.y0,
                scale: row.scale,
                alphaScale: params.alphaScale,
                referenceWidth: params.cameraOutputWidth,
              }),
              outputWidth,
              outputHeight,
              params.bgFeatherPx / 2,
            );
            warped = applySplitGrade({
              frame: warped,
              width: outputWidth,
              height: outputHeight,
              mask: warpedAlpha,
              personContrast: params.personContrast,
              bgSaturation: params.bgSaturation,
              bgExposureStops: params.bgExposureStops,
            });
          }
          const stdin = encoder.child.stdin;
          if (stdin === null) {
            throw processFailure(
              'Base encoder stdin is not available.',
              'Re-run the base node; if it repeats, check the ffmpeg installation with cutroom doctor.',
              { reason: 'encoder-stdin-missing' },
            );
          }
          if (!stdin.write(Buffer.from(warped))) {
            await new Promise<void>((resolve) => {
              stdin.once('drain', resolve);
            });
          }
          written += 1;
          if (row.seg !== currentSegment) {
            currentSegment = row.seg;
            ctx.log.info(
              `Base: segment ${row.seg} (frames ${String(row.f)} of ${String(document.frames)}).`,
            );
          } else if (written % 300 === 0) {
            ctx.log.info(`Base: ${String(written)} of ${String(document.frames)} frames warped.`);
          }
        }
      } catch (error) {
        failure = error;
      } finally {
        ctx.signal.removeEventListener('abort', onAbort);
      }

      if (failure !== undefined) {
        stopAll();
        // Let the children die before reporting, so no pipe outlives us.
        await Promise.allSettled([
          decoder.outcome,
          encoder.outcome,
          ...(alphaDecoder === undefined ? [] : [alphaDecoder.outcome]),
        ]);
        if (failure instanceof CutroomError) {
          throw failure;
        }
        throw new CutroomError(
          finding('CR-E3503', {
            message: 'The base render failed unexpectedly.',
            hint: 'Re-run the base node; if it repeats, run with --debug and report what you ran.',
            data: { reason: 'unexpected-failure' },
          }),
          { cause: failure },
        );
      }

      encoder.child.stdin?.end();
      const [decodeOutcome, encodeOutcome, alphaOutcome] = await Promise.all([
        decoder.outcome,
        encoder.outcome,
        alphaDecoder?.outcome ?? Promise.resolve<ChildOutcome | null>(null),
      ]);
      if (ctx.signal.aborted) {
        throw processFailure(
          'Base render was aborted.',
          'Run the base render again to resume from the last good node output.',
          { reason: 'aborted' },
        );
      }
      if (decodeOutcome.code !== 0) {
        throw processFailure(
          `Base decode failed (exit ${String(decodeOutcome.code)}): ${decodeOutcome.stderrTail.slice(-3).join(' | ')}.`,
          'Check the input video decodes cleanly, for example with cutroom doctor.',
          { reason: 'decode-failed', stderrTail: decodeOutcome.stderrTail.slice(-5) },
        );
      }
      if (alphaOutcome !== null && alphaOutcome.code !== 0) {
        throw processFailure(
          `Base alpha decode failed (exit ${String(alphaOutcome.code)}): ${alphaOutcome.stderrTail.slice(-3).join(' | ')}.`,
          'Check the alpha video decodes cleanly, for example with cutroom doctor.',
          { reason: 'alpha-decode-failed', stderrTail: alphaOutcome.stderrTail.slice(-5) },
        );
      }
      if (encodeOutcome.code !== 0) {
        throw processFailure(
          `Base encode failed (exit ${String(encodeOutcome.code)}): ${encodeOutcome.stderrTail.slice(-3).join(' | ')}.`,
          'Check the base output folder is writable and ffmpeg is installed (cutroom doctor).',
          { reason: 'encode-failed', stderrTail: encodeOutcome.stderrTail.slice(-5) },
        );
      }

      await rename(tempPath, outputPath);
      const { sha256, bytes } = await hashFileSha256(outputPath);
      const base: Asset = {
        key: sha256,
        type: 'video',
        path: outputPath,
        sha256,
        bytes,
        producedBy: {
          node: 'base',
          kind: 'base',
          kindVersion: BASE_NODE_VERSION,
          inputs: [
            video.key,
            cameraInput.key,
            ...(alphaInput === undefined ? [] : [alphaInput.key]),
          ],
        },
      };
      ctx.log.info(
        `Base: ${String(written)} frames at ${String(outputWidth)}x${String(outputHeight)} (sha ${sha256.slice(0, 12)}).`,
      );
      return { base };
    },
  };
}

/**
 * The `base` node kind with the real capped media spawns: the
 * shared instance planners and executors register.
 */
export const baseNode: NodeKind<BaseParams, { base: 'video' }> = createBaseNode();
