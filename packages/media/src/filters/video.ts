import type { Rate } from '@cutroom/core';

import { escapeFilterPath, escapeFilterValue } from './escape.js';
import { invalidFilterArgumentError } from './errors.js';
import {
  assertNonEmptyString,
  assertOneOf,
  assertToken,
  formatFilterNumber,
  formatNonNegativeInteger,
  formatNumberInRange,
  formatNonNegativeNumber,
  formatPositiveInteger,
  formatPositiveNumber,
  formatRate,
  formatScaleDimension,
  formatSizeDimension,
  formatValueArg,
} from './validate.js';

/**
 * Single-input video filter builders (task P2.03). Each function returns
 * the ffmpeg filter text for one filter (or, for `fade`, one filter with
 * its options); joining and labelling live in `graph.ts`. Option order
 * in the output is fixed per builder so goldens are stable, and wherever
 * Studio's kit scripts already run a form in production, the output
 * reproduces that form.
 */

/**
 * Options for {@link trim}. At least one bound is required, and an end
 * must be after its start: a boundless trim is an identity filter that
 * almost always means the caller forgot a value.
 */
export interface TrimOptions {
  /** First timestamp to keep, in seconds. */
  startSeconds?: number;
  /** First timestamp to drop, in seconds. */
  endSeconds?: number;
  /** Maximum output duration, in seconds. */
  durationSeconds?: number;
  /** First frame number to keep. */
  startFrame?: number;
  /** First frame number to drop. */
  endFrame?: number;
}

/**
 * Builds a `trim` filter keeping one continuous section.
 *
 * @param options - Bounds to keep; at least one is required.
 * @returns Filter text such as `trim=start=1.5:end=4`.
 * @throws {CutroomError} `CR-E3003` when no bound is given, a value is
 *   negative, or an end is not after its start.
 */
export function trim(options: TrimOptions): string {
  const parts: string[] = [];
  if (options.startSeconds !== undefined) {
    parts.push(`start=${formatNonNegativeNumber(options.startSeconds, 'trim startSeconds')}`);
  }
  if (options.endSeconds !== undefined) {
    parts.push(`end=${formatNonNegativeNumber(options.endSeconds, 'trim endSeconds')}`);
  }
  if (options.durationSeconds !== undefined) {
    parts.push(`duration=${formatPositiveNumber(options.durationSeconds, 'trim durationSeconds')}`);
  }
  if (options.startFrame !== undefined) {
    parts.push(`start_frame=${formatNonNegativeInteger(options.startFrame, 'trim startFrame')}`);
  }
  if (options.endFrame !== undefined) {
    parts.push(`end_frame=${formatPositiveInteger(options.endFrame, 'trim endFrame')}`);
  }
  if (parts.length === 0) {
    throw invalidFilterArgumentError(
      'trim needs at least one bound.',
      'Pass startSeconds, endSeconds, durationSeconds, startFrame or endFrame to trim.',
    );
  }
  if (
    options.startSeconds !== undefined &&
    options.endSeconds !== undefined &&
    options.endSeconds <= options.startSeconds
  ) {
    throw invalidFilterArgumentError(
      'trim endSeconds must be after startSeconds; got ' +
        `${formatFilterNumber(options.startSeconds, 'trim startSeconds')} and ` +
        `${formatFilterNumber(options.endSeconds, 'trim endSeconds')}.`,
      'Pass endSeconds greater than startSeconds.',
    );
  }
  if (
    options.startFrame !== undefined &&
    options.endFrame !== undefined &&
    options.endFrame <= options.startFrame
  ) {
    throw invalidFilterArgumentError(
      'trim endFrame must be after startFrame; got ' +
        `${formatNonNegativeInteger(options.startFrame, 'trim startFrame')} and ` +
        `${formatPositiveInteger(options.endFrame, 'trim endFrame')}.`,
      'Pass endFrame greater than startFrame.',
    );
  }
  return `trim=${parts.join(':')}`;
}

/**
 * Builds a `setpts` filter from a raw timestamp expression. Expression
 * text is escaped as a filter value, so expressions containing commas
 * (function calls) survive instead of splitting the chain.
 *
 * @param expression - Timestamp expression, for example `N/(30*TB)`.
 * @returns Filter text such as `setpts=N/(30*TB)`.
 * @throws {CutroomError} `CR-E3003` when the expression is empty.
 */
export function setpts(expression: string): string {
  return `setpts=${escapeFilterValue(assertNonEmptyString(expression, 'setpts expression'), 'setpts expression')}`;
}

