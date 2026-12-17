import { assertFiniteNumber, invalidArgumentError } from './runtime-errors.js';
import type { EasingFunction } from './runtime-easing.js';

/**
 * Options for {@link interpolate}, the task's `{easing, clamp}` pair:
 * one easing for every segment, or one easing per segment.
 */
export interface InterpolateOptions {
  /** Easing for segment-local progress, or one easing per segment. */
  easing?: EasingFunction | readonly EasingFunction[];
  /**
   * Hold the end values outside the input range (the default), or
   * extend with the first and last segment slopes when false.
   */
  clamp?: boolean;
}

/**
 * Validates one interpolate range pair and returns plain copies.
 *
 * @param inputRange - Rising stop positions (usually frames).
 * @param outputRange - Stop values to map between.
 * @returns The validated ranges as plain arrays.
 * @throws {CutwrightRuntimeError} When the ranges differ in length, hold fewer
 *   than two stops, contain non-finite numbers, or are not strictly
 *   increasing on the input side.
 */
function validatedInterpolateRanges(
  inputRange: readonly number[],
  outputRange: readonly number[],
): { inputStops: readonly number[]; outputStops: readonly number[] } {
  if (inputRange.length !== outputRange.length) {
    throw invalidArgumentError(
      `interpolate input and output ranges must have the same length; got ${String(inputRange.length)} inputs and ${String(outputRange.length)} outputs.`,
    );
  }
  if (inputRange.length < 2) {
    throw invalidArgumentError(
      `interpolate needs at least two stops; got ${String(inputRange.length)}.`,
    );
  }
  for (const stopValue of [...inputRange, ...outputRange]) {
    assertFiniteNumber(stopValue, 'interpolate stop');
  }
  for (let stopIndex = 1; stopIndex < inputRange.length; stopIndex += 1) {
    const previousStop = inputRange[stopIndex - 1] ?? Number.NaN;
    const currentStop = inputRange[stopIndex] ?? Number.NaN;
    if (currentStop <= previousStop) {
      throw invalidArgumentError(
        `interpolate input stops must be strictly increasing; stop ${String(stopIndex)} (${String(currentStop)}) does not rise past stop ${String(stopIndex - 1)} (${String(previousStop)}).`,
      );
    }
  }
  return { inputStops: inputRange, outputStops: outputRange };
}

/**
 * Maps a frame through a keyframed range, the runtime's version of
 * the researched `interpolate()` semantics: linear between stops,
 * clamped to the end values outside the input range unless `clamp`
 * is false (then the end slopes extend), with one easing applied to
 * each segment's local progress or one easing per segment. Frames
 * may be fractional for sub-frame smoothness; stop positions are
 * usually integer frames.
 *
 * Size reason (quality section 1): range validation, easing
 * resolution, clamping/extension, and segment lookup stay together
 * because they are one ordered pass over the same validated stops;
 * the ends cannot be checked before the ranges exist, and the
 * segment search needs the clamped frame.
 *
 * @param frame - Frame (or other x position) to map.
 * @param inputRange - Strictly increasing stop positions.
 * @param outputRange - Values at the stops, same length as the input.
 * @param options - Easing choice and clamp behaviour.
 * @returns The mapped value.
 * @throws {CutwrightRuntimeError} When the ranges are malformed, the frame is
 *   not finite, or a per-segment easing array has the wrong length.
 */
export function interpolate(
  frame: number,
  inputRange: readonly number[],
  outputRange: readonly number[],
  options: InterpolateOptions = {},
): number {
  assertFiniteNumber(frame, 'frame');
  const { inputStops, outputStops } = validatedInterpolateRanges(inputRange, outputRange);
  const segmentCount = inputStops.length - 1;
  const easingOption = options.easing;
  let segmentEasings: readonly EasingFunction[] | undefined;
  let singleEasing: EasingFunction | undefined;
  // typeof narrows the function-or-array union where Array.isArray
  // cannot: a readonly easing array is not an `any[]` to the guard.
  if (typeof easingOption === 'function') {
    singleEasing = easingOption;
  } else if (Array.isArray(easingOption)) {
    if (easingOption.length !== segmentCount) {
      throw invalidArgumentError(
        `interpolate needs one easing per segment (${String(segmentCount)} segments); got ${String(easingOption.length)} easings.`,
      );
    }
    segmentEasings = easingOption;
  }
  const firstInputStop = inputStops[0] ?? 0;
  const firstOutputStop = outputStops[0] ?? 0;
  const lastInputStop = inputStops[segmentCount] ?? firstInputStop;
  const lastOutputStop = outputStops[segmentCount] ?? firstOutputStop;
  const shouldClamp = options.clamp ?? true;
  if (frame <= firstInputStop) {
    if (shouldClamp || frame === firstInputStop) {
      return firstOutputStop;
    }
    const firstSegmentSlope =
      ((outputStops[1] ?? firstOutputStop) - firstOutputStop) /
      ((inputStops[1] ?? firstInputStop) - firstInputStop);
    return firstOutputStop + firstSegmentSlope * (frame - firstInputStop);
  }
  if (frame >= lastInputStop) {
    if (shouldClamp || frame === lastInputStop) {
      return lastOutputStop;
    }
    const lastSegmentSlope =
      (lastOutputStop - (outputStops[segmentCount - 1] ?? lastOutputStop)) /
      (lastInputStop - (inputStops[segmentCount - 1] ?? lastInputStop));
    return lastOutputStop + lastSegmentSlope * (frame - lastInputStop);
  }
  let segmentIndex = 0;
  while (segmentIndex < segmentCount - 1) {
    const nextStop = inputStops[segmentIndex + 1] ?? lastInputStop;
    if (frame < nextStop) {
      break;
    }
    segmentIndex += 1;
  }
  const segmentStartInput = inputStops[segmentIndex] ?? firstInputStop;
  const segmentEndInput = inputStops[segmentIndex + 1] ?? lastInputStop;
  const segmentStartOutput = outputStops[segmentIndex] ?? firstOutputStop;
  const segmentEndOutput = outputStops[segmentIndex + 1] ?? lastOutputStop;
  const localProgress = (frame - segmentStartInput) / (segmentEndInput - segmentStartInput);
  const segmentEasing = segmentEasings?.[segmentIndex] ?? singleEasing;
  const easedProgress = segmentEasing === undefined ? localProgress : segmentEasing(localProgress);
  return segmentStartOutput + (segmentEndOutput - segmentStartOutput) * easedProgress;
}
