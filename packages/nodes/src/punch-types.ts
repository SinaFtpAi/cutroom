import { CutroomError, finding } from '@cutroom/core';
import type { Frame, Rate } from '@cutroom/core';
import { z } from 'zod';

/**
 * Memory cap for one punch run, in megabytes: decoding one 4K stream
 * (constitution C9, held via `decoders4k: 1`), splitting it across the
 * shot branches and re-encoding the output must fit inside it.
 */
export const PUNCH_MEMORY_MB = 2048;

/**
 * Default preset unsharp of the punch node: the Demo2 story form
 * `unsharp=5:5:0.45:5:5:0.0` its build.py runs after the lanczos scale
 * (task P3.02), with the trailing zero written as `0`, which ffmpeg
 * reads identically.
 */
export const PUNCH_DEFAULT_UNSHARP = {
  lumaMatrixX: 5,
  lumaMatrixY: 5,
  lumaAmount: 0.45,
  chromaMatrixX: 5,
  chromaMatrixY: 5,
  chromaAmount: 0,
} as const;

/**
 * x264 CRF of the punch output: this file is an intermediate the final
 * encode re-encodes, so it is encoded near-losslessly at the level the
 * overlay node uses, never at a delivery CRF.
 */
export const PUNCH_VIDEO_CRF = 12;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
export const PUNCH_NODE_VERSION = '3' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
export const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Odd matrix size check for one unsharp matrix field: ffmpeg accepts
 * odd sizes from 3 to 23, matching the media filter builder's range.
 */
export const UnsharpMatrixSchema = z
  .number()
  .int()
  .min(3)
  .max(23)
  .refine((value) => value % 2 === 1, { error: 'must be an odd whole number' });

/** One unsharp strength in ffmpeg's own -2 to 5 amount range. */
export const UnsharpAmountSchema = z.number().min(-2).max(5);

/**
 * Preset `unsharp` settings of the punch node. Every field is optional
 * so a preset may override only the strength it cares about; the media
 * `unsharp` builder supplies the matrix defaults. When the whole
 * object is absent, the params default spells the build.py values.
 */
export const PunchUnsharpSchema = z.strictObject({
  lumaMatrixX: UnsharpMatrixSchema.optional(),
  lumaMatrixY: UnsharpMatrixSchema.optional(),
  lumaAmount: UnsharpAmountSchema.optional(),
  chromaMatrixX: UnsharpMatrixSchema.optional(),
  chromaMatrixY: UnsharpMatrixSchema.optional(),
  chromaAmount: UnsharpAmountSchema.optional(),
});

/**
 * Parsed preset unsharp settings of the punch node.
 */
export type PunchUnsharpParams = z.infer<typeof PunchUnsharpSchema>;

/**
 * Where a shot's crop window centres: the literal `centre`, the literal
 * `head` (only when a head track input exists), or a `manual` point as
 * shares of the source width (`x_share`) and height (`y_share`).
 */
export const PunchAnchorSchema = z.union([
  z.literal('centre'),
  z.literal('head'),
  z.strictObject({
    manual: z.strictObject({
      x_share: z.number().min(0).max(1),
      y_share: z.number().min(0).max(1),
    }),
  }),
]);

/**
 * Parsed shot anchor of the punch node.
 */
export type PunchAnchor = z.infer<typeof PunchAnchorSchema>;

/**
 * Params of one shot of the `punch` node: the frame span it covers in
 * the input video (`endFrame` exclusive), its zoom (1 keeps the whole
 * frame, above 1 crops in), and its anchor. Zoom and anchor default to
 * the unpunched centre framing.
 */
export const PunchShotParamsSchema = z.strictObject({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
  zoom: z.number().positive().default(1),
  anchor: PunchAnchorSchema.default('centre'),
});

/**
 * Parsed params of one punch shot.
 */
export type PunchShotParams = z.infer<typeof PunchShotParamsSchema>;

/**
 * One declared camera shot of the blueprint the compiler emits: the
 * segment it belongs to and its start frame in SOURCE time, plus its
 * zoom. With the measured timeline wired, the node derives timeline
 * shots from this blueprint ({@link derivePunchShotsFromTimeline});
 * it is never a timeline span itself, because measured segment edges
 * move every span boundary.
 */
export const PunchDeclaredShotSchema = z.strictObject({
  segmentId: z.string().min(1),
  startFrame: z.number().int().nonnegative(),
  zoom: z.number().positive().default(1),
});

/**
 * Parsed params of one declared punch shot.
 */
export type PunchDeclaredShotParams = z.infer<typeof PunchDeclaredShotSchema>;

