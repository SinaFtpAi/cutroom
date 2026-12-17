import {
  assertFiniteNumber,
  assertPositiveNumber,
  invalidArgumentError,
} from './runtime-errors.js';

/**
 * A pure function of one frame: the unit every timing combinator
 * below composes. Block draw code is a frame function of the frame
 * `seek` hands it.
 */
export type FrameFunction<T> = (frame: number) => T;

/**
 * Shifts a frame function later by a whole-or-fractional frame
 * count (negative counts shift it earlier). The wrapped function
 * sees negative local frames before its start, exactly as it would
 * if the page sought there, so entrances can use progress curves
 * that are already defined below zero.
 *
 * @param frameFunction - Function to shift.
 * @param delayFrames - Frames to shift by; may be negative.
 * @returns The shifted frame function.
 * @throws {CutwrightRuntimeError} When delayFrames is not a finite number.
 */
export function delay<T>(frameFunction: FrameFunction<T>, delayFrames: number): FrameFunction<T> {
  assertFiniteNumber(delayFrames, 'delay frames');
  return (frame: number) => frameFunction(frame - delayFrames);
}

/**
 * Runs several frame functions at the same frame and collects their
 * values as a tuple, for drawing independent properties together:
 * `all(moveX, fadeIn, scaleIn)(frame)`.
 *
 * @param frameFunctions - Functions to run together.
 * @returns A frame function returning one value per function.
 */
export function all<TFunctions extends readonly FrameFunction<unknown>[]>(
  ...frameFunctions: TFunctions
): FrameFunction<{
  -readonly [FunctionIndex in keyof TFunctions]: ReturnType<TFunctions[FunctionIndex]>;
}> {
  return (frame: number) =>
    frameFunctions.map((frameFunction) => frameFunction(frame)) as unknown as {
      -readonly [FunctionIndex in keyof TFunctions]: ReturnType<TFunctions[FunctionIndex]>;
    };
}

/**
 * One step of a {@link sequence}: what to run, and for how many
 * frames it owns the timeline before the next step starts.
 */
export interface SequenceStep<T> {
  /** Frames this step spans; the step ends at its start plus this. */
  durationInFrames: number;
  /** Draw function receiving the step-local frame (0 at its start). */
  run: FrameFunction<T>;
}

/**
 * Plays steps back to back: each step receives its step-local frame
 * (0 at its own start) while the frame falls inside its span, steps
 * are half-open (a frame exactly at a boundary belongs to the next
 * step), and frames before the first step or at/after the last
 * step's end yield `undefined` so callers can hide the element.
 *
 * @param steps - Ordered steps with their spans.
 * @returns A frame function returning the active step's value.
 * @throws {CutwrightRuntimeError} When a step duration is not a positive finite
 *   number of frames.
 */
export function sequence<T>(steps: readonly SequenceStep<T>[]): FrameFunction<T | undefined> {
  for (const step of steps) {
    assertFiniteNumber(step.durationInFrames, 'durationInFrames');
    if (step.durationInFrames <= 0) {
      throw invalidArgumentError(
        `durationInFrames must be greater than 0 for every sequence step; got ${String(step.durationInFrames)}.`,
      );
    }
  }
  return (frame: number) => {
    if (frame < 0) {
      return undefined;
    }
    let stepStartFrame = 0;
    for (const step of steps) {
      const stepEndFrame = stepStartFrame + step.durationInFrames;
      if (frame < stepEndFrame) {
        return step.run(frame - stepStartFrame);
      }
      stepStartFrame = stepEndFrame;
    }
    return undefined;
  };
}

/**
 * Repeats a frame function on a fixed period: the local frame is
 * the frame modulo the period (so each loop restarts at the period
 * boundary), frames before 0 pass through negative to the wrapped
 * function, and with a finite iteration count frames at or after
 * the last loop's end yield `undefined`.
 *
 * @param frameFunction - Function to repeat.
 * @param periodFrames - Frames per loop; must be above 0.
 * @param iterations - Loop count, or Infinity (the default).
 * @returns The looping frame function.
 * @throws {CutwrightRuntimeError} When the period is not positive and finite,
 *   or iterations is neither Infinity nor a positive whole number.
 */
export function loop<T>(
  frameFunction: FrameFunction<T>,
  periodFrames: number,
  iterations: number = Number.POSITIVE_INFINITY,
): FrameFunction<T | undefined> {
  assertPositiveNumber(periodFrames, 'period frames');
  if (iterations !== Number.POSITIVE_INFINITY) {
    if (!Number.isInteger(iterations) || iterations <= 0) {
      throw invalidArgumentError(
        `iterations must be a positive whole number or Infinity; got ${String(iterations)}.`,
      );
    }
  }
  const totalFrames =
    iterations === Number.POSITIVE_INFINITY ? undefined : periodFrames * iterations;
  return (frame: number) => {
    assertFiniteNumber(frame, 'frame');
    if (frame < 0) {
      return frameFunction(frame);
    }
    if (totalFrames !== undefined && frame >= totalFrames) {
      return undefined;
    }
    return frameFunction(frame % periodFrames);
  };
}

/**
 * A seed for {@link random}: a number (floored and wrapped to 32
 * bits) or a string (hashed with FNV-1a), so authors can seed from
 * a segment id or a word text.
 */
export type RandomSeed = number | string;

/**
 * Hashes a seed to the PRNG's starting 32-bit state.
 *
 * @param seed - Numeric or string seed.
 * @returns Unsigned 32-bit starting state.
 * @throws {CutwrightRuntimeError} When a numeric seed is not finite.
 */
function seedState(seed: RandomSeed): number {
  if (typeof seed === 'string') {
    // FNV-1a: each character folds into the state multiplicatively,
    // so nearby strings such as segment ids still spread apart.
    let state = 2166136261;
    for (let characterIndex = 0; characterIndex < seed.length; characterIndex += 1) {
      state ^= seed.charCodeAt(characterIndex);
      state = Math.imul(state, 16777619);
    }
    return state >>> 0;
  }
  assertFiniteNumber(seed, 'random seed');
  return Math.floor(seed) >>> 0;
}

/**
 * Creates a seeded pseudo-random stream: the same seed always
 * produces the same sequence, on every engine, which is what makes
 * particle layouts and jitter reproducible frame-after-frame and
 * render-after-render. The mulberry32 generator mixes a wrapping
 * counter, so no state is shared between streams.
 *
 * The contract is a stream, not a number (`random(seed)` returns a
 * function), because layouts draw several values from one seed:
 * create the stream once (`const nextValue = random('L04')`) and
 * call it per value. For one frame-pure value inside a draw, seed
 * from the frame and take the first draw: `random(frame)()`. Block
 * scripts reach this as `window.__CUTWRIGHT_RUNTIME__.random(...)`
 * after install (see {@link CutwrightRuntimeHelpers}).
 *
 * @param seed - Numeric or string seed for the stream.
 * @returns A function returning the next value in [0, 1) per call.
 * @throws {CutwrightRuntimeError} When a numeric seed is not finite.
 */
export function random(seed: RandomSeed): () => number {
  let state = seedState(seed);
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixedState = state;
    mixedState = Math.imul(mixedState ^ (mixedState >>> 15), mixedState | 1);
    mixedState ^= mixedState + Math.imul(mixedState ^ (mixedState >>> 7), mixedState | 61);
    return ((mixedState ^ (mixedState >>> 14)) >>> 0) / 4294967296;
  };
}