/**
 * Builds the frame-exact `setpts` form for a timeline rate:
 * `setpts=N/(FPS*TB)`, the form Studio's kit `make_takes.py` uses to
 * re-time joined parts at a constant frame rate. A rational rate writes
 * its division in parentheses, `N/((30000/1001)*TB)`.
 *
 * @param rate - Timeline frame rate.
 * @returns Filter text such as `setpts=N/(30*TB)`.
 * @throws {CutroomError} `CR-E3003` when the rate parts are not positive
 *   whole numbers.
 */
export function setptsForRate(rate: Rate): string {
  const fpsText = formatRate(rate, 'setptsForRate rate');
  const fpsExpr = rate.den === 1 ? fpsText : `(${fpsText})`;
  return `setpts=N/(${fpsExpr}*TB)`;
}

/**
 * Colour matrix names ffmpeg's `scale` accepts for its
 * `in_color_matrix` and `out_color_matrix` options.
 */
export type ColorMatrix =
  | 'auto'
  | 'bt601'
  | 'bt470'
  | 'bt470bg'
  | 'smpte170m'
  | 'smpte240m'
  | 'bt709'
  | 'fcc'
  | 'bt2020'
  | 'bt2020nc';

/**
 * Colour range names ffmpeg's `scale` accepts for its `in_range` and
 * `out_range` options. `tv`/`mpeg` and `full`/`pc`/`jpeg` are aliases.
 */
export type ColorRange = 'auto' | 'unknown' | 'limited' | 'tv' | 'mpeg' | 'full' | 'pc' | 'jpeg';

/**
 * Options for {@link scale}. Width and height are optional individually
 * (a missing side defaults to the input side, and `-1` preserves aspect
 * ratio), because Studio also runs colour-only scales that keep the
 * input size. At least one sizing, flags or colour option is required.
 */
export interface ScaleOptions {
  /** Output width in pixels, or an expression such as `iw/2`. */
  width?: number | string;
  /** Output height in pixels, or an expression such as `ih/2`. */
  height?: number | string;
  /** libswscale flags; defaults to `lanczos` when a size is given. */
  flags?: string;
  /** Input colour matrix override. */
  inColorMatrix?: ColorMatrix;
  /** Output colour matrix override. */
  outColorMatrix?: ColorMatrix;
  /** Input colour range override. */
  inRange?: ColorRange;
  /** Output colour range override. */
  outRange?: ColorRange;
  /** Mark the output interlaced. */
  interlaced?: boolean;
}

const COLOR_MATRICES: readonly ColorMatrix[] = [
  'auto',
  'bt601',
  'bt470',
  'bt470bg',
  'smpte170m',
  'smpte240m',
  'bt709',
  'fcc',
  'bt2020',
  'bt2020nc',
];

const COLOR_RANGES: readonly ColorRange[] = [
  'auto',
  'unknown',
  'limited',
  'tv',
  'mpeg',
  'full',
  'pc',
  'jpeg',
];

/**
 * Builds a `scale` filter. When a width or height is given the flags
 * default to `lanczos` (the task's scale form); a colour-only scale
 * emits no flags, matching Studio's encoder chains. A missing side
 * next to a given side emits `iw` or `ih` positionally.
 *
 * @param options - Output size, flags and colour overrides.
 * @returns Filter text such as `scale=1080:1920:flags=lanczos`.
 * @throws {CutroomError} `CR-E3003` when nothing is given, a numeric
 *   dimension is invalid, or a colour enum value is unknown.
 */
export function scale(options: ScaleOptions): string {
  const parts: string[] = [];
  const hasSize = options.width !== undefined || options.height !== undefined;
  if (hasSize) {
    const widthText =
      options.width !== undefined ? formatScaleDimension(options.width, 'scale width') : 'iw';
    const heightText =
      options.height !== undefined ? formatScaleDimension(options.height, 'scale height') : 'ih';
    parts.push(`${widthText}:${heightText}`);
  }
  if (options.flags !== undefined) {
    parts.push(
      `flags=${assertToken(options.flags, 'scale flags', /^[A-Za-z0-9_+\-]+$/, 'lanczos')}`,
    );
  } else if (hasSize) {
    parts.push('flags=lanczos');
  }
  if (options.inColorMatrix !== undefined) {
    parts.push(
      `in_color_matrix=${assertOneOf(options.inColorMatrix, COLOR_MATRICES, 'scale inColorMatrix')}`,
    );
  }
  if (options.outColorMatrix !== undefined) {
    parts.push(
      `out_color_matrix=${assertOneOf(options.outColorMatrix, COLOR_MATRICES, 'scale outColorMatrix')}`,
    );
  }
  if (options.inRange !== undefined) {
    parts.push(`in_range=${assertOneOf(options.inRange, COLOR_RANGES, 'scale inRange')}`);
  }
  if (options.outRange !== undefined) {
    parts.push(`out_range=${assertOneOf(options.outRange, COLOR_RANGES, 'scale outRange')}`);
  }
  if (options.interlaced !== undefined) {
    parts.push(`interl=${options.interlaced ? '1' : '0'}`);
  }
  if (parts.length === 0) {
    throw invalidFilterArgumentError(
      'scale needs a width, a height, flags or a colour option.',
      'Pass width and height, or a colour-only scale such as outColorMatrix bt709 with outRange tv.',
    );
  }
  return `scale=${parts.join(':')}`;
}

