import { CutwrightError } from './findings.js';

/**
 * An integer frame number on a timeline, never seconds (constitution C3).
 *
 * The brand stops a raw second count or a plain `number` from being passed
 * where a frame is meant; only the converters in this module mint one.
 */
export type Frame = number & { readonly __brand: 'Frame' };

/**
 * A rational frame rate: `num / den` frames per second, for example
 * `30 / 1` or the NTSC rate `30000 / 1001`, kept exact instead of float.
 */
export interface Rate {
  num: number;
  den: number;
}

/**
 * An end-exclusive span of frames on one timeline: `start` is included and
 * `end` is the first frame after the span, so an empty range has
 * `start === end` and a one-frame range has `end === start + 1`.
 */
export interface FrameRange {
  start: Frame;
  end: Frame;
}

/**
 * Film rate 24000/1001 (about 23.976 fps): 24 fps slowed by the NTSC
 * factor 1000/1001, so one second of film time spans 24 frames in
 * 1.001 seconds of timeline time.
 */
export const RATE_23_976: Rate = Object.freeze({ num: 24000, den: 1001 });

/**
 * NTSC colour rate 30000/1001 (about 29.97 fps): 30 fps slowed by the
 * NTSC factor 1000/1001, which is why drop-frame counting exists.
 */
export const RATE_29_97: Rate = Object.freeze({ num: 30000, den: 1001 });

/**
 * NTSC rate 60000/1001 (about 59.94 fps): 60 fps slowed by the NTSC
 * factor 1000/1001.
 */
export const RATE_59_94: Rate = Object.freeze({ num: 60000, den: 1001 });

/**
 * The cache-key spelling of one timeline rate: the fraction reduced by
 * its greatest common divisor, so `60/2` and `30/1` key identically
 * while a real rate change (`30000/1001` vs `30/1`) keys differently
 * even for kinds whose params carry no rate of their own.
 *
 * @param rate - Timeline rate to normalize.
 * @returns Reduced `num/den` text.
 */
export function normalizedRateKey(rate: Rate): string {
  const numerator = Math.abs(Math.trunc(rate.num));
  const denominator = Math.abs(Math.trunc(rate.den));
  if (denominator === 0) {
    return `${String(numerator)}/0`;
  }
  let first = numerator;
  let second = denominator;
  while (second !== 0) {
    const remainder = first % second;
    first = second;
    second = remainder;
  }
  const divisor = first === 0 ? 1 : first;
  return `${String(numerator / divisor)}/${String(denominator / divisor)}`;
}

/**
 * Converts seconds at a file edge to an integer frame.
 *
 * Float guard (task P1.02): seconds arrive as IEEE 754 doubles, so an
 * exact frame time such as `frameToSeconds(90, rate)` can land a hair
 * below the exact frame when multiplied back by the rate, and a plain
 * floor would silently drop that frame. To stop that, the position is
 * shifted by 1e-9 seconds of timeline time (converted to frames at
 * `rate`, about 3e-8 frames at 30fps) before rounding: floor adds the
 * guard, ceil subtracts it, and nearest treats positions within the
 * guard of a half frame as ties. Values genuinely more than 1e-9
 * seconds away from a boundary are unaffected.
 *
 * @param seconds - Time in seconds at the edge being converted.
 * @param rate - Rational frame rate of the timeline.
 * @param round - How a fractional frame rounds: `floor`, `ceil`, or
 *   `nearest` with ties to even.
 * @returns The frame number for `seconds` at `rate`.
 * @throws {CutwrightError} CR-E1001 when `seconds` is negative, NaN or
 *   infinite, when `rate` is not a positive-integer rational, when
 *   `round` is none of the three modes, or when the result is not a
 *   finite frame. CR-E1001 is registered by task P1.03.
 */
export function secondsToFrame(
  seconds: number,
  rate: Rate,
  round: 'floor' | 'ceil' | 'nearest',
): Frame {
  assertValidSeconds(seconds);
  assertValidRate(rate);
  const epsilonFrames = (FLOAT_GUARD_SECONDS * rate.num) / rate.den;
  const framePosition = (seconds * rate.num) / rate.den;
  let resultFrame: number;
  switch (round) {
    case 'floor': {
      resultFrame = Math.floor(framePosition + epsilonFrames);
      break;
    }
    case 'ceil': {
      resultFrame = Math.ceil(framePosition - epsilonFrames);
      break;
    }
    case 'nearest': {
      resultFrame = roundNearestTiesToEven(framePosition, epsilonFrames);
      break;
    }
    default: {
      throw invalidTimeError(
        `Rounding mode must be "floor", "ceil" or "nearest"; got ${String(round)}.`,
        'Pass "floor", "ceil" or "nearest" as the rounding mode.',
      );
    }
  }
  if (!Number.isFinite(resultFrame)) {
    throw invalidTimeError(
      `Seconds ${String(seconds)} is too large to convert to a finite frame at this rate.`,
      'Pass a smaller time in seconds.',
    );
  }
  // Normalise -0 (ceil of frame position 0 minus the guard) to frame 0.
  return (resultFrame === 0 ? 0 : resultFrame) as Frame;
}

