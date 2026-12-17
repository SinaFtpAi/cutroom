import { CutroomError, finding } from '@cutroom/core';
import type { Rate } from '@cutroom/core';
import { z } from 'zod';
import type { CameraDocument } from './camera.js';
import { X264_PRESET_NAMES } from './encode.js';
import type { X264PresetName } from './encode.js';

/**
 * Memory cap for the picture decoder child, in megabytes. The
 * 2048 MB per-child cap is the value the reel 15 real check shipped
 * and measured at (a 4K decode area-scaled to the work share);
 * no smaller per-child measurement exists, so the cap stays and
 * the declared total below rises to the sum instead.
 */
export const BASE_DECODER_MEMORY_MB = 2048;

/**
 * Memory cap for the alpha decoder child, in megabytes: the same
 * measured 2048 MB per-child cap as the picture decoder, because
 * a full-size (alphaScale 1) alpha is a second concurrent decode
 * of the same class.
 */
export const BASE_ALPHA_DECODER_MEMORY_MB = 2048;

/**
 * Memory cap for the encoder child, in megabytes: the same
 * measured 2048 MB per-child cap, for the libx264 master encode
 * at the output size.
 */
export const BASE_ENCODER_MEMORY_MB = 2048;

/**
 * Declared memory for one base run, in megabytes: exactly the
 * sum of the three concurrent child caps (picture decoder, alpha
 * decoder, encoder), so executor memory admission (constitution
 * C9) reserves every capped child instead of one child counted
 * three times under a smaller declaration. The declaration is
 * the worst case with an alpha wired; without one only two
 * children run, but the static declaration cannot know the
 * wiring. The machine heavy lock is declared because a 4K
 * decode plus a per-frame warp is heavy shared-machine work.
 */
export const BASE_MEMORY_MB =
  BASE_DECODER_MEMORY_MB + BASE_ALPHA_DECODER_MEMORY_MB + BASE_ENCODER_MEMORY_MB;

/** Version of this node kind; bumped when its output can change. */
export const BASE_NODE_VERSION = '1' as const;

/**
 * x264 CRF of a final base encode: the media master preset's
 * near-lossless quality (`packages/media/src/encode.ts`), because
 * matte and camera steps read this picture before the delivery
 * encode.
 */
export const BASE_FINAL_CRF = 12;

/**
 * x264 CRF of a draft base encode: the profile draft CRF, legible
 * at proxy scale for previews (see `packages/nodes/src/encode.ts`).
 */
export const BASE_DRAFT_CRF = 23;

/** even output dimension check (yuv420p subsampling needs even sizes). */
export const EvenPositiveIntSchema = z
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
 * in output pixels (the kit blurs with sigma = feather / 2). The
 * render profile fields (`profile`, `width`, `height`,
 * `encodePreset`) size the output and choose the x264 speed; a
 * target size pair is refused half-given, since one side alone
 * would stretch the base picture.
 */
export const BaseParamsSchemaRaw = z
  .strictObject({
    format: z
      .strictObject({
        width: EvenPositiveIntSchema,
        height: EvenPositiveIntSchema,
        fps: z.number().positive(),
      })
      .optional()
      .describe('Timeline format; omit for a profile-only encode of the wired video.'),
    profile: z
      .enum(['draft', 'final'])
      .default('final')
      .describe('Render profile: draft at proxy scale, or final at the preset size.'),
    width: z.number().int().positive().optional().describe('Target width in pixels.'),
    height: z.number().int().positive().optional().describe('Target height in pixels.'),
    encodePreset: z
      .enum(X264_PRESET_NAMES)
      .optional()
      .describe('x264 encode preset overriding the profile default.'),
    work: z.number().positive().max(1).default(0.6),
    alphaScale: z.number().positive().default(0.5),
    cameraOutputWidth: z.number().int().positive().default(1080),
    personContrast: z.number().positive().default(1),
    bgSaturation: z.number().nonnegative().default(1),
    bgExposureStops: z.number().default(0),
    bgFeatherPx: z.number().nonnegative().default(0),
  })
  .refine((params) => (params.width === undefined) === (params.height === undefined), {
    error: 'Profile target size needs both width and height, or neither; pass both or omit both.',
    path: ['width'],
  });

/**
 * Parsed params of the `base` node kind. The camera-row form carries
 * its timeline `format`; a profile-only encode omits it at runtime
 * (the schema accepts both forms), while callers that read the
 * camera format keep the non-optional field type.
 */
export type BaseParams = z.infer<typeof BaseParamsSchemaRaw> & {
  format: NonNullable<z.infer<typeof BaseParamsSchemaRaw>['format']>;
};

/**
 * Params of the `base` node kind.
 */
export const BaseParamsSchema = BaseParamsSchemaRaw as unknown as z.ZodType<BaseParams>;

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
 * Options for {@link buildBaseAlphaDecodeArgs}.
 */
export interface BuildBaseAlphaDecodeArgsOptions {
  /** Alpha video path. */
  inputPath: string;
  /** Alpha width in pixels the decode must produce. */
  alphaWidth: number;
  /** Alpha height in pixels the decode must produce. */
  alphaHeight: number;
  /** Exact frame count to decode (the camera row count). */
  frameCount: number;
  /**
   * True for a 4K-class alpha (its probed display size): caps
   * decoder threads at 2 (constitution C9), so the alpha never
   * runs as a second uncapped concurrent 4K decode beside the
   * picture decoder the `decoders4k: 1` declaration covers.
   */
  fourK?: boolean | undefined;
}

/**
 * Builds the ffmpeg arguments that decode the wired alpha to gray
 * raw frames at the alpha size, frame-capped like the picture.
 *
 * @param options - Alpha path, alpha size, frame cap and 4K flag.
 * @returns ffmpeg arguments in spawn order, ending in `-` (the pipe).
 */
export function buildBaseAlphaDecodeArgs(options: BuildBaseAlphaDecodeArgsOptions): string[] {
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
    `scale=${String(options.alphaWidth)}:${String(options.alphaHeight)}:flags=area,format=gray`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'gray',
    '-',
  );
  return args;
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
  /** x264 encode preset; defaults to `medium` (the master encode habit). */
  encodePreset?: X264PresetName | undefined;
  /** x264 constant rate factor; defaults to 12 (near-lossless master). */
  crf?: number | undefined;
}

/**
 * Builds the ffmpeg arguments for the master encode: raw rgb24 on
 * stdin becomes libx264 (CRF 12 and `medium` by default, the media
 * master preset; the render profile overrides them for draft) yuv420p
 * with dense keyframes (one GOP per second of timeline), bt709 tv
 * tags and faststart, mirroring the kit encoder at the timeline
 * rate instead of its hard-coded 30.
 *
 * @param options - Output path, size, rate, 4K flag and encode overrides.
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
    options.encodePreset ?? 'medium',
    '-crf',
    String(options.crf ?? BASE_FINAL_CRF),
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
export function baseFailure(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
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