/**
 * Options for {@link crop}. Width and height are required (pixels or
 * expressions); x and y default to centring when either is given.
 */
export interface CropOptions {
  /** Crop width in pixels, or an expression such as `iw/1.5`. */
  width: number | string;
  /** Crop height in pixels, or an expression such as `ih/1.5`. */
  height: number | string;
  /** Left edge in pixels, or an expression such as `(iw-ow)/2`. */
  x?: number | string;
  /** Top edge in pixels, or an expression such as `(ih-oh)*0.42`. */
  y?: number | string;
}

/**
 * Builds a `crop` filter. Note ffmpeg evaluates crop size expressions
 * once at stream init (verified live), so a crop size cannot animate
 * over frames; animated zooms go through `cropScaleZoom` in
 * `composite.ts`, which scales per frame instead.
 *
 * @param options - Crop rectangle.
 * @returns Filter text such as `crop=640:480:10:20`.
 * @throws {CutroomError} `CR-E3003` when a numeric size is not a
 *   positive whole number.
 */
export function crop(options: CropOptions): string {
  const widthText = formatSizeDimension(options.width, 'crop width');
  const heightText = formatSizeDimension(options.height, 'crop height');
  const parts = [`${widthText}:${heightText}`];
  if (options.x !== undefined || options.y !== undefined) {
    const xText = options.x !== undefined ? formatValueArg(options.x, 'crop x') : '(iw-ow)/2';
    const yText = options.y !== undefined ? formatValueArg(options.y, 'crop y') : '(ih-oh)/2';
    parts.push(`${xText}:${yText}`);
  }
  return `crop=${parts.join(':')}`;
}

/**
 * Options for {@link pad}.
 */
export interface PadOptions {
  /** Padded width in pixels, or an expression. */
  width: number | string;
  /** Padded height in pixels, or an expression. */
  height: number | string;
  /** Left offset of the input image in the padded area. */
  x?: number | string;
  /** Top offset of the input image in the padded area. */
  y?: number | string;
  /** Pad colour name or value, for example `black` or `0xFF0000`. */
  color?: string;
}

/**
 * Builds a `pad` filter. Position and colour are positional in ffmpeg,
 * so giving a colour alone emits explicit zero offsets first.
 *
 * @param options - Padded size, position and colour.
 * @returns Filter text such as `pad=1080:1920:0:0:black`.
 * @throws {CutroomError} `CR-E3003` when a numeric size is not a
 *   positive whole number or the colour token is malformed.
 */