/**
 * Converts an integer frame back to seconds at a human-facing edge.
 *
 * @param frame - Frame number to convert.
 * @param rate - Rational frame rate of the timeline.
 * @returns `frame` expressed in seconds.
 * @throws {CutwrightError} CR-E1001 when `frame` is negative, fractional,
 *   NaN or infinite, when `rate` is not a positive-integer rational, or
 *   when the result would not be finite. CR-E1001 is registered by P1.03.
 */
export function frameToSeconds(frame: Frame, rate: Rate): number {
  assertValidFrameValue(frame, 'Frame');
  assertValidRate(rate);
  const seconds = (frame * rate.den) / rate.num;
  if (!Number.isFinite(seconds)) {
    throw invalidTimeError(
      `Frame ${String(frame)} is too large to express in finite seconds at this rate.`,
      'Pass a smaller frame number.',
    );
  }
  return seconds;
}

/**
 * Mints a branded frame from a plain integer frame count, for callers that
 * already hold a validated frame number (for example a frame counter in a
 * media tool) rather than a time in seconds.
 *
 * @param value - Whole frame number, greater than or equal to 0.
 * @returns The same count branded as a {@link Frame}.
 * @throws {CutwrightError} CR-E1001 when `value` is negative, fractional,
 *   NaN or infinite.
 */
export function toFrame(value: number): Frame {
  assertValidFrameValue(value, 'Frame value');
  return (value === 0 ? 0 : value) as Frame;
}

/**
 * Builds a frozen end-exclusive frame range.
 *
 * @param start - First frame of the range.
 * @param end - Frame after the last frame of the range; equal to `start`
 *   for an empty range.
 * @returns The frozen range from `start` to `end`.
 * @throws {CutwrightError} CR-E1001 when either frame is invalid or `end`
 *   is before `start`.
 */
export function frameRange(start: Frame, end: Frame): FrameRange {
  return Object.freeze(validatedRange({ start, end }, 'Frame range'));
}

/**
 * Counts the frames in a range: `end - start`, so an empty range has
 * length 0.
 *
 * @param range - Range to measure.
 * @returns Number of frames in `range`.
 * @throws {CutwrightError} CR-E1001 when `range` is not a valid range.
 */
export function rangeLength(range: FrameRange): number {
  const validRange = validatedRange(range, 'Frame range');
  return validRange.end - validRange.start;
}

/**
 * Tests whether a frame lies in a range: from `start` up to but not
 * including `end`, so an empty range contains nothing.
 *
 * @param range - Range to test against.
 * @param frame - Frame to test.
 * @returns True when `start <= frame < end`.
 * @throws {CutwrightError} CR-E1001 when `range` or `frame` is invalid.
 */
export function rangeContains(range: FrameRange, frame: Frame): boolean {
  const validRange = validatedRange(range, 'Frame range');
  assertValidFrameValue(frame, 'Frame');
  return frame >= validRange.start && frame < validRange.end;
}

/**
 * Tests whether two ranges share at least one frame. Touching ranges
 * (one ends where the other starts) and empty ranges overlap nothing.
 *
 * @param first - First range.
 * @param second - Second range.
 * @returns True when the ranges share a frame.
 * @throws {CutwrightError} CR-E1001 when either range is invalid.
 */
export function rangesOverlap(first: FrameRange, second: FrameRange): boolean {
  const firstValid = validatedRange(first, 'First frame range');
  const secondValid = validatedRange(second, 'Second frame range');
  // An empty range overlaps nothing, so compare the shared span directly
  // instead of the non-empty-only two-comparison form.
  return Math.max(firstValid.start, secondValid.start) < Math.min(firstValid.end, secondValid.end);
}

/**
 * Intersects two ranges, returning the shared frames.
 *
 * @param first - First range.
 * @param second - Second range.
 * @returns The frozen intersection, or null when the ranges share no
 *   frame (disjoint, touching, or either range empty).
 * @throws {CutwrightError} CR-E1001 when either range is invalid.
 */
