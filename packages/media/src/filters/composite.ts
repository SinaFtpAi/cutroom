import { escapeFilterValue } from './escape.js';
import { invalidFilterArgumentError } from './errors.js';
import { scale } from './video.js';
import {
  assertNonEmptyString,
  assertOneOf,
  assertToken,
  formatNonNegativeInteger,
  formatPositiveInteger,
  formatPositiveNumber,
  formatSizeDimension,
  formatValueArg,
} from './validate.js';

/**
 * Multi-input composite builders and the zoompan-free crop-scale zoom
 * (task P2.03). Builders here emit one filter to sit between several
 * input pads in a `FilterGraph` (see `graph.ts`); the graph owns the
 * pad labels, these functions own the filter options.
 */

/**
 * Output pixel formats ffmpeg's `overlay` accepts.
 */
export type OverlayFormat =
  | 'yuv420'
  | 'yuv420p10'
  | 'yuv422'
  | 'yuv422p10'
  | 'yuv444'
  | 'yuv444p10'
  | 'rgb'
  | 'gbrp'
  | 'auto';

const OVERLAY_FORMATS: readonly OverlayFormat[] = [
  'yuv420',
  'yuv420p10',
  'yuv422',
  'yuv422p10',
  'yuv444',
  'yuv444p10',
  'rgb',
  'gbrp',
  'auto',
];

/**
 * Options for {@link overlay}. All options are optional because ffmpeg
 * defaults place the overlay at the origin and repeat its last frame.
 */
export interface OverlayOptions {
  /** Horizontal placement: pixels or an expression such as `(W-w)/2`. */
  x?: number | string;
  /** Vertical placement: pixels or an expression. */
  y?: number | string;
  /** End the main stream when the overlay stream ends. */
  shortest?: boolean;
  /** Timeline enable expression, such as `between(t,12.5,20)`. */
  enable?: string;
  /** What to do when the overlay stream ends. */
  eofAction?: 'repeat' | 'endall' | 'pass';
  /** Output pixel format ffmpeg chooses from if omitted. */
  format?: OverlayFormat;
  /** Repeat the overlay's last frame past its end (default true). */
  repeatLast?: boolean;
}

/**
 * Builds an `overlay` filter compositing the second input over the
 * first. The Siavash story signup card runs this builder's exact form:
 * centred x, a pixel y, `shortest=1` so the looped card input cannot
 * extend the encode, and an `enable` window so the card shows only
 * inside its segment.
 *
 * @param options - Placement, lifetime and output format.
 * @returns Filter text such as
 *   `overlay=x=(W-w)/2:y=720:shortest=1:enable='between(t,12.5,20)'`.
 * @throws {CutroomError} `CR-E3003` when an enum value is unknown or
 *   the enable expression is empty.
 */
export function overlay(options: OverlayOptions = {}): string {
  const parts: string[] = [];
  if (options.x !== undefined) {
    parts.push(`x=${formatValueArg(options.x, 'overlay x')}`);
  }
  if (options.y !== undefined) {
    parts.push(`y=${formatValueArg(options.y, 'overlay y')}`);
  }
  if (options.shortest !== undefined) {
    parts.push(`shortest=${options.shortest ? '1' : '0'}`);
  }
  if (options.eofAction !== undefined) {
    parts.push(
      `eof_action=${assertOneOf(options.eofAction, ['repeat', 'endall', 'pass'] as const, 'overlay eofAction')}`,
    );
  }
  if (options.format !== undefined) {
    parts.push(`format=${assertOneOf(options.format, OVERLAY_FORMATS, 'overlay format')}`);
  }
  if (options.repeatLast !== undefined) {
    parts.push(`repeatlast=${options.repeatLast ? '1' : '0'}`);
  }
  if (options.enable !== undefined) {
    parts.push(
      `enable=${escapeFilterValue(assertNonEmptyString(options.enable, 'overlay enable'), 'overlay enable')}`,
    );
  }
  if (parts.length === 0) {
    return 'overlay';
  }
  return `overlay=${parts.join(':')}`;
}

/**
 * Options for {@link alphamerge} (framesync lifetime options only).
 */