export function pad(options: PadOptions): string {
  const widthText = formatSizeDimension(options.width, 'pad width');
  const heightText = formatSizeDimension(options.height, 'pad height');
  const parts = [`${widthText}:${heightText}`];
  if (options.x !== undefined || options.y !== undefined || options.color !== undefined) {
    const xText = options.x !== undefined ? formatValueArg(options.x, 'pad x') : '0';
    const yText = options.y !== undefined ? formatValueArg(options.y, 'pad y') : '0';
    parts.push(`${xText}:${yText}`);
  }
  if (options.color !== undefined) {
    parts.push(assertToken(options.color, 'pad color', /^[A-Za-z0-9#_]+$/, 'black'));
  }
  return `pad=${parts.join(':')}`;
}

/**
 * Builds a `format` filter fixing the pixel format the chain continues
 * in. The format name is a single token such as `yuv420p` or `gray`.
 *
 * @param pixFmt - Pixel format name.
 * @returns Filter text such as `format=yuv420p`.
 * @throws {CutroomError} `CR-E3003` when the token is malformed.
 */
export function format(pixFmt: string): string {
  return `format=${assertToken(pixFmt, 'pixel format', /^[A-Za-z0-9_]+$/, 'yuv420p')}`;
}

/**
 * Builds an `fps` filter fixing the output frame rate. A plain number
 * is formatted as given; a {@link Rate} writes `num/den` (or the bare
 * numerator for a whole rate), which keeps NTSC rates exact.
 *
 * @param rate - Output frame rate as a number or a rational rate.
 * @returns Filter text such as `fps=30` or `fps=30000/1001`.
 * @throws {CutroomError} `CR-E3003` when the rate is not above zero, or
 *   a rational rate has non-positive whole-number parts.
 */
export function fps(rate: number | Rate): string {
  if (typeof rate === 'number') {
    return `fps=${formatPositiveNumber(rate, 'fps')}`;
  }
  return `fps=${formatRate(rate, 'fps rate')}`;
}

/**
 * Interpolation modes ffmpeg's `lut3d` accepts.
 */
export type Lut3dInterpolation = 'nearest' | 'trilinear' | 'tetrahedral' | 'pyramid' | 'prism';

/**
 * Options for {@link lut3d}.
 */
export interface Lut3dOptions {
  /** Path to the `.cube` LUT file. */
  file: string;
  /** Interpolation mode; ffmpeg's default is tetrahedral. */
  interpolation?: Lut3dInterpolation;
}

const LUT3D_INTERPOLATIONS: readonly Lut3dInterpolation[] = [
  'nearest',
  'trilinear',
  'tetrahedral',
  'pyramid',
  'prism',
];

/**
 * Builds a `lut3d` colour-grade filter. The LUT path is escaped as a
 * filter path, so spaces and separators in it cannot split the chain.
 *
 * @param options - LUT file and optional interpolation mode.
 * @returns Filter text such as `lut3d=/luts/film.cube`.
 * @throws {CutroomError} `CR-E3003` when the file is empty or the
 *   interpolation value is unknown.
 */
export function lut3d(options: Lut3dOptions): string {
  const fileText = escapeFilterPath(assertNonEmptyString(options.file, 'lut3d file'));
  if (options.interpolation === undefined) {
    return `lut3d=${fileText}`;
  }
  const interp = assertOneOf(options.interpolation, LUT3D_INTERPOLATIONS, 'lut3d interpolation');
  return `lut3d=${fileText}:interp=${interp}`;
}

/**
 * Options for {@link eq}. At least one adjustment is required; gamma
 * values must be above zero and `gammaWeight` between 0 and 1, matching
 * ffmpeg's own checks.
 */
export interface EqOptions {
  /** Contrast multiplier (1 is neutral). */
  contrast?: number;
  /** Brightness offset (0 is neutral). */
  brightness?: number;
  /** Saturation multiplier (1 is neutral). */
  saturation?: number;
  /** Overall gamma correction. */
  gamma?: number;
  /** Red-channel gamma correction. */
  gammaR?: number;
  /** Green-channel gamma correction. */
  gammaG?: number;
  /** Blue-channel gamma correction. */
  gammaB?: number;
  /** How much `gammaWeight` regions resist gamma; 0 to 1. */
  gammaWeight?: number;
}

/**
 * Builds an `eq` brightness/contrast/saturation/gamma filter with only
 * the provided adjustments as named options.
 *
 * @param options - Adjustments; at least one is required.
 * @returns Filter text such as `eq=contrast=1.1:saturation=1.2`.
 * @throws {CutroomError} `CR-E3003` when no adjustment is given, a gamma
 *   is not above zero, or `gammaWeight` is outside 0 to 1.
 */
export function eq(options: EqOptions): string {
  const parts: string[] = [];
  if (options.contrast !== undefined) {
    parts.push(`contrast=${formatFilterNumber(options.contrast, 'eq contrast')}`);
  }
  if (options.brightness !== undefined) {
    parts.push(`brightness=${formatFilterNumber(options.brightness, 'eq brightness')}`);
  }
  if (options.saturation !== undefined) {
    parts.push(`saturation=${formatFilterNumber(options.saturation, 'eq saturation')}`);
  }
  if (options.gamma !== undefined) {
    parts.push(`gamma=${formatPositiveNumber(options.gamma, 'eq gamma')}`);
  }
  if (options.gammaR !== undefined) {
    parts.push(`gamma_r=${formatPositiveNumber(options.gammaR, 'eq gammaR')}`);
  }
  if (options.gammaG !== undefined) {
    parts.push(`gamma_g=${formatPositiveNumber(options.gammaG, 'eq gammaG')}`);
  }
  if (options.gammaB !== undefined) {
    parts.push(`gamma_b=${formatPositiveNumber(options.gammaB, 'eq gammaB')}`);
  }
  if (options.gammaWeight !== undefined) {
    parts.push(`gamma_weight=${formatNumberInRange(options.gammaWeight, 0, 1, 'eq gammaWeight')}`);
  }
  if (parts.length === 0) {
    throw invalidFilterArgumentError(
      'eq needs at least one adjustment.',
      'Pass one of contrast, brightness, saturation, gamma or gammaWeight to eq.',
    );
  }
  return `eq=${parts.join(':')}`;
}

/**
 * Options for {@link unsharp}. Matrix sizes are odd numbers from 3 to
 * 23 and amounts from -2 to 5, ffmpeg's own ranges; the six positional
 * values (luma matrix, luma amount, chroma matrix, chroma amount) are
 * always emitted, defaults included.
 */
export interface UnsharpOptions {
  /** Luma matrix horizontal size (default 5). */
  lumaMatrixX?: number;
  /** Luma matrix vertical size (default 5). */
  lumaMatrixY?: number;
  /** Luma strength (default 1). */
  lumaAmount?: number;
  /** Chroma matrix horizontal size (default 5). */
  chromaMatrixX?: number;
  /** Chroma matrix vertical size (default 5). */
  chromaMatrixY?: number;
  /** Chroma strength (default 0). */
  chromaAmount?: number;
}

/**
 * Formats one unsharp matrix size: an odd whole number from 3 to 23.
 *
 * @param value - Matrix size to format.
 * @param label - Argument name for error messages.
 * @returns The formatted size.
 * @throws {CutroomError} `CR-E3003` when the size is even or out of range.
 */
function formatUnsharpMatrix(value: number, label: string): string {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 3 ||
    value > 23 ||
    value % 2 === 0
  ) {
    throw invalidFilterArgumentError(
      `${label} must be an odd whole number from 3 to 23; got ${String(value)}.`,
      `Pass an odd matrix size such as 5 for ${label}.`,
    );
  }
  return String(value);
}

/**
 * Formats one unsharp amount in ffmpeg's -2..5 range.
 *
 * @param value - Amount to format.
 * @param label - Argument name for error messages.
 * @returns The formatted amount.
 * @throws {CutroomError} `CR-E3003` when outside -2..5.
 */
function formatUnsharpAmount(value: number, label: string): string {
  return formatNumberInRange(value, -2, 5, label);
}

/**
 * Builds an `unsharp` filter, always emitting all six positional values
 * so the defaults are visible in goldens. Studio's Siavash build runs
 * `unsharp=5:5:0.45:5:5:0.0`; this builder formats the trailing `0.0`
 * as `0`, which ffmpeg reads identically.
 *
 * @param options - Matrix sizes and strengths; ffmpeg defaults apply.
 * @returns Filter text such as `unsharp=5:5:0.45:5:5:0`.
 * @throws {CutroomError} `CR-E3003` when a matrix size is even or out
 *   of 3..23, or an amount is outside -2..5.
 */
export function unsharp(options: UnsharpOptions = {}): string {
  const parts = [
    formatUnsharpMatrix(options.lumaMatrixX ?? 5, 'unsharp lumaMatrixX'),
    formatUnsharpMatrix(options.lumaMatrixY ?? 5, 'unsharp lumaMatrixY'),
    formatUnsharpAmount(options.lumaAmount ?? 1, 'unsharp lumaAmount'),
    formatUnsharpMatrix(options.chromaMatrixX ?? 5, 'unsharp chromaMatrixX'),
    formatUnsharpMatrix(options.chromaMatrixY ?? 5, 'unsharp chromaMatrixY'),
    formatUnsharpAmount(options.chromaAmount ?? 0, 'unsharp chromaAmount'),
  ];
  return `unsharp=${parts.join(':')}`;
}

/**
 * Builds a `select` filter from a frame expression. This is the form
 * Studio's kit uses to skip the head of a decode (`select=gte(n,START)`
 * in `build.py`/`compose.py`, written there with an escaped comma in
 * Python source); here the whole expression is quoted instead, which
 * ffmpeg accepts identically. Pair with `setptsForRate` to re-time the
 * selected frames.
 *
 * @param expression - Selection expression over frame variables such as
 *   `n`, for example `gte(n,5)`.
 * @returns Filter text such as `select='gte(n,5)'`.
 * @throws {CutroomError} `CR-E3003` when the expression is empty.
 */
export function select(expression: string): string {
  return `select=${escapeFilterValue(assertNonEmptyString(expression, 'select expression'), 'select expression')}`;
}

/**
 * Colour primaries names ffmpeg's `setparams` accepts.
 */
export type ColorPrimaries =
  | 'auto'
  | 'unknown'
  | 'bt709'
  | 'bt470m'
  | 'bt470bg'
  | 'smpte170m'
  | 'smpte240m'
  | 'film'
  | 'bt2020'
  | 'smpte428'
  | 'smpte431'
  | 'smpte432';

/**
 * Colour transfer names ffmpeg's `setparams` accepts.
 */
export type ColorTrc =
  | 'auto'
  | 'unknown'
  | 'bt709'
  | 'bt470m'
  | 'bt470bg'
  | 'smpte170m'
  | 'smpte240m'
  | 'linear'
  | 'log100'
  | 'log316'
  | 'iec61966-2-4'
  | 'bt1361e'
  | 'iec61966-2-1'
  | 'bt2020-10'
  | 'bt2020-12'
  | 'smpte2084'
  | 'smpte428'
  | 'arib-std-b67';

/**
 * Colour space names ffmpeg's `setparams` accepts.
 */
export type ColorSpace =
  | 'auto'
  | 'unknown'
  | 'bt709'
  | 'fcc'
  | 'bt470bg'
  | 'smpte170m'
  | 'smpte240m'
  | 'bt2020nc'
  | 'bt2020c';

/**
 * Range names ffmpeg's `setparams` accepts.
 */
export type SetparamsRange =
  'auto' | 'unspecified' | 'limited' | 'tv' | 'mpeg' | 'full' | 'pc' | 'jpeg';

/**
 * Options for {@link setparams}. At least one property is required;
 * only the given properties are forced on the output frames.
 */
export interface SetparamsOptions {
  /** Colour primaries to stamp on every frame. */
  colorPrimaries?: ColorPrimaries;
  /** Colour transfer to stamp on every frame. */
  colorTrc?: ColorTrc;
  /** Colour space to stamp on every frame. */
  colorspace?: ColorSpace;
  /** Colour range to stamp on every frame. */
  range?: SetparamsRange;
  /** Field mode to stamp on every frame. */
  fieldMode?: 'auto' | 'bff' | 'tff' | 'prog';
}

const COLOR_PRIMARIES: readonly ColorPrimaries[] = [
  'auto',
  'unknown',
  'bt709',
  'bt470m',
  'bt470bg',
  'smpte170m',
  'smpte240m',
  'film',
  'bt2020',
  'smpte428',
  'smpte431',
  'smpte432',
];

const COLOR_TRCS: readonly ColorTrc[] = [
  'auto',
  'unknown',
  'bt709',
  'bt470m',
  'bt470bg',
  'smpte170m',
  'smpte240m',
  'linear',
  'log100',
  'log316',
  'iec61966-2-4',
  'bt1361e',
  'iec61966-2-1',
  'bt2020-10',
  'bt2020-12',
  'smpte2084',
  'smpte428',
  'arib-std-b67',
];

const COLOR_SPACES: readonly ColorSpace[] = [
  'auto',
  'unknown',
  'bt709',
  'fcc',
  'bt470bg',
  'smpte170m',
  'smpte240m',
  'bt2020nc',
  'bt2020c',
];

const SETPARAMS_RANGES: readonly SetparamsRange[] = [
  'auto',
  'unspecified',
  'limited',
  'tv',
  'mpeg',
  'full',
  'pc',
  'jpeg',
];

/**
 * Builds a `setparams` filter stamping colour properties on the output
 * frames without converting pixels. Studio's kit encoder chain and
 * `export_ig.sh` run exactly
 * `setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`
 * because ffmpeg 8 takes colour tags from frames, not output flags.
 *
 * @param options - Properties to force; at least one is required.
 * @returns Filter text with options in primaries, transfer, space,
 *   range, field order.
 * @throws {CutroomError} `CR-E3003` when nothing is given or a value is
 *   not a name ffmpeg accepts.
 */
export function setparams(options: SetparamsOptions): string {
  const parts: string[] = [];
  if (options.colorPrimaries !== undefined) {
    parts.push(
      `color_primaries=${assertOneOf(options.colorPrimaries, COLOR_PRIMARIES, 'setparams colorPrimaries')}`,
    );
  }
  if (options.colorTrc !== undefined) {
    parts.push(`color_trc=${assertOneOf(options.colorTrc, COLOR_TRCS, 'setparams colorTrc')}`);
  }
  if (options.colorspace !== undefined) {
    parts.push(
      `colorspace=${assertOneOf(options.colorspace, COLOR_SPACES, 'setparams colorspace')}`,
    );
  }
  if (options.range !== undefined) {
    parts.push(`range=${assertOneOf(options.range, SETPARAMS_RANGES, 'setparams range')}`);
  }
  if (options.fieldMode !== undefined) {
    parts.push(
      `field_mode=${assertOneOf(options.fieldMode, ['auto', 'bff', 'tff', 'prog'] as const, 'setparams fieldMode')}`,
    );
  }
  if (parts.length === 0) {
    throw invalidFilterArgumentError(
      'setparams needs at least one colour property.',
      'Pass colorPrimaries, colorTrc, colorspace, range or fieldMode to setparams.',
    );
  }
  return `setparams=${parts.join(':')}`;
}

/**
 * Builds a `setsar` filter stamping the sample aspect ratio on the
 * output frames without resampling pixels. The punch node sets square
 * pixels (`setsar=1`, the default) on every shot branch after its
 * scale: a crop whose aspect differs from the output size scales to a
 * non-square SAR (for example 8000:8001 for a 1000x1778 crop scaled to
 * 1080x1920), and ffmpeg's `concat` refuses branches whose SARs
 * differ, so per-shot zooms must be normalized before the join.
 *
 * @param ratio - Square pixels (`1`, the default), another positive
 *   number, or a `numerator/denominator` ratio of positive integers.
 * @returns Filter text such as `setsar=1`.
 * @throws {CutroomError} `CR-E3003` when the ratio is not positive or
 *   not a ratio ffmpeg parses.
 */
export function setsar(ratio: number | string = 1): string {
  if (typeof ratio === 'number') {
    return `setsar=${formatPositiveNumber(ratio, 'setsar ratio')}`;
  }
  if (!/^[1-9]\d*(\/[1-9]\d*)?$/.test(ratio)) {
    throw invalidFilterArgumentError(
      `setsar ratio "${ratio}" is not a positive number or numerator/denominator ratio.`,
      'Pass a positive ratio such as 1 or 4/3 to setsar.',
    );
  }
  return `setsar=${ratio}`;
}

/**
 * Options for {@link fade} (video). A duration is required, given either
 * in seconds (`durationSeconds` with `startTimeSeconds`) or in frames
 * (`nbFrames` with `startFrame`), because ffmpeg's zero duration would
 * silently fade nothing.
 */
export interface FadeOptions {
  /** Fade direction. */
  type: 'in' | 'out';
  /** Start time in seconds; defaults to 0 when a duration is given. */
  startTimeSeconds?: number;
  /** Fade duration in seconds. */
  durationSeconds?: number;
  /** First frame the fade window covers. */
  startFrame?: number;
  /** Number of frames the fade window covers. */
  nbFrames?: number;
  /** Fade colour name (default black for out fades). */
  color?: string;
  /** Fade the alpha channel instead of blending to the colour. */
  alpha?: boolean;
}

/**
 * Builds a video `fade` filter. The Siavash story card fade runs this
 * twice with `alpha: true` so only the card image's alpha ramps.
 *
 * @param options - Direction, window and colour/alpha choice.
 * @returns Filter text such as `fade=t=in:st=12.5:d=0.4:alpha=1`.
 * @throws {CutroomError} `CR-E3003` when no duration is given or a
 *   window value is invalid.
 */
export function fade(options: FadeOptions): string {
  if (options.durationSeconds === undefined && options.nbFrames === undefined) {
    throw invalidFilterArgumentError(
      'fade needs a durationSeconds or nbFrames value.',
      'Pass durationSeconds (with optional startTimeSeconds) or nbFrames (with optional startFrame) to fade.',
    );
  }
  const type = assertOneOf(options.type, ['in', 'out'] as const, 'fade type');
  const parts: string[] = [`t=${type}`];
  if (options.startTimeSeconds !== undefined) {
    parts.push(`st=${formatNonNegativeNumber(options.startTimeSeconds, 'fade startTimeSeconds')}`);
  }
  if (options.durationSeconds !== undefined) {
    parts.push(`d=${formatPositiveNumber(options.durationSeconds, 'fade durationSeconds')}`);
  }
  if (options.color !== undefined) {
    parts.push(`color=${assertToken(options.color, 'fade color', /^[A-Za-z0-9#_]+$/, 'black')}`);
  }
  if (options.alpha !== undefined) {
    parts.push(`alpha=${options.alpha ? '1' : '0'}`);
  }
  if (options.startFrame !== undefined) {
    parts.push(`s=${formatNonNegativeInteger(options.startFrame, 'fade startFrame')}`);
  }
  if (options.nbFrames !== undefined) {
    parts.push(`n=${formatPositiveInteger(options.nbFrames, 'fade nbFrames')}`);
  }
  return `fade=${parts.join(':')}`;
}

/**
 * Builds a `split` filter duplicating the video stream into several
 * labelled outputs. In a {@link FilterGraph} chain the outputs are the
 * labels after the filter; here the count is the only argument.
 *
 * @param outputs - Number of outputs, at least 1.
 * @returns Filter text such as `split=2`.
 * @throws {CutroomError} `CR-E3003` when outputs is not a positive whole number.
 */
export function split(outputs: number): string {
  return `split=${formatPositiveInteger(outputs, 'split outputs')}`;
}

/**
 * Builds a video `sendcmd` filter reading per-frame commands from a
 * file. The animated crop-scale zoom in `composite.ts` uses per-frame
 * scale expressions instead, but a command file is the way to drive
 * filters that only accept commands, so the builder is part of the
 * surface.
 *
 * @param filename - Path to the sendcmd command file.
 * @returns Filter text such as `sendcmd=f=/tmp/zoom.sendcmd`.
 * @throws {CutroomError} `CR-E3003` when the path is empty or holds a
 *   character ffmpeg cannot represent.
 */
export function sendcmd(filename: string): string {
  return `sendcmd=f=${escapeFilterPath(assertNonEmptyString(filename, 'sendcmd filename'))}`;
}

/**
 * Options for {@link subtitles}.
 */
export interface SubtitlesOptions {
  /** Path to the subtitle file. */
  filename: string;
  /** Directory holding the fonts the script references. */
  fontsDir?: string;
  /** Input character encoding name, such as `UTF-8`. */
  charenc?: string;
  /** ASS style override text applied to every event. */
  forceStyle?: string;
}

/**
 * Builds a `subtitles` filter burning a subtitle file into the video.
 * Paths are escaped as filter paths; `forceStyle` is escaped as a
 * filter value, so styles containing commas or colons stay one value.
 *
 * @param options - Subtitle file and optional fonts/encoding/style.
 * @returns Filter text such as `subtitles=/caps.ass:fontsdir=/fonts`.
 * @throws {CutroomError} `CR-E3003` when a path is empty or holds a
 *   character ffmpeg cannot represent.
 */
export function subtitles(options: SubtitlesOptions): string {
  const parts: string[] = [
    escapeFilterPath(assertNonEmptyString(options.filename, 'subtitles filename')),
  ];
  if (options.fontsDir !== undefined) {
    parts.push(
      `fontsdir=${escapeFilterPath(assertNonEmptyString(options.fontsDir, 'subtitles fontsDir'))}`,
    );
  }
  if (options.charenc !== undefined) {
    parts.push(
      `charenc=${assertToken(options.charenc, 'subtitles charenc', /^[A-Za-z0-9_-]+$/, 'UTF-8')}`,
    );
  }
  if (options.forceStyle !== undefined) {
    parts.push(
      `force_style=${escapeFilterValue(assertNonEmptyString(options.forceStyle, 'subtitles forceStyle'), 'subtitles forceStyle')}`,
    );
  }
  return `subtitles=${parts.join(':')}`;
}

/**
 * Options for {@link ass}.
 */
export interface AssOptions {
  /** Path to the `.ass` subtitle script. */
  filename: string;
  /** Directory holding the fonts the script references. */
  fontsDir?: string;
  /** Original video size the script was authored at, such as `1080x1920`. */
  originalSize?: string;
}

/**
 * Builds an `ass` filter rendering an ASS script onto the video. This
 * is the Siavash story form `ass=CAPTIONS:fontsdir=FONTS` with both
 * paths escaped.
 *
 * @param options - ASS file, optional fonts directory and original size.
 * @returns Filter text such as `ass=/edit/captions.ass:fontsdir=/fonts`.
 * @throws {CutroomError} `CR-E3003` when a path is empty, the original
 *   size is not `WxH`, or a value is unrepresentable.
 */
export function ass(options: AssOptions): string {
  const parts: string[] = [
    escapeFilterPath(assertNonEmptyString(options.filename, 'ass filename')),
  ];
  if (options.fontsDir !== undefined) {
    parts.push(
      `fontsdir=${escapeFilterPath(assertNonEmptyString(options.fontsDir, 'ass fontsDir'))}`,
    );
  }
  if (options.originalSize !== undefined) {
    parts.push(
      `original_size=${assertToken(options.originalSize, 'ass originalSize', /^\d+x\d+$/, '1080x1920')}`,
    );
  }
  return `ass=${parts.join(':')}`;
}