export function intersectRanges(first: FrameRange, second: FrameRange): FrameRange | null {
  const firstValid = validatedRange(first, 'First frame range');
  const secondValid = validatedRange(second, 'Second frame range');
  const start = Math.max(firstValid.start, secondValid.start) as Frame;
  const end = Math.min(firstValid.end, secondValid.end) as Frame;
  if (start >= end) {
    return null;
  }
  return frameRange(start, end);
}

/**
 * Moves a range by a whole number of frames, preserving its length. A
 * negative shift moves the range earlier.
 *
 * @param range - Range to move.
 * @param deltaFrames - Whole frames to move by; negative moves earlier.
 * @returns The frozen shifted range.
 * @throws {CutwrightError} CR-E1001 when `range` is invalid, when
 *   `deltaFrames` is not a whole number, or when the shifted range would
 *   start before frame 0 or overflow to a non-finite frame.
 */
export function shiftRange(range: FrameRange, deltaFrames: number): FrameRange {
  const validRange = validatedRange(range, 'Frame range to shift');
  assertValidShiftDelta(deltaFrames);
  const start = validRange.start + deltaFrames;
  const end = validRange.end + deltaFrames;
  if (start < 0) {
    throw invalidTimeError(
      `Shifting by ${String(deltaFrames)} frames would move the range start before frame 0; got start ${String(validRange.start)}.`,
      'Pass a shift that keeps the range start at or after frame 0.',
    );
  }
  return frameRange(start as Frame, end as Frame);
}

/**
 * Float-error guard for seconds conversions, in seconds (task P1.02).
 * One nanosecond is far above double rounding error for realistic
 * timeline times and far below one frame at any real frame rate, so it
 * repairs exact-frame round trips without moving genuine values.
 */
const FLOAT_GUARD_SECONDS = 1e-9;

/**
 * Finding code for every invalid time input in this module (task P1.02).
 * The `E1xxx` range is schema and lint input errors; the registry entry
 * itself is added by task P1.03.
 */
const INVALID_TIME_CODE = 'CR-E1001';

/**
 * Builds the CR-E1001 error every validation failure in this module
 * throws, with a plain-words message and a one-sentence fix (C4).
 *
 * @param message - What is wrong, naming the offending value.
 * @param hint - The exact fix.
 * @returns The error to throw.
 */
function invalidTimeError(message: string, hint: string): CutwrightError {
  return new CutwrightError({
    code: INVALID_TIME_CODE,
    severity: 'error',
    message,
    hint,
  });
}

/**
 * Tests whether an untrusted value is a positive whole number, for rate
 * numerators and denominators that may arrive from parsed data.
 *
 * @param value - Value to test.
 * @returns True when `value` is a number, an integer, and above 0.
 */
function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Tests whether an untrusted value is a usable frame count.
 *
 * @param value - Value to test.
 * @returns True when `value` is a number, an integer, and at least 0.
 */
function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Validates a rate at the module boundary: rates can be built by callers
 * from preset data, so a malformed one must fail here as CR-E1001 rather
 * than divide by zero or silently scale time (task P1.02).
 *
 * @param rate - Rate to validate.
 * @throws {CutwrightError} CR-E1001 when the rate or either part is invalid.
 */
function assertValidRate(rate: Rate): void {
  const candidate: unknown = rate;
  if (candidate === null || typeof candidate !== 'object') {
    throw invalidTimeError(
      `Frame rate must be an object with num and den; got ${String(candidate)}.`,
      'Pass a rate such as { num: 30, den: 1 } or { num: 30000, den: 1001 } for NTSC.',
    );
  }
  const rateRecord = candidate as { num?: unknown; den?: unknown };
  if (!isPositiveInteger(rateRecord.num)) {
    throw invalidTimeError(
      `Frame rate num must be a positive integer; got ${String(rateRecord.num)}.`,
      'Pass a positive whole numerator, for example 30000 for NTSC 29.97.',
    );
  }
  if (!isPositiveInteger(rateRecord.den)) {
    throw invalidTimeError(
      `Frame rate den must be a positive integer; got ${String(rateRecord.den)}.`,
      'Pass a positive whole denominator, for example 1001 for NTSC 29.97.',
    );
  }
}

/**
 * Validates a time in seconds before conversion.
 *
 * @param seconds - Seconds to validate.
 * @throws {CutwrightError} CR-E1001 when `seconds` is not a finite number
 *   greater than or equal to 0 (negative zero counts as zero).
 */
