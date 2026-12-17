import { CutwrightError, finding } from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';
import { z } from 'zod';

/**
 * Memory cap for one overlay run, in megabytes: decoding one 4K stream
 * (constitution C9, held via `decoders4k: 1`) and re-encoding the full
 * frame at source size, with the looped card composited over it, must
 * fit inside it.
 */
export const OVERLAY_MEMORY_MB = 2048;

/**
 * Default border colour when a border width is set: white reads clearly
 * against story footage, and presets override it when a card wants
 * another ring colour.
 */
export const OVERLAY_DEFAULT_BORDER_COLOR = 'white';

/**
 * Default scrim opacity: a half-dark backing separates the card from
 * busy footage while keeping the scene behind it readable.
 */
export const OVERLAY_SCRIM_DEFAULT_OPACITY = 0.45;

/**
 * x264 CRF of the overlay output: this file is an intermediate the final
 * encode re-encodes (task P3.08), so it is encoded near-losslessly at
 * the same level the ingest concat uses, never at a delivery CRF.
 */
export const OVERLAY_VIDEO_CRF = 12;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
export const OVERLAY_NODE_VERSION = '2' as const;

/**
 * Params of the `overlay` node kind. Timing is required and in frames
 * (`endFrame` exclusive); everything else is optional dressing around
 * the card: a source crop, a lanczos target size, a border ring, the
 * pixel position of the bordered card's top-left corner, alpha fades,
 * and the scrim (absent means off).
 */
export const OverlayParamsSchema = z.strictObject({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
  crop: z
    .strictObject({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      x: z.number().int().nonnegative().default(0),
      y: z.number().int().nonnegative().default(0),
    })
    .optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  borderWidth: z.number().int().nonnegative().default(0),
  borderColor: z.string().default(OVERLAY_DEFAULT_BORDER_COLOR),
  x: z.number().int().nonnegative().default(0),
  y: z.number().int().nonnegative().default(0),
  fadeInFrames: z.number().int().nonnegative().default(0),
  fadeOutFrames: z.number().int().nonnegative().default(0),
  scrim: z
    .strictObject({
      color: z.string().default('black'),
      opacity: z.number().min(0).max(1).default(OVERLAY_SCRIM_DEFAULT_OPACITY),
      padding: z.number().int().nonnegative().default(0),
    })
    .optional(),
});

/**
 * Parsed params of the `overlay` node kind.
 */
export type OverlayParams = z.infer<typeof OverlayParamsSchema>;

/**
 * Options for {@link buildOverlayArgs}.
 */
export interface BuildOverlayArgsOptions {
  /** Video file the card is composited over. */
  videoPath: string;
  /** Card image file (any still picture format ffmpeg can loop). */
  cardPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Parsed overlay params. */
  params: OverlayParams;
  /** Displayed video width in pixels. */
  videoWidth: number;
  /** Displayed video height in pixels. */
  videoHeight: number;
  /** Displayed card width in pixels, before any crop. */
  cardWidth: number;
  /** Displayed card height in pixels, before any crop. */
  cardHeight: number;
  /** Exact number of frames the output must contain (the video count). */
  frameCount: Frame;
  /** Timeline frame rate; sets the card loop rate and the `-t` value. */
  frameRate: Rate;
  /** True when the video carries an audio stream to copy through. */
  hasAudio: boolean;
  /** Coded source width in pixels, or null when unknown (4K rule). */
  inputWidth: number | null;
  /** Coded source height in pixels, or null when unknown (4K rule). */
  inputHeight: number | null;
}

/**
 * Builds a registered error for one overlay failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
export function overlayFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Throws CR-E3003 unless a value is a positive whole number. The zod
 * schema enforces this for parsed params; the builder re-checks because
 * it is also called directly by tests and future compiler code.
 *
 * @param value - Value to check.
 * @param label - Argument name for error messages.
 * @param hint - Fix instruction for the finding.
 */
export function requirePositiveInteger(value: number, label: string, hint: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw overlayFailure(
      'CR-E3003',
      `${label} must be a positive whole number; got ${String(value)}.`,
      hint,
      { label, value },
    );
  }
}

