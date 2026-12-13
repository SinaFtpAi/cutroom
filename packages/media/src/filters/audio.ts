import { CutroomError, finding } from '@cutroom/core';

import { escapeFilterValue } from './escape.js';
import { invalidFilterArgumentError } from './errors.js';
import {
  assertNonEmptyString,
  assertOneOf,
  assertToken,
  formatFilterNumber,
  formatIntegerInRange,
  formatNonNegativeInteger,
  formatNonNegativeNumber,
  formatNumberInRange,
  formatPositiveInteger,
  formatPositiveNumber,
} from './validate.js';

/**
 * Single-input audio filter builders (task P2.03). Each function returns
 * ffmpeg filter text; `atempo` outside the 0.5..2 range returns a comma
 * chain of several `atempo` filters, which the chain joiners and graph
 * accept like any other built filter string. Where Studio's kit scripts
 * run a form in production (`mix.py`, `music.py`) or the Siavash story
 * build does, the output reproduces that form.
 */

/**
 * Options for {@link atrim}. At least one bound is required, and an end
 * must be after its start, for the same reason as video `trim`.
 */
export interface AtrimOptions {
  /** First timestamp to keep, in seconds. */
  startSeconds?: number;
  /** First timestamp to drop, in seconds. */
  endSeconds?: number;
  /** Maximum output duration, in seconds. */
  durationSeconds?: number;
  /** First sample number to keep. */
  startSample?: number;
  /** First sample number to drop. */
  endSample?: number;
}

/**
 * Builds an `atrim` filter keeping one continuous audio section.
 *
 * @param options - Bounds to keep; at least one is required.
 * @returns Filter text such as `atrim=start=12.657:end=38.081`.
 * @throws {CutroomError} `CR-E3003` when no bound is given, a value is
 *   negative, or an end is not after its start.
 */
export function atrim(options: AtrimOptions): string {
  const parts: string[] = [];
  if (options.startSeconds !== undefined) {
    parts.push(`start=${formatNonNegativeNumber(options.startSeconds, 'atrim startSeconds')}`);
  }
  if (options.endSeconds !== undefined) {
    parts.push(`end=${formatNonNegativeNumber(options.endSeconds, 'atrim endSeconds')}`);
  }
  if (options.durationSeconds !== undefined) {
    parts.push(
      `duration=${formatPositiveNumber(options.durationSeconds, 'atrim durationSeconds')}`,
    );
  }
  if (options.startSample !== undefined) {
    parts.push(
      `start_sample=${formatNonNegativeInteger(options.startSample, 'atrim startSample')}`,
    );
  }
  if (options.endSample !== undefined) {
    parts.push(`end_sample=${formatPositiveInteger(options.endSample, 'atrim endSample')}`);
  }
  if (parts.length === 0) {
    throw invalidFilterArgumentError(
      'atrim needs at least one bound.',
      'Pass startSeconds, endSeconds, durationSeconds, startSample or endSample to atrim.',
    );
  }
  if (
    options.startSeconds !== undefined &&
    options.endSeconds !== undefined &&
    options.endSeconds <= options.startSeconds
  ) {
    throw invalidFilterArgumentError(
      'atrim endSeconds must be after startSeconds; got ' +
        `${formatFilterNumber(options.startSeconds, 'atrim startSeconds')} and ` +
        `${formatFilterNumber(options.endSeconds, 'atrim endSeconds')}.`,
      'Pass endSeconds greater than startSeconds.',
    );
  }
  if (
    options.startSample !== undefined &&
    options.endSample !== undefined &&
    options.endSample <= options.startSample
  ) {
    throw invalidFilterArgumentError(
      'atrim endSample must be after startSample; got ' +
        `${formatNonNegativeInteger(options.startSample, 'atrim startSample')} and ` +
        `${formatPositiveInteger(options.endSample, 'atrim endSample')}.`,
      'Pass endSample greater than startSample.',
    );
  }
  return `atrim=${parts.join(':')}`;
}

/**
 * Builds an `asetpts` filter from a raw timestamp expression, escaped
 * as a filter value. The kit music chain resets trimmed audio with
 * `asetpts=PTS-STARTPTS`.
 *
 * @param expression - Timestamp expression, for example `PTS-STARTPTS`.
 * @returns Filter text such as `asetpts=PTS-STARTPTS`.
 * @throws {CutroomError} `CR-E3003` when the expression is empty.
 */