function assertValidSeconds(seconds: unknown): void {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    throw invalidTimeError(
      `Seconds must be a finite number greater than or equal to 0; got ${String(seconds)}.`,
      'Pass a non-negative time in seconds, for example 1.5 for one and a half seconds.',
    );
  }
}

/**
 * Validates one frame count under a caller-supplied label, so messages
 * name the exact argument that was wrong.
 *
 * @param value - Frame count to validate.
 * @param label - Argument name for the message, for example `Frame`.
 * @throws {CutwrightError} CR-E1001 when `value` is not a whole frame
 *   number greater than or equal to 0.
 */
function assertValidFrameValue(value: unknown, label: string): void {
  if (!isNonNegativeInteger(value)) {
    throw invalidTimeError(
      `${label} must be an integer frame number greater than or equal to 0; got ${String(value)}.`,
      'Pass a whole frame number; convert seconds with secondsToFrame first.',
    );
  }
}

/**
 * Validates a shift amount: unlike a frame count it may be negative, but
 * it must still be a whole number of frames.
 *
 * @param deltaFrames - Shift to validate.
 * @throws {CutwrightError} CR-E1001 when `deltaFrames` is not a whole number.
 */
function assertValidShiftDelta(deltaFrames: unknown): void {
  if (typeof deltaFrames !== 'number' || !Number.isInteger(deltaFrames)) {
    throw invalidTimeError(
      `Shift must be a whole number of frames; got ${String(deltaFrames)}.`,
      'Pass a whole frame shift, negative to move a range earlier.',
    );
  }
}

/**
 * Validates a range at the module boundary and returns a clean copy with
 * branded frames, so every helper works on checked values (task P1.02
 * requires invalid ranges to throw CR-E1001, not compare nonsense).
 *
 * @param range - Range to validate.
 * @param label - Argument name for messages, for example `Frame range`.
 * @returns The validated range as a plain (unfrozen) object.
 * @throws {CutwrightError} CR-E1001 when the range, either frame, or the
 *   start-to-end ordering is invalid.
 */
function validatedRange(range: FrameRange, label: string): FrameRange {
  const candidate: unknown = range;
  if (candidate === null || typeof candidate !== 'object') {
    throw invalidTimeError(
      `${label} must be a frame range object with start and end; got ${String(candidate)}.`,
      'Pass a range built with frameRange(start, end).',
    );
  }
  const rangeRecord = candidate as { start?: unknown; end?: unknown };
  assertValidFrameValue(rangeRecord.start, `${label} start`);
  assertValidFrameValue(rangeRecord.end, `${label} end`);
  const start = rangeRecord.start as Frame;
  const end = rangeRecord.end as Frame;
  if (end < start) {
    throw invalidTimeError(
      `${label} end must be greater than or equal to its start; got start ${String(start)} and end ${String(end)}.`,
      'Pass end equal to or after start, using end equal to start for an empty range.',
    );
  }
  return { start, end };
}

/**
 * Finds every aligned word with exactly this text inside one segment, in
 * timeline order: cue anchors (graphics resolution, task P5.03) and cue
 * QA both select the occurrence-th match from this list, so the rule
 * lives once here. Matching is exact text equality with no
 * normalisation, because a silent rewrite could anchor a cue to the
 * wrong occurrence of a repeated word.
 *
 * @param words - Aligned words on the timeline, in timeline order.
 * @param segmentId - Segment the words were spoken in, such as `L04`.
 * @param text - Word text exactly as aligned.
 * @returns Every matching word, possibly none.
 */
export function matchingWords<W extends { segmentId: string; text: string }>(
  words: readonly W[],
  segmentId: string,
  text: string,
): W[] {
  return words.filter((word) => word.segmentId === segmentId && word.text === text);
}

/**
 * Rounds a frame position to the nearest frame, ties to even (bankers
 * rounding, so repeated half-frame times do not drift in one direction),
 * where positions within `epsilonFrames` of a half frame count as ties
 * to absorb float error (see {@link secondsToFrame}).
 *
 * @param framePosition - Exact frame position, greater than or equal to 0.
 * @param epsilonFrames - Float guard expressed in frames at the rate.
 * @returns The nearest frame, ties to even.
 */
function roundNearestTiesToEven(framePosition: number, epsilonFrames: number): number {
  const lowerFrame = Math.floor(framePosition);
  const fraction = framePosition - lowerFrame;
  if (fraction < 0.5 - epsilonFrames) {
    return lowerFrame;
  }
  if (fraction > 0.5 + epsilonFrames) {
    return lowerFrame + 1;
  }
  return lowerFrame % 2 === 0 ? lowerFrame : lowerFrame + 1;
}
