import type { EditRate, FrameSelection } from './types.js';

/**
 * Frame and seconds conversions at the edit rate (task P10.04).
 *
 * This mirrors the exact arithmetic of `secondsToFrame` and
 * `frameToSeconds` in `@cutwright/core` (`packages/core/src/time.ts`),
 * which the app may not import: the rate is a rational number, a
 * float guard of 1e-9 seconds repairs exact frame times that land a
 * hair below the frame, and invalid input is refused (undefined)
 * instead of thrown, so the player controls can keep the last good
 * frame while a person is typing.
 */

/**
 * Float-error guard in seconds, the same value `time.ts` uses: one
 * nanosecond is far above double rounding error for realistic
 * timeline times and far below one frame at any real frame rate.
 */
const FLOAT_GUARD_SECONDS = 1e-9;

/**
 * Whether a runtime value is a positive whole number.
 *
 * @param value - The value to test.
 * @returns True for integers above 0.
 */
function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Parses a rational edit rate at the boundary (a server reply or a
 * preset value), refusing anything that is not two positive whole
 * numbers, so a fractional fps float can never silently rescale
 * every frame number.
 *
 * @param value - The candidate rate.
 * @returns The rate, or undefined when it is not one.
 */
export function parseEditRate(value: unknown): EditRate | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const candidate = value as { num?: unknown; den?: unknown };
  const numValue = candidate.num;
  const denValue = candidate.den;
  if (!isPositiveInteger(numValue) || !isPositiveInteger(denValue)) {
    return undefined;
  }
  return { num: numValue, den: denValue };
}

/**
 * Converts seconds at an edge (the video clock, a typed range) to an
 * integer frame at the edit rate.
 *
 * @param seconds - Time in seconds.
 * @param rate - The edit rate.
 * @param roundMode - `floor` for a start edge, `ceil` for an end
 *   edge, `nearest` (ties to even) for a playhead position.
 * @returns The frame, or undefined for invalid seconds or rate.
 */
export function secondsToFrame(
  seconds: number,
  rate: EditRate,
  roundMode: 'floor' | 'ceil' | 'nearest',
): number | undefined {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  if (!isPositiveInteger(rate.num) || !isPositiveInteger(rate.den)) {
    return undefined;
  }
  const epsilonFrames = (FLOAT_GUARD_SECONDS * rate.num) / rate.den;
  const framePosition = (seconds * rate.num) / rate.den;
  let frame: number;
  switch (roundMode) {
    case 'floor':
      frame = Math.floor(framePosition + epsilonFrames);
      break;
    case 'ceil':
      frame = Math.ceil(framePosition - epsilonFrames);
      break;
    case 'nearest': {
      const lowerFrame = Math.floor(framePosition);
      const fraction = framePosition - lowerFrame;
      if (fraction < 0.5 - epsilonFrames) {
        frame = lowerFrame;
      } else if (fraction > 0.5 + epsilonFrames) {
        frame = lowerFrame + 1;
      } else {
        frame = lowerFrame % 2 === 0 ? lowerFrame : lowerFrame + 1;
      }
      break;
    }
    default:
      return undefined;
  }
  if (!Number.isFinite(frame)) {
    return undefined;
  }
  // Normalise -0 (ceil of 0 minus the guard) to frame 0.
  return frame === 0 ? 0 : frame;
}

/**
 * Converts an integer frame back to seconds for display.
 *
 * @param frame - Whole frame number.
 * @param rate - The edit rate.
 * @returns Seconds, or undefined for an invalid frame or rate.
 */
export function frameToSeconds(frame: number, rate: EditRate): number | undefined {
  if (!Number.isInteger(frame) || frame < 0) {
    return undefined;
  }
  if (!isPositiveInteger(rate.num) || !isPositiveInteger(rate.den)) {
    return undefined;
  }
  const seconds = (frame * rate.den) / rate.num;
  return Number.isFinite(seconds) ? seconds : undefined;
}

/**
 * Clamps a playhead position to a whole frame inside the timeline:
 * fractions truncate, negatives go to 0, positions past the end go
 * to the last frame, and a timeline with no frames reads frame 0.
 *
 * @param frame - The position to clamp.
 * @param totalFrames - Frames in the timeline (end exclusive).
 * @returns The clamped frame.
 */
export function clampFrame(frame: number, totalFrames: number): number {
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0 || !Number.isFinite(frame)) {
    return 0;
  }
  return Math.min(Math.max(0, Math.trunc(frame)), total - 1);
}

/**
 * Normalizes a candidate selection: fractions truncate, both edges
 * clamp into the timeline, and an empty or inverted span (or a
 * timeline with no frames) is refused.
 *
 * @param start - First selected frame.
 * @param end - First frame after the selection.
 * @param totalFrames - Frames in the timeline.
 * @returns The selection, or undefined when nothing is selected.
 */
export function normalizeFrameRange(
  start: number,
  end: number,
  totalFrames: number,
): FrameSelection | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return undefined;
  }
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0) {
    return undefined;
  }
  const clampedStart = Math.min(Math.max(0, Math.trunc(start)), total);
  const clampedEnd = Math.min(Math.max(0, Math.trunc(end)), total);
  return clampedEnd > clampedStart ? { start: clampedStart, end: clampedEnd } : undefined;
}

/**
 * Converts a seconds span typed or dragged at an edge to the frame
 * selection it covers: the start floors and the end ceils, so every
 * frame the span touches is selected, and exact boundaries (4.0 to
 * 8.0 seconds at 30 fps) store frames 120 to 240.
 *
 * @param startSeconds - Span start in seconds.
 * @param endSeconds - Span end in seconds.
 * @param rate - The edit rate.
 * @param totalFrames - Frames in the timeline.
 * @returns The frame selection, or undefined when invalid or empty.
 */
export function rangeFromSeconds(
  startSeconds: number,
  endSeconds: number,
  rate: EditRate,
  totalFrames: number,
): FrameSelection | undefined {
  const startFrame = secondsToFrame(startSeconds, rate, 'floor');
  const endFrame = secondsToFrame(endSeconds, rate, 'ceil');
  if (startFrame === undefined || endFrame === undefined) {
    return undefined;
  }
  return normalizeFrameRange(startFrame, endFrame, totalFrames);
}