export function asetpts(expression: string): string {
  return `asetpts=${escapeFilterValue(assertNonEmptyString(expression, 'asetpts expression'), 'asetpts expression')}`;
}

/**
 * Fade curve names ffmpeg accepts for `afade` (and `acrossfade`).
 */
export type FadeCurve =
  | 'nofade'
  | 'tri'
  | 'qsin'
  | 'esin'
  | 'hsin'
  | 'log'
  | 'ipar'
  | 'qua'
  | 'cub'
  | 'squ'
  | 'cbr'
  | 'par'
  | 'exp'
  | 'iqsin'
  | 'ihsin'
  | 'dese'
  | 'desi'
  | 'losi'
  | 'sinc'
  | 'isinc'
  | 'quat'
  | 'quatr'
  | 'qsin2'
  | 'hsin2';

const FADE_CURVES: readonly FadeCurve[] = [
  'nofade',
  'tri',
  'qsin',
  'esin',
  'hsin',
  'log',
  'ipar',
  'qua',
  'cub',
  'squ',
  'cbr',
  'par',
  'exp',
  'iqsin',
  'ihsin',
  'dese',
  'desi',
  'losi',
  'sinc',
  'isinc',
  'quat',
  'quatr',
  'qsin2',
  'hsin2',
];

/**
 * Options for {@link afade}. A duration is required, in seconds or in
 * samples, because ffmpeg's zero duration would silently fade nothing.
 */
export interface AfadeOptions {
  /** Fade direction. */
  type: 'in' | 'out';
  /** Start time in seconds; defaults to 0 when a duration is given. */
  startTimeSeconds?: number;
  /** Fade duration in seconds. */
  durationSeconds?: number;
  /** Fade curve shape (default triangular). */
  curve?: FadeCurve;
  /** First sample the fade window covers. */
  startSample?: number;
  /** Number of samples the fade window covers. */
  nbSamples?: number;
}

/**
 * Builds an `afade` filter. The Siavash segment chain fades every shot
 * in and out with this; the kit music tail fades the looped bed out.
 *
 * @param options - Direction, window and curve.
 * @returns Filter text such as `afade=t=out:st=29.996:d=0.004`.
 * @throws {CutroomError} `CR-E3003` when no duration is given, a window
 *   value is invalid, or the curve is unknown.
 */
export function afade(options: AfadeOptions): string {
  if (options.durationSeconds === undefined && options.nbSamples === undefined) {
    throw invalidFilterArgumentError(
      'afade needs a durationSeconds or nbSamples value.',
      'Pass durationSeconds (with optional startTimeSeconds) or nbSamples (with optional startSample) to afade.',
    );
  }
  const type = assertOneOf(options.type, ['in', 'out'] as const, 'afade type');
  const parts: string[] = [`t=${type}`];
  if (options.startTimeSeconds !== undefined) {
    parts.push(`st=${formatNonNegativeNumber(options.startTimeSeconds, 'afade startTimeSeconds')}`);
  }
  if (options.durationSeconds !== undefined) {
    parts.push(`d=${formatPositiveNumber(options.durationSeconds, 'afade durationSeconds')}`);
  }
  if (options.curve !== undefined) {
    parts.push(`curve=${assertOneOf(options.curve, FADE_CURVES, 'afade curve')}`);
  }
  if (options.startSample !== undefined) {
    parts.push(`ss=${formatNonNegativeInteger(options.startSample, 'afade startSample')}`);
  }
  if (options.nbSamples !== undefined) {
    parts.push(`ns=${formatPositiveInteger(options.nbSamples, 'afade nbSamples')}`);
  }
  return `afade=${parts.join(':')}`;
}

/**
 * Width type names for the biquad filters (`highpass`, `lowpass`,
 * `equalizer`): `h` Hz, `q` Q-factor, `o` octave, `s` slope, `k` kHz.
 */
export type BiquadWidthType = 'h' | 'q' | 'o' | 's' | 'k';

const BIQUAD_WIDTH_TYPES: readonly BiquadWidthType[] = ['h', 'q', 'o', 's', 'k'];

/**
 * Options shared by {@link highpass} and {@link lowpass}.
 */