/**
 * Params of the `punch` node kind: the timeline rate (falling back to
 * the node context rate when omitted), the output size and pixel
 * format, the preset unsharp, and either the shots tiling the input
 * video (direct callers) or the declared-shot blueprint the measured
 * timeline derives shots from (compiled runs).
 */
export const PunchParamsSchema = z
  .strictObject({
    rate: RateSchema.optional(),
    outputWidth: z.number().int().positive().default(1080),
    outputHeight: z.number().int().positive().default(1920),
    pixelFormat: z.string().min(1).default('yuv420p'),
    unsharp: PunchUnsharpSchema.default({ ...PUNCH_DEFAULT_UNSHARP }),
    shots: z.array(PunchShotParamsSchema).min(1).optional(),
    declaredShots: z.array(PunchDeclaredShotSchema).optional(),
  })
  .refine((params) => params.shots !== undefined || (params.declaredShots?.length ?? 0) > 0, {
    error: 'Punch params need shots or a non-empty declaredShots blueprint.',
    path: ['shots'],
  });

/**
 * Parsed params of the `punch` node kind.
 */
export type PunchParams = z.infer<typeof PunchParamsSchema>;

/**
 * One per-frame entry of a head track document: the head centre of one
 * frame as shares of the source width (`x_share`) and height
 * (`y_share`).
 */
export const PunchHeadTrackFrameSchema = z.strictObject({
  frame: z.number().int().nonnegative(),
  x_share: z.number().min(0).max(1),
  y_share: z.number().min(0).max(1),
});

/**
 * Parsed head track frame entry.
 */
export type PunchHeadTrackFrame = z.infer<typeof PunchHeadTrackFrameSchema>;

/**
 * The head track document the `punch` node reads from its `headTrack`
 * JSON input: version 1, with one entry per tracked frame. The port is
 * always wired (a dummy json asset stands in when no shot anchors on
 * the head); this document is read only when a shot actually does.
 */
export const PunchHeadTrackSchema = z.strictObject({
  version: z.literal(1),
  frames: z.array(PunchHeadTrackFrameSchema).min(1),
});

/**
 * Parsed head track document consumed by a head anchor.
 */
export type PunchHeadTrack = z.infer<typeof PunchHeadTrackSchema>;

/**
 * Options for {@link punchCropRectangle}.
 */
export interface PunchCropRectangleOptions {
  /** Full-resolution source width in pixels. */
  sourceWidth: number;
  /** Full-resolution source height in pixels. */
  sourceHeight: number;
  /** Shot zoom; 1 keeps the whole frame, above 1 crops in. */
  zoom: number;
  /** Anchor point as a share of the source width, 0 to 1. */
  anchorXShare: number;
  /** Anchor point as a share of the source height, 0 to 1. */
  anchorYShare: number;
  /**
   * Output width in pixels; with `outputHeight`, the crop fits the
   * output aspect around the anchor instead of stretching (finding
   * 6). Both or neither.
   */
  outputWidth?: number | undefined;
  /** Output height in pixels; see {@link PunchCropRectangleOptions.outputWidth}. */
  outputHeight?: number | undefined;
  /** Source sample aspect ratio; square pixels when omitted. */
  sourceSar?: Rate | undefined;
}

/**
 * One crop rectangle in source pixels: the window size and its
 * top-left corner inside the source frame.
 */
export interface PunchCropRectangle {
  /** Crop width in pixels. */
  width: number;
  /** Crop height in pixels. */
  height: number;
  /** Left edge of the crop inside the source frame, in pixels. */
  x: number;
  /** Top edge of the crop inside the source frame, in pixels. */
  y: number;
}

/**
 * Options for {@link buildPunchArgs}.
 */
export interface BuildPunchArgsOptions {
  /** Source media file to punch (probed before anything is spawned). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed punch params. */
  params: PunchParams;
  /** Displayed source width in pixels (the crop sees this size). */
  sourceWidth: number;
  /** Displayed source height in pixels. */
  sourceHeight: number;
  /** Exact number of frames the output must contain (the source count). */
  frameCount: Frame;
  /** Timeline frame rate; sets `setpts`, `fps` and the `-t` value. */
  frameRate: Rate;
  /** True when the source carries an audio stream to copy through. */
  hasAudio: boolean;
  /** Coded source width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded source height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
  /** Parsed head track document, required by any `head` anchor. */
  headTrack?: PunchHeadTrack | undefined;
  /**
   * Probed source sample aspect ratio; the output-aspect crop reads
   * displayed pixels through it (finding 6). Square when omitted.
   */
  sourceSar?: Rate | undefined;
}

/**
 * Builds a registered error for one punch failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
export function punchFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}
