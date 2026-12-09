import { CutroomError, notImplemented } from './findings.js';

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
 * An end-exclusive span of frames on one timeline.
 */
export interface FrameRange {
  start: Frame;
  end: Frame;
}

/**
 * Converts seconds at a file edge to an integer frame.
 *
 * Implemented in P1.02 (rounding rules and the float epsilon live there);
 * until then it refuses with the registered not-implemented finding so a
 * caller can never silently treat seconds as frames.
 *
 * @param seconds - Time in seconds at the edge being converted.
 * @param rate - Rational frame rate of the timeline.
 * @param round - How a fractional frame rounds: `floor`, `ceil`, or
 *   `nearest` with ties to even.
 * @returns The frame number for `seconds` at `rate`.
 * @throws {CutroomError} CR-E0001 until P1.02 lands.
 */
export function secondsToFrame(
  seconds: number,
  rate: Rate,
  round: 'floor' | 'ceil' | 'nearest',
): Frame {
  throw new CutroomError(
    notImplemented(
      `secondsToFrame(${String(seconds)} at ${String(rate.num)}/${String(rate.den)}, ${round})`,
    ),
  );
}

/**
 * Converts an integer frame back to seconds at a human-facing edge.
 *
 * Implemented in P1.02; until then it refuses with the registered
 * not-implemented finding rather than doing float division by guesswork.
 *
 * @param frame - Frame number to convert.
 * @param rate - Rational frame rate of the timeline.
 * @returns `frame` expressed in seconds.
 * @throws {CutroomError} CR-E0001 until P1.02 lands.
 */
export function frameToSeconds(frame: Frame, rate: Rate): number {
  throw new CutroomError(
    notImplemented(`frameToSeconds(${String(frame)} at ${String(rate.num)}/${String(rate.den)})`),
  );
}