export interface BiquadShelfOptions {
  /** Cutoff frequency in Hz (ffmpeg allows 0, which is a no-op). */
  frequencyHz: number;
  /** Width type (default is ffmpeg's `q`). */
  widthType?: BiquadWidthType;
  /** Width value in the chosen unit. */
  width?: number;
  /** Filter poles: 1 or 2. */
  poles?: number;
  /** Dry/wet mix from 0 to 1 (default 1, fully wet). */
  mix?: number;
}

/**
 * Builds one shelf biquad (`highpass` or `lowpass`) with ffmpeg's short
 * option names, emitting only the options given.
 *
 * @param filterName - `highpass` or `lowpass`.
 * @param options - Cutoff and shaping options.
 * @returns Filter text such as `highpass=f=40`.
 * @throws {CutroomError} `CR-E3003` when the frequency is negative, the
 *   width type is unknown, poles is not 1 or 2, or mix is outside 0..1.
 */
function biquadShelf(filterName: string, options: BiquadShelfOptions): string {
  const parts: string[] = [
    `f=${formatNonNegativeNumber(options.frequencyHz, `${filterName} frequencyHz`)}`,
  ];
  if (options.widthType !== undefined) {
    parts.push(
      `t=${assertOneOf(options.widthType, BIQUAD_WIDTH_TYPES, `${filterName} widthType`)}`,
    );
  }
  if (options.width !== undefined) {
    parts.push(`w=${formatPositiveNumber(options.width, `${filterName} width`)}`);
  }
  if (options.poles !== undefined) {
    parts.push(`p=${formatIntegerInRange(options.poles, 1, 2, `${filterName} poles`)}`);
  }
  if (options.mix !== undefined) {
    parts.push(`m=${formatNumberInRange(options.mix, 0, 1, `${filterName} mix`)}`);
  }
  return `${filterName}=${parts.join(':')}`;
}

/**
 * Builds a `highpass` filter. Studio's bed EQ and the Siavash segment
 * audio both run `highpass=f=HZ`.
 *
 * @param options - Cutoff frequency and optional shaping.
 * @returns Filter text such as `highpass=f=40`.
 * @throws {CutroomError} `CR-E3003` for invalid shaping values (see the
 *   shared shelf builder).
 */
export function highpass(options: BiquadShelfOptions): string {
  return biquadShelf('highpass', options);
}

/**
 * Builds a `lowpass` filter with the same options as {@link highpass}.
 *
 * @param options - Cutoff frequency and optional shaping.
 * @returns Filter text such as `lowpass=f=12000`.
 * @throws {CutroomError} `CR-E3003` for invalid shaping values.
 */
export function lowpass(options: BiquadShelfOptions): string {
  return biquadShelf('lowpass', options);
}

/**
 * Options for {@link equalizer}. The peaking band always emits its width
 * type and width (defaults `q` and 1, the Studio bed-EQ form), because
 * ffmpeg's own defaults for those are the same values spelled out.
 */
export interface EqualizerOptions {
  /** Centre frequency in Hz, above zero. */
  frequencyHz: number;
  /** Gain in dB, positive to boost and negative to cut. */
  gainDb: number;
  /** Width type (default `q`). */
  widthType?: BiquadWidthType;
  /** Width value (default 1). */
  width?: number;
  /** Dry/wet mix from 0 to 1. */
  mix?: number;
}

/**
 * Builds a peaking `equalizer` band in Studio's bed-EQ form
 * `equalizer=f=300:t=q:w=1:g=DB`.
 *
 * @param options - Frequency, gain and optional width/mix.
 * @returns Filter text such as `equalizer=f=300:t=q:w=1:g=-2`.
 * @throws {CutroomError} `CR-E3003` when the frequency is not above
 *   zero, the width type is unknown, or mix is outside 0..1.
 */
export function equalizer(options: EqualizerOptions): string {
  const parts: string[] = [
    `f=${formatPositiveNumber(options.frequencyHz, 'equalizer frequencyHz')}`,
    `t=${assertOneOf(options.widthType ?? 'q', BIQUAD_WIDTH_TYPES, 'equalizer widthType')}`,
    `w=${formatPositiveNumber(options.width ?? 1, 'equalizer width')}`,
    `g=${formatFilterNumber(options.gainDb, 'equalizer gainDb')}`,
  ];
  if (options.mix !== undefined) {
    parts.push(`m=${formatNumberInRange(options.mix, 0, 1, 'equalizer mix')}`);
  }
  return `equalizer=${parts.join(':')}`;
}