export interface AlphamergeOptions {
  /** What to do when the alpha stream ends. */
  eofAction?: 'repeat' | 'endall' | 'pass';
  /** End both streams with the shorter one. */
  shortest?: boolean;
}

/**
 * Builds an `alphamerge` filter copying the second input's luma into
 * the first input's alpha channel: the matte-behind-person composite
 * step. With no options it is the bare filter name.
 *
 * @param options - Optional framesync lifetime options.
 * @returns Filter text such as `alphamerge` or `alphamerge=shortest=1`.
 * @throws {CutroomError} `CR-E3003` when the EOF action is unknown.
 */
export function alphamerge(options: AlphamergeOptions = {}): string {
  const parts: string[] = [];
  if (options.eofAction !== undefined) {
    parts.push(
      `eof_action=${assertOneOf(options.eofAction, ['repeat', 'endall', 'pass'] as const, 'alphamerge eofAction')}`,
    );
  }
  if (options.shortest !== undefined) {
    parts.push(`shortest=${options.shortest ? '1' : '0'}`);
  }
  if (parts.length === 0) {
    return 'alphamerge';
  }
  return `alphamerge=${parts.join(':')}`;
}

/**
 * Builds an `alphaextract` filter turning the input alpha channel into
 * a grayscale video stream, the inverse of {@link alphamerge} and the
 * way a matte is read back as a playable stream.
 *
 * @returns The filter text `alphaextract`.
 */
export function alphaextract(): string {
  return 'alphaextract';
}

/**
 * Options for {@link concat}. `segments` is the `n` stream count of
 * identical segments; video and audio stream counts default to ffmpeg's
 * (one video, no audio) and are always emitted for stable goldens.
 */
export interface ConcatOptions {
  /** Number of segments to join, at least 1. */
  segments: number;
  /** Video streams per segment (default 1). */
  videoStreams?: number;
  /** Audio streams per segment (default 0). */
  audioStreams?: number;
  /** Disable the safety checks on timestamps and formats. */
  unsafe?: boolean;
}

/**
 * Builds a `concat` filter joining same-shaped segments on one graph.
 * Segment timestamps must already be re-timed (see `setptsForRate`) for
 * frame-exact joins; this builder only states the stream counts.
 *
 * @param options - Segment and stream counts.
 * @returns Filter text such as `concat=n=2:v=1:a=1`.
 * @throws {CutroomError} `CR-E3003` when segments is not positive, a
 *   stream count is negative, or both stream counts are zero.
 */
export function concat(options: ConcatOptions): string {
  const segments = options.segments;
  const videoStreams = options.videoStreams ?? 1;
  const audioStreams = options.audioStreams ?? 0;
  const segmentsText = formatPositiveInteger(segments, 'concat segments');
  const videoText = formatNonNegativeInteger(videoStreams, 'concat videoStreams');
  const audioText = formatNonNegativeInteger(audioStreams, 'concat audioStreams');
  if (videoStreams + audioStreams < 1) {
    throw invalidFilterArgumentError(
      'concat needs at least one video or audio stream per segment.',
      'Pass videoStreams or audioStreams above zero to concat.',
    );
  }
  const parts = [`n=${segmentsText}`, `v=${videoText}`, `a=${audioText}`];
  if (options.unsafe !== undefined) {
    parts.push(`unsafe=${options.unsafe ? '1' : '0'}`);
  }
  return `concat=${parts.join(':')}`;
}

/**
 * Options for {@link cropScaleZoom}.
 */
export interface CropScaleZoomOptions {
  /**
   * Zoom factor, or a per-frame ffmpeg expression over frame variables
   * such as `n` (for example `1+0.01*n` for a slow push-in). Values
   * above 1 zoom in on the centre. An expression must stay at or above
   * 1 while it runs, because the expression form scales the frame up
   * and then crops the output window from it.
   */
  zoom: number | string;
  /** Output width in pixels, or a scale/crop expression. */
  outputWidth: number | string;
  /** Output height in pixels, or a scale/crop expression. */
  outputHeight: number | string;
  /**
   * Crop centre x as pixels or an expression (default centred). For an
   * expression zoom this is evaluated on the scaled frame.
   */
  centerX?: number | string;
  /**
   * Crop centre y as pixels or an expression (default centred). For an
   * expression zoom this is evaluated on the scaled frame.
   */
  centerY?: number | string;
  /** Scale flags for the resize (default `lanczos`). */
  flags?: string;
}

