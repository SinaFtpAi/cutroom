import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding, frameToSeconds } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutroom/core';
import {
  crop as cropFilter,
  fade,
  format as pixelFormat,
  fps,
  isFourKInput,
  overlay as overlayFilter,
  pad,
  probeMedia,
  run,
  scale,
  setptsForRate,
} from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The `overlay` node kind (task P3.07): one image card composited over a
 * video. The card is cropped (in source pixels, before scaling), scaled
 * with lanczos, optionally ringed with a border (a `pad` of the border
 * colour around the scaled card), and placed at an explicit pixel
 * position. Visibility is timed in frames: the card shows on frames
 * `startFrame` to `endFrame - 1` and nowhere else, with optional alpha
 * fade-in and fade-out frame counts inside that window. An optional
 * scrim (off by default, per Sina's v3 decision) darkens a padded
 * rectangle behind the card for the same window; it does not fade.
 *
 * Timing uses the frame number (`between(n,...)`) rather than seconds so
 * the window is exact at any rate, as constitution C3 requires, and the
 * end frame is exclusive, the timeline convention used across Cutroom
 * (a shot ending at frame 45 is not on frame 45). The card input is
 * looped at the timeline rate and re-timed with `setpts`, so card frame
 * numbers line up with video frame numbers. The output is an
 * intermediate encode: the source audio is copied untouched and the
 * picture is encoded at a high-quality CRF the later final encode
 * replaces. Like every node, it writes its output under `ctx.tmpDir`
 * and returns that path; the executor publishes it into the store.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe both inputs, composite, verify
 * the output and stamp its asset in one dispatch (the same shape as the
 * other node kinds in this package).
 */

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
const OVERLAY_DEFAULT_BORDER_COLOR = 'white';

/**
 * Default scrim opacity: a half-dark backing separates the card from
 * busy footage while keeping the scene behind it readable.
 */
const OVERLAY_SCRIM_DEFAULT_OPACITY = 0.45;

/**
 * x264 CRF of the overlay output: this file is an intermediate the final
 * encode re-encodes (task P3.08), so it is encoded near-losslessly at
 * the same level the ingest concat uses, never at a delivery CRF.
 */
const OVERLAY_VIDEO_CRF = 12;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const OVERLAY_NODE_VERSION = '2' as const;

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
function overlayFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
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
function requirePositiveInteger(value: number, label: string, hint: string): void {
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
function requireNonNegativeInteger(value: number, label: string, hint: string): void {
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
const COLOR_TOKEN_PATTERN = /^[A-Za-z0-9#_]+$/;

/**
 * Throws CR-E3003 unless a colour is one plain ffmpeg colour token.
 *
 * @param color - Colour value to check.
 * @param label - Argument name for error messages.
 */
function requireColorToken(color: string, label: string): void {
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
 * @throws {CutroomError} CR-E3003 when a given dimension is not positive.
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
function scrimRectangle(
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

/**
 * Options for {@link buildCardPrepareArgs}.
 */
export interface BuildCardPrepareArgsOptions {
  /** Card image file to decode and resize on its own. */
  cardPath: string;
  /** Prepared PNG path (the temp sibling when called from the node). */
  outputPath: string;
  /** Parsed overlay params carrying the crop and target size. */
  params: OverlayParams;
  /** Displayed card width in pixels, before any crop. */
  cardWidth: number;
  /** Displayed card height in pixels, before any crop. */
  cardHeight: number;
}

/**
 * Builds ffmpeg arguments for the separate card preparation step
 * (finding 2): decode the card alone, crop (in source pixels) and
 * lanczos-scale it to its on-screen size, and write one PNG frame.
 * The composite then loops this prepared image, so a 4K card over a
 * 4K base costs one 4K decoder at a time (constitution C9) instead
 * of two in one pass. Pure: the same options give the same arguments.
 *
 * @param options - Card path, output, params and probed card size.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 when a card size is not positive or
 *   the crop leaves the card (the same geometry rules the composite
 *   builder enforces).
 */
export function buildCardPrepareArgs(options: BuildCardPrepareArgsOptions): string[] {
  requirePositiveInteger(
    options.cardWidth,
    'Card width',
    'Probe the card image again for its size.',
  );
  requirePositiveInteger(
    options.cardHeight,
    'Card height',
    'Probe the card image again for its size.',
  );
  const { params } = options;
  let croppedWidth = options.cardWidth;
  let croppedHeight = options.cardHeight;
  const filters: string[] = [];
  if (params.crop !== undefined) {
    requirePositiveInteger(params.crop.width, 'Overlay crop width', 'Pass a crop width in pixels.');
    requirePositiveInteger(
      params.crop.height,
      'Overlay crop height',
      'Pass a crop height in pixels.',
    );
    requireNonNegativeInteger(params.crop.x, 'Overlay crop x', 'Pass a crop left edge in pixels.');
    requireNonNegativeInteger(params.crop.y, 'Overlay crop y', 'Pass a crop top edge in pixels.');
    if (
      params.crop.x + params.crop.width > options.cardWidth ||
      params.crop.y + params.crop.height > options.cardHeight
    ) {
      throw overlayFailure(
        'CR-E3003',
        `Overlay crop ${String(params.crop.width)}x${String(params.crop.height)} at ${String(params.crop.x)},${String(params.crop.y)} does not fit inside the ${String(options.cardWidth)}x${String(options.cardHeight)} card.`,
        'Shrink the crop or move it inside the card image.',
        {
          cropWidth: params.crop.width,
          cropHeight: params.crop.height,
          cropX: params.crop.x,
          cropY: params.crop.y,
          cardWidth: options.cardWidth,
          cardHeight: options.cardHeight,
        },
      );
    }
    croppedWidth = params.crop.width;
    croppedHeight = params.crop.height;
    filters.push(
      cropFilter({
        width: params.crop.width,
        height: params.crop.height,
        x: params.crop.x,
        y: params.crop.y,
      }),
    );
  }
  if (params.width !== undefined || params.height !== undefined) {
    const scaled = scaledCardSize(params, croppedWidth, croppedHeight);
    filters.push(scale({ width: scaled.width, height: scaled.height, flags: 'lanczos' }));
  }
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (isFourKInput(options.cardWidth, options.cardHeight)) {
    args.push('-threads', '2');
  }
  args.push('-i', options.cardPath);
  if (filters.length > 0) {
    args.push('-vf', filters.join(','));
  }
  args.push('-frames:v', '1', options.outputPath);
  return args;
}

/**
 * Builds ffmpeg arguments for one overlay composite, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments. The graph re-times both streams to the timeline rate,
 * draws the scrim (when set) on the base, prepares the looped card
 * (crop, lanczos scale, border pad, rgba, alpha fades) and overlays it
 * with a frame-number enable window. The encode passes both
 * `-frames:v N` and the matching `-t`, copies the source audio, and
 * strips all source metadata. 4K inputs run with `-threads 2` on decode
 * and encode (C9).
 *
 * Runs past 50 lines on purpose: this one pure builder must validate
 * the timing window, geometry and colours and emit the whole
 * spawn-order argument list together, because the checks have to agree
 * on the resolved crop, scale, border and scrim sizes; splitting the
 * validation from the graph build would scatter that agreement across
 * helpers the caller would have to re-thread.
 *
 * @param options - Inputs, output, params and probed sizes.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 for an invalid window, fade, colour,
 *   crop, scale or placement; CR-E3101 for a zero frame count; CR-E3003
 *   also for an invalid frame rate (from the filter builders).
 */
export function buildOverlayArgs(options: BuildOverlayArgsOptions): string[] {
  const { params } = options;

  // Timing first: an empty, reversed or over-running window can never
  // show the card, and overlapping fades would fade one frame twice.
  requireNonNegativeInteger(
    params.startFrame,
    'Overlay start frame',
    'Pass the first frame the card shows, such as 300.',
  );
  requirePositiveInteger(
    params.endFrame,
    'Overlay end frame',
    'Pass the first frame after the card, such as 480.',
  );
  if (params.endFrame <= params.startFrame) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay end frame must be after its start frame; got ${String(params.startFrame)} to ${String(params.endFrame)}.`,
      'Pass an end frame greater than the start frame.',
      { startFrame: params.startFrame, endFrame: params.endFrame },
    );
  }
  requireNonNegativeInteger(
    params.fadeInFrames,
    'Overlay fade-in frames',
    'Pass a fade-in length in frames such as 12, or 0 for none.',
  );
  requireNonNegativeInteger(
    params.fadeOutFrames,
    'Overlay fade-out frames',
    'Pass a fade-out length in frames such as 12, or 0 for none.',
  );
  const windowFrames = params.endFrame - params.startFrame;
  if (params.fadeInFrames + params.fadeOutFrames > windowFrames) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay fades of ${String(params.fadeInFrames)} and ${String(params.fadeOutFrames)} frames do not fit inside its ${String(windowFrames)} frame window.`,
      'Shorten the fades or lengthen the card window.',
      {
        startFrame: params.startFrame,
        endFrame: params.endFrame,
        fadeInFrames: params.fadeInFrames,
        fadeOutFrames: params.fadeOutFrames,
      },
    );
  }
  if (options.frameCount < 1) {
    throw overlayFailure(
      'CR-E3101',
      `Overlay composite needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the video again so the overlay frame count is the video frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  if (params.endFrame > Number(options.frameCount)) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay end frame ${String(params.endFrame)} runs past the video's ${String(options.frameCount)} frames.`,
      'End the card at or before the last video frame.',
      {
        startFrame: params.startFrame,
        endFrame: params.endFrame,
        frameCount: Number(options.frameCount),
      },
    );
  }

  // Geometry: every size the graph needs is resolved and checked here,
  // so a bad card fails while the arguments are built, not in ffmpeg.
  requirePositiveInteger(options.videoWidth, 'Video width', 'Probe the video again for its size.');
  requirePositiveInteger(
    options.videoHeight,
    'Video height',
    'Probe the video again for its size.',
  );
  requirePositiveInteger(
    options.cardWidth,
    'Card width',
    'Probe the card image again for its size.',
  );
  requirePositiveInteger(
    options.cardHeight,
    'Card height',
    'Probe the card image again for its size.',
  );
  requireNonNegativeInteger(
    params.x,
    'Overlay x',
    'Pass the card left edge in pixels, such as 140.',
  );
  requireNonNegativeInteger(
    params.y,
    'Overlay y',
    'Pass the card top edge in pixels, such as 900.',
  );
  requireNonNegativeInteger(
    params.borderWidth,
    'Overlay border width',
    'Pass a border width in pixels such as 6, or 0 for no border.',
  );
  requireColorToken(params.borderColor, 'Overlay border colour');
  if (params.scrim !== undefined) {
    requireColorToken(params.scrim.color, 'Overlay scrim colour');
    requireNonNegativeInteger(
      params.scrim.padding,
      'Overlay scrim padding',
      'Pass a scrim padding in pixels such as 24, or 0 for none.',
    );
    if (
      typeof params.scrim.opacity !== 'number' ||
      !Number.isFinite(params.scrim.opacity) ||
      params.scrim.opacity < 0 ||
      params.scrim.opacity > 1
    ) {
      throw overlayFailure(
        'CR-E3003',
        `Overlay scrim opacity must be between 0 and 1; got ${String(params.scrim.opacity)}.`,
        'Pass a scrim opacity such as 0.45.',
        { opacity: params.scrim.opacity },
      );
    }
  }

  // The crop rectangle must lie inside the card image.
  let croppedWidth = options.cardWidth;
  let croppedHeight = options.cardHeight;
  if (params.crop !== undefined) {
    requirePositiveInteger(params.crop.width, 'Overlay crop width', 'Pass a crop width in pixels.');
    requirePositiveInteger(
      params.crop.height,
      'Overlay crop height',
      'Pass a crop height in pixels.',
    );
    requireNonNegativeInteger(params.crop.x, 'Overlay crop x', 'Pass a crop left edge in pixels.');
    requireNonNegativeInteger(params.crop.y, 'Overlay crop y', 'Pass a crop top edge in pixels.');
    if (
      params.crop.x + params.crop.width > options.cardWidth ||
      params.crop.y + params.crop.height > options.cardHeight
    ) {
      throw overlayFailure(
        'CR-E3003',
        `Overlay crop ${String(params.crop.width)}x${String(params.crop.height)} at ${String(params.crop.x)},${String(params.crop.y)} does not fit inside the ${String(options.cardWidth)}x${String(options.cardHeight)} card.`,
        'Shrink the crop or move it inside the card image.',
        {
          cropWidth: params.crop.width,
          cropHeight: params.crop.height,
          cropX: params.crop.x,
          cropY: params.crop.y,
          cardWidth: options.cardWidth,
          cardHeight: options.cardHeight,
        },
      );
    }
    croppedWidth = params.crop.width;
    croppedHeight = params.crop.height;
  }

  // The bordered card must lie fully inside the video frame.
  const scaled = scaledCardSize(params, croppedWidth, croppedHeight);
  const finalWidth = scaled.width + params.borderWidth * 2;
  const finalHeight = scaled.height + params.borderWidth * 2;
  if (params.x + finalWidth > options.videoWidth || params.y + finalHeight > options.videoHeight) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay card of ${String(finalWidth)}x${String(finalHeight)} at ${String(params.x)},${String(params.y)} does not fit inside the ${String(options.videoWidth)}x${String(options.videoHeight)} video.`,
      'Move the card or scale it down so it fits inside the video frame.',
      {
        x: params.x,
        y: params.y,
        finalWidth,
        finalHeight,
        videoWidth: options.videoWidth,
        videoHeight: options.videoHeight,
      },
    );
  }

  // Decoder budget (finding 2, constitution C9): this single pass
  // would decode the base and the looped card in one process, so a
  // 4K card over a 4K base needs two 4K decoders at once. Refuse
  // here; `execute` prepares the card separately first and calls
  // this builder with the prepared (non-4K) image instead.
  if (
    isFourKInput(options.inputWidth, options.inputHeight) &&
    isFourKInput(options.cardWidth, options.cardHeight)
  ) {
    throw overlayFailure(
      'CR-E3003',
      `Overlay would decode a 4K card (${String(options.cardWidth)}x${String(options.cardHeight)}) and a 4K video (${String(options.inputWidth)}x${String(options.inputHeight)}) in one pass, over the one-4K-decoder budget.`,
      'Resize the card in a separate step first (the overlay node does this automatically), or use a smaller card or video.',
      {
        cardWidth: options.cardWidth,
        cardHeight: options.cardHeight,
        inputWidth: options.inputWidth,
        inputHeight: options.inputHeight,
      },
    );
  }

  // The filtergraph: re-timed base (with scrim), prepared looped card,
  // then the overlay with its frame-number window. The window end is
  // inclusive in the enable expression because `endFrame` is exclusive.
  const lastVisibleFrame = params.endFrame - 1;
  const enableWindow = `between(n,${String(params.startFrame)},${String(lastVisibleFrame)})`;
  const retimed = setptsForRate(options.frameRate);
  const baseFilters = [retimed];
  const scrim = scrimRectangle(
    params,
    params.x,
    params.y,
    finalWidth,
    finalHeight,
    options.videoWidth,
    options.videoHeight,
  );
  if (scrim !== null && params.scrim !== undefined) {
    const opacityText = String(params.scrim.opacity);
    baseFilters.push(
      `drawbox=x=${String(scrim.x)}:y=${String(scrim.y)}:w=${String(scrim.width)}:h=${String(scrim.height)}` +
        `:color=${params.scrim.color}@${opacityText}:t=fill:enable='${enableWindow}'`,
    );
  }
  const cardFilters: string[] = [];
  if (params.crop !== undefined) {
    cardFilters.push(
      cropFilter({
        width: params.crop.width,
        height: params.crop.height,
        x: params.crop.x,
        y: params.crop.y,
      }),
    );
  }
  if (params.width !== undefined || params.height !== undefined) {
    cardFilters.push(scale({ width: scaled.width, height: scaled.height, flags: 'lanczos' }));
  }
  if (params.borderWidth > 0) {
    cardFilters.push(
      pad({
        width: finalWidth,
        height: finalHeight,
        x: params.borderWidth,
        y: params.borderWidth,
        color: params.borderColor,
      }),
    );
  }
  // rgba gives the fades an alpha channel to ramp; the looped card is
  // then re-timed onto the timeline rate so its frame numbers match.
  cardFilters.push(pixelFormat('rgba'), retimed);
  if (params.fadeInFrames > 0) {
    cardFilters.push(
      fade({
        type: 'in',
        startFrame: params.startFrame,
        nbFrames: params.fadeInFrames,
        alpha: true,
      }),
    );
  }
  if (params.fadeOutFrames > 0) {
    cardFilters.push(
      fade({
        type: 'out',
        startFrame: params.endFrame - params.fadeOutFrames,
        nbFrames: params.fadeOutFrames,
        alpha: true,
      }),
    );
  }
  const graph = [
    `[0:v]${baseFilters.join(',')}[base]`,
    `[1:v]${cardFilters.join(',')}[card]`,
    `[base][card]${overlayFilter({ x: params.x, y: params.y, shortest: true, enable: enableWindow })}[vout]`,
  ].join(';');

  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  // fps() formats the rate; the -framerate input option takes the bare
  // value, so the `fps=` prefix is dropped.
  args.push(
    '-i',
    options.videoPath,
    '-loop',
    '1',
    '-framerate',
    fps(options.frameRate).slice('fps='.length),
    '-i',
    options.cardPath,
    '-filter_complex',
    graph,
    '-map',
    '[vout]',
  );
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
    String(OVERLAY_VIDEO_CRF),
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
  args.push(
    '-map_chapters',
    '-1',
    '-frames:v',
    String(options.frameCount),
    '-t',
    durationSeconds.toFixed(DURATION_DECIMALS),
  );
  if (threadsFor4k) {
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertOverlayOutput}.
 */
export interface AssertOverlayOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Video file the card was composited over, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the video count). */
  expectedFrameCount: number;
  /** Exact displayed width the output must have (the video width). */
  expectedWidth: number;
  /** Exact displayed height the output must have (the video height). */
  expectedHeight: number;
  /** Probe result of the finished overlay file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished overlay holds the source frame count and size and
 * is H.264, throwing CR-E3101 on any mismatch. Exported as the test
 * seam for the post-encode guard `execute` runs before the output is
 * renamed into place: a normal encode cannot disagree, so tests drive
 * this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutroomError} CR-E3101 when frames, codec or size disagree.
 */
export function assertOverlayOutput(options: AssertOverlayOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw overlayFailure(
      'CR-E3101',
      `Overlay frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the overlay so it is encoded again with the exact video frame count.',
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
    throw overlayFailure(
      'CR-E3101',
      `Overlay size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the overlay so it is encoded again at the video size.',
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
 * Creates the `overlay` node kind.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe both inputs, check the video
 * rate against the timeline rate, composite, verify the output and
 * stamp its asset in one dispatch (the same shape as the other node
 * kinds in this package).
 *
 * @returns The `overlay` node kind.
 */
export function createOverlayNode(): NodeKind<OverlayParams, { video: 'video' }> {
  return {
    kind: 'overlay',
    version: OVERLAY_NODE_VERSION,
    params: OverlayParamsSchema,
    inputs: { video: 'video', card: 'image' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: OVERLAY_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<OverlayParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw overlayFailure(
          'CR-E2001',
          'The overlay node has no video input.',
          'Connect a video asset to the video input of the overlay node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const card = ctx.inputs.card;
      if (card === undefined) {
        throw overlayFailure(
          'CR-E2001',
          'The overlay node has no card input.',
          'Connect an image asset to the card input of the overlay node.',
          { reason: 'missing-input', input: 'card' },
        );
      }

      // Both inputs are probed before anything is spawned: the builder
      // needs the exact sizes to place the card and the scrim.
      const videoProbe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of videoProbe.findings) {
        ctx.findings.add(item);
      }
      const videoFrameRate = videoProbe.frameRate;
      if (videoProbe.video === null || videoFrameRate === null) {
        throw overlayFailure(
          'CR-E3002',
          `Media file has no usable video stream to overlay a card on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: videoProbe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      // The builder re-times the picture onto the timeline rate and
      // copies the audio untouched, so a video probed at any other rate
      // (or a variable-rate one, which probes at its average) would be
      // silently retimed and its audio desynced. Cross-multiplication
      // compares speeds, so an unreduced spelling such as 60/2 still
      // matches the timeline rate 30/1.
      if (videoFrameRate.num * ctx.rate.den !== ctx.rate.num * videoFrameRate.den) {
        throw overlayFailure(
          'CR-E3002',
          `Video frame rate ${String(videoFrameRate.num)}/${String(videoFrameRate.den)} fps (${video.path}) does not match the timeline rate ${String(ctx.rate.num)}/${String(ctx.rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: videoFrameRate,
            expectedRate: ctx.rate,
          },
        );
      }
      if (videoProbe.durationFrames < 1) {
        throw overlayFailure(
          'CR-E3002',
          `Media file has no frames to overlay a card on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const videoSize = displayedSize(videoProbe.width, videoProbe.height, videoProbe.rotation);
      if (videoSize === null) {
        throw overlayFailure(
          'CR-E3002',
          `Media file reports no picture size to overlay a card on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      const cardProbe = await probeMedia(card.path, { signal: ctx.signal });
      for (const item of cardProbe.findings) {
        ctx.findings.add(item);
      }
      const cardSize = displayedSize(cardProbe.width, cardProbe.height, cardProbe.rotation);
      if (cardProbe.video === null || cardSize === null) {
        throw overlayFailure(
          'CR-E3002',
          `Card file has no usable picture to overlay: ${card.path}.`,
          'Check that the card is a complete image file, or re-export it and try again.',
          {
            path: card.path,
            reason: cardProbe.video === null ? 'no-video-stream' : 'no-picture-size',
          },
        );
      }

      // The node contract: outputs are written under `ctx.tmpDir` by the
      // builder's temp sibling and only renamed into place once verified.
      const outputPath = join(ctx.tmpDir, 'overlay.mp4');
      const tempPath = tempSiblingPath(outputPath);
      const preparedCardPath = join(ctx.tmpDir, 'card-prepared.png');
      const preparedTempPath = tempSiblingPath(preparedCardPath);

      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // Decoder budget (finding 2, C9): a 4K card over a 4K base is
        // decoded and resized in a separate capped step first, then
        // the composite loops the prepared image. When the scaled
        // card would still be 4K the separate step cannot help, so
        // refuse before spawning anything.
        let effectiveCardPath = card.path;
        let effectiveCardWidth = cardSize.width;
        let effectiveCardHeight = cardSize.height;
        let effectiveParams: OverlayParams = ctx.params;
        if (
          isFourKInput(videoProbe.width, videoProbe.height) &&
          isFourKInput(cardProbe.width, cardProbe.height)
        ) {
          const croppedWidth = ctx.params.crop?.width ?? cardSize.width;
          const croppedHeight = ctx.params.crop?.height ?? cardSize.height;
          const scaled = scaledCardSize(ctx.params, croppedWidth, croppedHeight);
          if (isFourKInput(scaled.width, scaled.height)) {
            throw overlayFailure(
              'CR-E3003',
              `Overlay card scaled to ${String(scaled.width)}x${String(scaled.height)} is still 4K over a 4K video, over the one-4K-decoder budget.`,
              'Scale the card below 4K in the overlay params, or use a smaller card or video.',
              {
                cardPath: card.path,
                scaledWidth: scaled.width,
                scaledHeight: scaled.height,
              },
            );
          }
          await run(
            'ffmpeg',
            buildCardPrepareArgs({
              cardPath: card.path,
              outputPath: preparedTempPath,
              params: ctx.params,
              cardWidth: cardSize.width,
              cardHeight: cardSize.height,
            }),
            { memoryMb: OVERLAY_MEMORY_MB, signal: ctx.signal },
          );
          await rename(preparedTempPath, preparedCardPath);
          effectiveCardPath = preparedCardPath;
          effectiveCardWidth = scaled.width;
          effectiveCardHeight = scaled.height;
          effectiveParams = { ...ctx.params, crop: undefined, width: undefined, height: undefined };
        }
        const argv = buildOverlayArgs({
          videoPath: video.path,
          cardPath: effectiveCardPath,
          outputPath: tempPath,
          params: effectiveParams,
          videoWidth: videoSize.width,
          videoHeight: videoSize.height,
          cardWidth: effectiveCardWidth,
          cardHeight: effectiveCardHeight,
          frameCount: videoProbe.durationFrames,
          frameRate: ctx.rate,
          hasAudio: videoProbe.audio !== null,
          inputWidth: videoProbe.width,
          inputHeight: videoProbe.height,
        });
        await run('ffmpeg', argv, { memoryMb: OVERLAY_MEMORY_MB, signal: ctx.signal });
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertOverlayOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(videoProbe.durationFrames),
          expectedWidth: videoSize.width,
          expectedHeight: videoSize.height,
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for the
        // executor to publish.
        await rename(tempPath, outputPath);
        await rm(preparedCardPath, { force: true }).catch(() => undefined);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        await rm(preparedTempPath, { force: true }).catch(() => undefined);
        await rm(preparedCardPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the overlay output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path, cardPath: card.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished overlay output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Overlaid ${card.path} on ${video.path}: frames ${String(ctx.params.startFrame)} to ${String(ctx.params.endFrame - 1)}.`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'overlay',
            kind: 'overlay',
            kindVersion: OVERLAY_NODE_VERSION,
            inputs: [video.key, card.key],
          },
        },
      };
    },
  };
}

/**
 * The `overlay` node kind: the shared instance planners and executors
 * register.
 */
export const overlayNode: NodeKind<OverlayParams, { video: 'video' }> = createOverlayNode();