/**
 * Builds `atempo` filter text for a tempo factor, chaining stages when
 * the factor is outside the portable 0.5..2 range every ffmpeg build
 * accepts: 4 becomes `atempo=2,atempo=2`, 3 becomes `atempo=2,atempo=1.5`,
 * 0.25 becomes `atempo=0.5,atempo=0.5`. Halving/doubling by powers of two
 * is exact in binary floating point, so chained factors format cleanly.
 * A factor above 1 speeds up (shorter), below 1 slows down.
 *
 * @param factor - Tempo multiplier, above zero.
 * @returns One `atempo` filter or a comma chain of them.
 * @throws {CutroomError} `CR-E3003` when the factor is not a finite
 *   number above zero.
 */
export function atempo(factor: number): string {
  formatPositiveNumber(factor, 'atempo factor');
  const factors: number[] = [];
  let remaining = factor;
  while (remaining > 2) {
    factors.push(2);
    remaining /= 2;
  }
  while (remaining < 0.5) {
    factors.push(0.5);
    remaining /= 0.5;
  }
  factors.push(remaining);
  return factors.map((stage) => `atempo=${formatFilterNumber(stage, 'atempo factor')}`).join(',');
}

/**
 * How `amix` decides the mixed stream's duration.
 */
export type AmixDuration = 'longest' | 'shortest' | 'first';

/**
 * Options for {@link amix}.
 */
export interface AmixOptions {
  /** Number of input streams to mix, at least 1. */
  inputs: number;
  /** Duration rule (ffmpeg default is longest). */
  duration?: AmixDuration;
  /** Per-input weights; when given there must be one per input. */
  weights?: readonly number[];
  /** Renormalise downward as inputs drop out (default true in ffmpeg). */
  normalize?: boolean;
  /** Seconds over which to renormalise when an input ends. */
  dropoutTransitionSeconds?: number;
}

/**
 * Builds an `amix` filter for mixing voice, bed and effects buses. The
 * weights list is space-separated inside the value, so it is quoted as
 * one filter value (`weights='1 0.5'`).
 *
 * @param options - Input count and mixing behaviour.
 * @returns Filter text such as `amix=inputs=2`.
 * @throws {CutroomError} `CR-E3003` when inputs is not a positive whole
 *   number, the weights count differs from inputs, or a value is invalid.
 */
export function amix(options: AmixOptions): string {
  const inputsText = formatPositiveInteger(options.inputs, 'amix inputs');
  const parts: string[] = [`inputs=${inputsText}`];
  if (options.duration !== undefined) {
    parts.push(
      `duration=${assertOneOf(options.duration, ['longest', 'shortest', 'first'] as const, 'amix duration')}`,
    );
  }
  if (options.weights !== undefined) {
    if (options.weights.length !== options.inputs) {
      throw invalidFilterArgumentError(
        `amix weights must have one entry per input; got ${String(options.weights.length)} weights for ${String(options.inputs)} inputs.`,
        'Pass exactly one weight per amix input.',
      );
    }
    const weightsText = options.weights
      .map((weight, index) => formatFilterNumber(weight, `amix weights[${String(index)}]`))
      .join(' ');
    parts.push(`weights=${escapeFilterValue(weightsText, 'amix weights')}`);
  }
  if (options.normalize !== undefined) {
    parts.push(`normalize=${options.normalize ? '1' : '0'}`);
  }
  if (options.dropoutTransitionSeconds !== undefined) {
    parts.push(
      `dropout_transition=${formatNonNegativeNumber(options.dropoutTransitionSeconds, 'amix dropoutTransitionSeconds')}`,
    );
  }
  return `amix=${parts.join(':')}`;
}

/**
 * Loudnorm target shared by the measure and apply forms. Ranges are
 * ffmpeg's own: integrated loudness -70..-5 LUFS, true peak -9..0 dBTP,
 * loudness range 1..50 LU. Studio masters to -14 LUFS, -1.5 dBTP, LRA 11.
 */