/**
 * Builds a zoompan-free crop-scale zoom, returned as one comma chain.
 *
 * A constant zoom crops to `iw/zoom` by `ih/zoom` (centred unless a
 * centre is given) and then scales to the output size. An expression
 * zoom cannot use that shape: ffmpeg evaluates crop width/height once
 * at stream init, so `crop=iw/(1+0.01*n)` verifiably stays at its
 * first-frame size on every frame (checked live against ffmpeg, and
 * pinned by the end-to-end animation test). The expression form
 * therefore scales the whole frame by the zoom on every frame
 * (`scale=...:eval=frame`, whose size expressions really are
 * re-evaluated per frame) and then crops the output-size window from
 * the scaled frame. That animates a push-in with no `zoompan`
 * resampling of a doubled frame on every output frame. Centre and
 * output-size expressions in the expression form are evaluated on the
 * scaled frame, and the zoom expression must stay at or above 1 so the
 * scaled frame always covers the crop window. (A `sendcmd` file
 * remains available from the `sendcmd` builder for filters that only
 * accept commands.)
 *
 * @param options - Zoom, output size and optional crop centre.
 * @returns Filter text such as
 *   `crop=iw/1.5:ih/1.5:(iw-ow)/2:(ih-oh)/2,scale=1080:1920:flags=lanczos`
 *   for a constant zoom, or
 *   `scale=w=iw*(1+0.01*n):h=ih*(1+0.01*n):flags=lanczos:eval=frame,crop=640:360:(iw-ow)/2:(ih-oh)/2`
 *   for an expression zoom.
 * @throws {CutroomError} `CR-E3003` when a numeric zoom is not above
 *   zero, an output dimension is invalid, a centre is empty, or the
 *   scale flags token is malformed.
 */
export function cropScaleZoom(options: CropScaleZoomOptions): string {
  const centerXText =
    options.centerX !== undefined
      ? formatValueArg(options.centerX, 'cropScaleZoom centerX')
      : '(iw-ow)/2';
  const centerYText =
    options.centerY !== undefined
      ? formatValueArg(options.centerY, 'cropScaleZoom centerY')
      : '(ih-oh)/2';
  if (typeof options.zoom === 'number') {
    const zoomText = formatPositiveNumber(options.zoom, 'cropScaleZoom zoom');
    const cropWidthText = escapeFilterValue(`iw/${zoomText}`, 'cropScaleZoom zoom');
    const cropHeightText = escapeFilterValue(`ih/${zoomText}`, 'cropScaleZoom zoom');
    const cropText = `crop=${cropWidthText}:${cropHeightText}:${centerXText}:${centerYText}`;
    const scaleText = scale({
      width: options.outputWidth,
      height: options.outputHeight,
      ...(options.flags !== undefined ? { flags: options.flags } : {}),
    });
    return `${cropText},${scaleText}`;
  }
  const zoomExpr = assertNonEmptyString(options.zoom, 'cropScaleZoom zoom');
  const scaledWidthText = escapeFilterValue(`iw*(${zoomExpr})`, 'cropScaleZoom zoom');
  const scaledHeightText = escapeFilterValue(`ih*(${zoomExpr})`, 'cropScaleZoom zoom');
  const flagsText =
    options.flags !== undefined
      ? assertToken(options.flags, 'cropScaleZoom flags', /^[A-Za-z0-9_+\-]+$/, 'lanczos')
      : 'lanczos';
  const outputWidthText = formatSizeDimension(options.outputWidth, 'cropScaleZoom outputWidth');
  const outputHeightText = formatSizeDimension(options.outputHeight, 'cropScaleZoom outputHeight');
  const scaleText =
    `scale=w=${scaledWidthText}:h=${scaledHeightText}` + `:flags=${flagsText}:eval=frame`;
  const cropText = `crop=${outputWidthText}:${outputHeightText}:${centerXText}:${centerYText}`;
  return `${scaleText},${cropText}`;
}