/**
 * Throws CR-E3003 unless a value is a non-negative whole number.
 *
 * @param value - Value to check.
 * @param label - Argument name for error messages.
 * @param hint - Fix instruction for the finding.
 */
export function requireNonNegativeInteger(value: number, label: string, hint: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw overlayFailure(
      'CR-E3003',
      `${label} must be a whole number of 0 or more; got ${String(value)}.`,
      hint,
      { label, value },
    );
  }
}

/**
 * Colour tokens this node writes verbatim into filter text: an ffmpeg
 * colour name, a `0xRRGGBB` value, or a `#RRGGBB` value. Anything else
 * could split the filtergraph, so it is refused where it is built.
 */
export const COLOR_TOKEN_PATTERN = /^[A-Za-z0-9#_]+$/;

/**
 * Throws CR-E3003 unless a colour is one plain ffmpeg colour token.
 *
 * @param color - Colour value to check.
 * @param label - Argument name for error messages.
 */
export function requireColorToken(color: string, label: string): void {
  if (!COLOR_TOKEN_PATTERN.test(color)) {
    throw overlayFailure(
      'CR-E3003',
      `${label} must be a plain colour such as white, black or 0xFF0000; got ${color}.`,
      'Pass a colour name or a 0xRRGGBB value.',
      { label, color },
    );
  }
}

/**
 * The on-screen size of the scaled card, before its border ring: an
 * explicit width and height win together, a single dimension keeps the
 * cropped card's aspect ratio, and no dimension keeps the cropped size.
 * Exported as the test seam for the aspect rule.
 *
 * @param params - Overlay params carrying the optional target size.
 * @param croppedWidth - Card width after the crop, in pixels.
 * @param croppedHeight - Card height after the crop, in pixels.
 * @returns The scaled card size in pixels.
 * @throws {CutwrightError} CR-E3003 when a given dimension is not positive.
 */
export function scaledCardSize(
  params: OverlayParams,
  croppedWidth: number,
  croppedHeight: number,
): { width: number; height: number } {
  if (params.width !== undefined) {
    requirePositiveInteger(params.width, 'Overlay scale width', 'Pass a card width such as 800.');
  }
  if (params.height !== undefined) {
    requirePositiveInteger(
      params.height,
      'Overlay scale height',
      'Pass a card height such as 450.',
    );
  }
  if (params.width !== undefined && params.height !== undefined) {
    return { width: params.width, height: params.height };
  }
  if (params.width !== undefined) {
    const height = Math.max(1, Math.round((params.width * croppedHeight) / croppedWidth));
    return { width: params.width, height };
  }
  if (params.height !== undefined) {
    const width = Math.max(1, Math.round((params.height * croppedWidth) / croppedHeight));
    return { width, height: params.height };
  }
  return { width: croppedWidth, height: croppedHeight };
}

/**
 * The scrim rectangle in video pixels, or null when there is no scrim
 * (no scrim params, or a fully transparent one). The rectangle is the
 * bordered card grown by the scrim padding on every side, clamped to
 * the video frame so a card at the edge cannot push it off-screen.
 *
 * @param params - Overlay params carrying the optional scrim.
 * @param cardX - Bordered card left edge in the video, in pixels.
 * @param cardY - Bordered card top edge in the video, in pixels.
 * @param finalWidth - Bordered card width in pixels.
 * @param finalHeight - Bordered card height in pixels.
 * @param videoWidth - Video width in pixels.
 * @param videoHeight - Video height in pixels.
 * @returns The clamped scrim rectangle, or null when no scrim shows.
 */
export function scrimRectangle(
  params: OverlayParams,
  cardX: number,
  cardY: number,
  finalWidth: number,
  finalHeight: number,
  videoWidth: number,
  videoHeight: number,
): { x: number; y: number; width: number; height: number } | null {
  if (params.scrim === undefined || params.scrim.opacity === 0) {
    return null;
  }
  const padding = params.scrim.padding;
  const left = Math.max(0, cardX - padding);
  const top = Math.max(0, cardY - padding);
  const right = Math.min(videoWidth, cardX + finalWidth + padding);
  const bottom = Math.min(videoHeight, cardY + finalHeight + padding);
  return { x: left, y: top, width: right - left, height: bottom - top };
}