export interface LoudnormTarget {
  /** Integrated loudness target in LUFS. */
  integratedLufs: number;
  /** True-peak ceiling in dBTP. */
  truePeakDb: number;
  /** Loudness range target in LU (default 11, Studio's master value). */
  loudnessRange?: number;
  /** Treat a mono input as dual-mono (only when given). */
  dualMono?: boolean;
}

/**
 * Builds the first-pass `loudnorm` measurement filter, which prints the
 * input statistics as JSON on stderr (`print_format=json`) while
 * passing audio through. This is the exact measure form both Studio
 * mastering scripts run.
 *
 * @param target - Loudness target.
 * @returns Filter text such as
 *   `loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json`.
 * @throws {CutroomError} `CR-E3003` when a target value is outside
 *   ffmpeg's accepted ranges.
 */
export function loudnormMeasure(target: LoudnormTarget): string {
  const parts = [
    `I=${formatNumberInRange(target.integratedLufs, -70, -5, 'loudnorm integratedLufs')}`,
    `TP=${formatNumberInRange(target.truePeakDb, -9, 0, 'loudnorm truePeakDb')}`,
    `LRA=${formatNumberInRange(target.loudnessRange ?? 11, 1, 50, 'loudnorm loudnessRange')}`,
  ];
  if (target.dualMono !== undefined) {
    parts.push(`dual_mono=${target.dualMono ? 'true' : 'false'}`);
  }
  parts.push('print_format=json');
  return `loudnorm=${parts.join(':')}`;
}

/**
 * One loudnorm first-pass measurement, as printed in the JSON report.
 * Values feed {@link loudnormApply} unchanged; ranges follow ffmpeg's
 * accepted option ranges (silent input measuring -inf is rejected here
 * and must be handled by the caller before mastering).
 */
export interface LoudnormMeasurement {
  /** Measured integrated loudness (`measured_I`), -99..0 LUFS. */
  measuredIntegratedLufs: number;
  /** Measured true peak (`measured_TP`), -99..99 dBTP. */
  measuredTruePeakDb: number;
  /** Measured loudness range (`measured_LRA`), 0..99 LU. */
  measuredLoudnessRange: number;
  /** Measured absolute threshold (`measured_thresh`), -99..0 LUFS. */
  measuredThresholdLufs: number;
  /** Target offset gain (`offset`), -99..99 dB. */
  targetOffsetDb: number;
}

/**
 * Loudnorm target for {@link loudnormApply}, with the linear-mode flag.
 */
export interface LoudnormApplyTarget extends LoudnormTarget {
  /** Normalise linearly when possible (default true, Studio's form). */
  linear?: boolean;
}

/**
 * Builds the second-pass `loudnorm` apply filter from a first-pass
 * measurement, in Studio's option order with `linear=true` by default.
 *
 * @param target - Loudness target and linear flag.
 * @param measurement - Numbers from the measure pass JSON report.
 * @returns Filter text carrying every `measured_*` value and the offset.
 * @throws {CutroomError} `CR-E3003` when a target or measured value is
 *   outside ffmpeg's accepted ranges.
 */
export function loudnormApply(
  target: LoudnormApplyTarget,
  measurement: LoudnormMeasurement,
): string {
  const parts = [
    `I=${formatNumberInRange(target.integratedLufs, -70, -5, 'loudnorm integratedLufs')}`,
    `TP=${formatNumberInRange(target.truePeakDb, -9, 0, 'loudnorm truePeakDb')}`,
    `LRA=${formatNumberInRange(target.loudnessRange ?? 11, 1, 50, 'loudnorm loudnessRange')}`,
    `measured_I=${formatNumberInRange(measurement.measuredIntegratedLufs, -99, 0, 'loudnorm measuredIntegratedLufs')}`,
    `measured_TP=${formatNumberInRange(measurement.measuredTruePeakDb, -99, 99, 'loudnorm measuredTruePeakDb')}`,
    `measured_LRA=${formatNumberInRange(measurement.measuredLoudnessRange, 0, 99, 'loudnorm measuredLoudnessRange')}`,
    `measured_thresh=${formatNumberInRange(measurement.measuredThresholdLufs, -99, 0, 'loudnorm measuredThresholdLufs')}`,
    `offset=${formatNumberInRange(measurement.targetOffsetDb, -99, 99, 'loudnorm targetOffsetDb')}`,
  ];
  if (target.dualMono !== undefined) {
    parts.push(`dual_mono=${target.dualMono ? 'true' : 'false'}`);
  }
  parts.push(`linear=${(target.linear ?? true) ? 'true' : 'false'}`);
  return `loudnorm=${parts.join(':')}`;
}

/**
 * Builds a registered error for one loudnorm report parse failure. The
 * parser lives beside {@link loudnormMeasure} and {@link loudnormApply}
 * (task P3.08 review, finding 11) so every loudnorm consumer shares one
 * report reader instead of importing a parser from an unrelated node.
 *
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function loudnormReportFailure(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding('CR-E3003', { message, hint, data }));
}

/**
 * Parses one loudnorm measurement report from ffmpeg stderr lines.
 * ffmpeg prefixes every report line with its filter label (such as
 * `[Parsed_loudnorm_0 @ 0x...]`); the prefix is stripped per line the
 * way the silence lines are stripped in this package, and the JSON
 * object is anchored to that report header (or, when no header line
 * survives, to the `"input_i"` field) so braces in earlier log lines
 * such as an input path containing `{draft}` are never mistaken for
 * the report. The report
 * carries strings that may be `-inf` for silent input, which `Number`
 * turns into `NaN` and which this parser refuses: mastering silence to
 * a loudness target is meaningless and must fail loudly instead.
 *
 * @param lines - Stderr lines collected during the measurement pass.
 * @returns The measurement in {@link LoudnormMeasurement} shape.
 * @throws {CutroomError} CR-E3003 when no report is present or a value
 *   is missing or not finite.
 */
export function parseLoudnormMeasurement(lines: readonly string[]): LoudnormMeasurement {
  const stripped = lines.map((line) => line.replace(/^\[[^\]]*\]\s*/, ''));
  const joined = stripped.join('\n');
  // Anchor extraction to the loudnorm report itself (finding 8): an
  // input path printed earlier on stderr may contain braces such as
  // `{draft}`, so the first `{` in the whole log is not the report.
  // The report header line carries `[Parsed_loudnorm_...]`; when no
  // such line survives, anchor on the `"input_i"` field instead and
  // take the `{` that opens its object.
  const headerLineIndex = lines.findIndex((line) => line.includes('[Parsed_loudnorm'));
  let openBrace: number;
  if (headerLineIndex >= 0) {
    const headerOffset = stripped
      .slice(0, headerLineIndex)
      .reduce((offset, line) => offset + line.length + 1, 0);
    const headerBrace = stripped.slice(headerLineIndex).join('\n').indexOf('{');
    openBrace = headerBrace < 0 ? -1 : headerOffset + headerBrace;
  } else {
    const inputFieldIndex = joined.indexOf('"input_i"');
    openBrace = inputFieldIndex < 0 ? -1 : joined.lastIndexOf('{', inputFieldIndex);
  }
  const closeBrace = openBrace < 0 ? -1 : joined.indexOf('}', openBrace);
  if (openBrace < 0 || closeBrace <= openBrace) {
    throw loudnormReportFailure(
      'The loudnorm measurement pass printed no JSON report.',
      'Run the measurement again so ffmpeg prints its loudnorm report, or check that the input audio is audible.',
      { reason: 'loudnorm-report-missing' },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(joined.slice(openBrace, closeBrace + 1)) as unknown;
  } catch (error) {
    throw new CutroomError(
      finding('CR-E3003', {
        message: 'The loudnorm measurement report is not valid JSON.',
        hint: 'Run the measurement again so ffmpeg prints a clean loudnorm report.',
        data: { reason: 'loudnorm-report-invalid' },
      }),
      { cause: error },
    );
  }
  const report = parsedJson as Record<string, unknown>;
  const readValue = (field: string): number => {
    const raw = report[field];
    // A blank string is missing data, not zero: Number('') === 0 would
    // silently master to a bogus measurement (task P3.08 review fix).
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw)
          : Number.NaN;
    if (!Number.isFinite(value)) {
      throw loudnormReportFailure(
        `Loudnorm measurement field "${field}" is missing or not finite (got ${String(raw)}).`,
        'Give the audio chain audible audio to master; silent input measures -inf and cannot be loudness-matched.',
        {
          reason: 'loudnorm-value-invalid',
          field,
          value: typeof raw === 'string' || typeof raw === 'number' ? raw : null,
        },
      );
    }
    return value;
  };
  return {
    measuredIntegratedLufs: readValue('input_i'),
    measuredTruePeakDb: readValue('input_tp'),
    measuredLoudnessRange: readValue('input_lra'),
    measuredThresholdLufs: readValue('input_thresh'),
    targetOffsetDb: readValue('target_offset'),
  };
}

/**
 * Builds an `aresample` filter forcing an exact output sample rate, the
 * `aresample=48000` step both Studio mastering scripts end their chains
 * with.
 *
 * @param sampleRate - Output sample rate in Hz, a positive whole number.
 * @returns Filter text such as `aresample=48000`.
 * @throws {CutroomError} `CR-E3003` when the rate is not positive.
 */
export function aresample(sampleRate: number): string {
  return `aresample=${formatPositiveInteger(sampleRate, 'aresample sampleRate')}`;
}

/**
 * Options for {@link aformat}. At least one list is required; each list
 * names the allowed values ffmpeg may pick from, joined with `|`.
 */
export interface AformatOptions {
  /** Allowed channel layouts, such as `stereo` or `mono`. */
  channelLayouts?: readonly string[];
  /** Allowed sample rates in Hz. */
  sampleRates?: readonly number[];
  /** Allowed sample formats, such as `fltp`. */
  sampleFormats?: readonly string[];
}

/**
 * Builds an `aformat` filter negotiating the stream format. The kit
 * music chain uses `aformat=channel_layouts=stereo` before looping the
 * bed section.
 *
 * @param options - Allowed layouts, rates and formats; one list required.
 * @returns Filter text such as `aformat=channel_layouts=stereo`.
 * @throws {CutroomError} `CR-E3003` when no list is given, a list is
 *   empty, or a token/rate is invalid.
 */
export function aformat(options: AformatOptions): string {
  const parts: string[] = [];
  if (options.sampleFormats !== undefined) {
    if (options.sampleFormats.length === 0) {
      throw invalidFilterArgumentError(
        'aformat sampleFormats must not be empty.',
        'Pass at least one sample format, or omit sampleFormats.',
      );
    }
    const formats = options.sampleFormats.map((entry) =>
      assertToken(entry, 'aformat sampleFormats entry', /^[A-Za-z0-9_]+$/, 'fltp'),
    );
    parts.push(`sample_fmts=${formats.join('|')}`);
  }
  if (options.sampleRates !== undefined) {
    if (options.sampleRates.length === 0) {
      throw invalidFilterArgumentError(
        'aformat sampleRates must not be empty.',
        'Pass at least one sample rate, or omit sampleRates.',
      );
    }
    const rates = options.sampleRates.map((rate, index) =>
      formatPositiveInteger(rate, `aformat sampleRates[${String(index)}]`),
    );
    parts.push(`sample_rates=${rates.join('|')}`);
  }
  if (options.channelLayouts !== undefined) {
    if (options.channelLayouts.length === 0) {
      throw invalidFilterArgumentError(
        'aformat channelLayouts must not be empty.',
        'Pass at least one channel layout, or omit channelLayouts.',
      );
    }
    const layouts = options.channelLayouts.map((entry) =>
      assertToken(entry, 'aformat channelLayouts entry', /^[A-Za-z0-9_]+$/, 'stereo'),
    );
    parts.push(`channel_layouts=${layouts.join('|')}`);
  }
  if (parts.length === 0) {
    throw invalidFilterArgumentError(
      'aformat needs channelLayouts, sampleRates or sampleFormats.',
      'Pass at least one allowed-values list to aformat.',
    );
  }
  return `aformat=${parts.join(':')}`;
}

/**
 * Builds an `asplit` filter duplicating the audio stream into several
 * labelled outputs. The kit music chain splits the stretched bed
 * section into loop copies with this.
 *
 * @param outputs - Number of outputs, at least 1.
 * @returns Filter text such as `asplit=3`.
 * @throws {CutroomError} `CR-E3003` when outputs is not a positive whole number.
 */
export function asplit(outputs: number): string {
  return `asplit=${formatPositiveInteger(outputs, 'asplit outputs')}`;
}

/**
 * Options for {@link acrossfade}.
 */
export interface AcrossfadeOptions {
  /** Crossfade duration in seconds, zero or above. */
  durationSeconds: number;
  /** Fade curve for the outgoing stream. */
  curve1?: FadeCurve;
  /** Fade curve for the incoming stream. */
  curve2?: FadeCurve;
  /** Overlap the streams (ffmpeg default) when true. */
  overlap?: boolean;
}

/**
 * Builds an `acrossfade` filter joining two audio streams with a short
 * crossfade, the loop seams in the kit music bed
 * (`acrossfade=d=0.01:c1=tri:c2=tri`).
 *
 * @param options - Duration and fade curves.
 * @returns Filter text such as `acrossfade=d=0.01:c1=tri:c2=tri`.
 * @throws {CutroomError} `CR-E3003` when the duration is negative or a
 *   curve value is unknown.
 */
export function acrossfade(options: AcrossfadeOptions): string {
  const parts: string[] = [
    `d=${formatNonNegativeNumber(options.durationSeconds, 'acrossfade durationSeconds')}`,
  ];
  if (options.curve1 !== undefined) {
    parts.push(`c1=${assertOneOf(options.curve1, FADE_CURVES, 'acrossfade curve1')}`);
  }
  if (options.curve2 !== undefined) {
    parts.push(`c2=${assertOneOf(options.curve2, FADE_CURVES, 'acrossfade curve2')}`);
  }
  if (options.overlap !== undefined) {
    parts.push(`overlap=${options.overlap ? '1' : '0'}`);
  }
  return `acrossfade=${parts.join(':')}`;
}

/**
 * Options for {@link alimiter}. Ranges follow ffmpeg's documented
 * option ranges.
 */
export interface AlimiterOptions {
  /** Output ceiling as a linear limit from 0.0625 to 1. */
  limit: number;
  /** Attack time (default 5 in ffmpeg). */
  attack?: number;
  /** Release time (default 50 in ffmpeg). */
  release?: number;
  /**
   * Auto-level mode: `false` emits Studio's `level=disabled`, `true`
   * emits `level=true`, and omitting it leaves ffmpeg's default on.
   */
  autoLevel?: boolean;
  /**
   * Lookahead latency compensation: `true` emits `latency=1`, so the
   * limiter's lookahead delay is compensated in the timestamps and
   * the mastered audio stays sample-aligned with its picture;
   * `false` emits `latency=0`; omitting it leaves ffmpeg's default.
   */
  latency?: boolean;
}

/**
 * Builds an `alimiter` lookahead limiter, the master safety stage in
 * kit `mix.py` before loudnorm (`alimiter=limit=0.89:attack=2:release=60:level=disabled`).
 *
 * @param options - Limit ceiling and optional timing/level mode.
 * @returns Filter text such as `alimiter=limit=0.89:attack=2:release=60:level=disabled`.
 * @throws {CutroomError} `CR-E3003` when a value is outside ffmpeg's ranges.
 */
export function alimiter(options: AlimiterOptions): string {
  const parts: string[] = [
    `limit=${formatNumberInRange(options.limit, 0.0625, 1, 'alimiter limit')}`,
  ];
  if (options.attack !== undefined) {
    parts.push(`attack=${formatNumberInRange(options.attack, 0.1, 80, 'alimiter attack')}`);
  }
  if (options.release !== undefined) {
    parts.push(`release=${formatNumberInRange(options.release, 1, 8000, 'alimiter release')}`);
  }
  if (options.autoLevel !== undefined) {
    parts.push(`level=${options.autoLevel ? 'true' : 'disabled'}`);
  }
  if (options.latency !== undefined) {
    parts.push(`latency=${options.latency ? '1' : '0'}`);
  }
  return `alimiter=${parts.join(':')}`;
}

/**
 * Options for {@link ebur128}.
 */
export interface Ebur128Options {
  /** Enable true-peak measurement (`peak=true`). */
  truePeak?: boolean;
}

/**
 * Builds an `ebur128` loudness measurement filter. Studio's `mix.py`
 * measures voice, bed and master with it, including the
 * `ebur128=peak=true` summary form. The filter passes audio through;
 * callers read the measurement from stderr.
 *
 * @param options - Optional true-peak mode.
 * @returns Filter text such as `ebur128=peak=true` or bare `ebur128`.
 */
export function ebur128(options?: Ebur128Options): string {
  if (options?.truePeak === true) {
    return 'ebur128=peak=true';
  }
  return 'ebur128';
}
