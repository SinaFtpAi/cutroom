import { assertFiniteNumber, invalidArgumentError } from './runtime-errors.js';

/** Solver tolerance for the cubic-bezier x-curve inversion. */
const BEZIER_SOLVER_TOLERANCE = 1e-6;

/**
 * Clamps a value into a range. Defaults match the series engine
 * helper: the unit range, since most animation progress lives there.
 *
 * @param value - Value to clamp.
 * @param minimum - Lower bound; defaults to 0.
 * @param maximum - Upper bound; defaults to 1.
 * @returns The value held inside the range.
 */
export function clamp(value: number, minimum = 0, maximum = 1): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/**
 * Linear interpolation between two values (the series engine helper).
 *
 * @param startValue - Value at progress 0.
 * @param endValue - Value at progress 1.
 * @param progress - Interpolation progress; may pass 0 or 1 to extrapolate.
 * @returns The interpolated value.
 */
export function lerp(startValue: number, endValue: number, progress: number): number {
  return startValue + (endValue - startValue) * progress;
}

/**
 * One easing function: maps segment-local progress (usually inside
 * the unit range, clamped by most easings) to eased progress. The
 * result may leave the unit range for overshoot curves.
 */
export type EasingFunction = (progress: number) => number;

/**
 * Cubic-bezier easing over the unit square, the CSS `cubic-bezier()`
 * curve with fixed endpoints (0, 0) and (1, 1): the returned
 * function inverts the x curve for a given progress and reads the y
 * curve there, using Newton steps with a bisection fallback.
 *
 * Size reason (quality section 1): the axis helpers and the solver
 * stay in this one factory because they share the curve's control
 * points; splitting them out would pass the same four numbers
 * through several calls for no clearer reading.
 *
 * @param x1 - First control point x; must lie between 0 and 1.
 * @param y1 - First control point y; may overshoot either end.
 * @param x2 - Second control point x; must lie between 0 and 1.
 * @param y2 - Second control point y; may overshoot either end.
 * @returns The easing function; inputs outside the unit range clamp
 *   to the endpoints.
 * @throws {CutwrightRuntimeError} When an x control point leaves the unit range
 *   or any control point is not finite.
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): EasingFunction {
  for (const [label, controlPoint] of [
    ['x1', x1],
    ['y1', y1],
    ['x2', x2],
    ['y2', y2],
  ] as const) {
    assertFiniteNumber(controlPoint, `cubicBezier ${label}`);
  }
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
    throw invalidArgumentError(
      `cubicBezier x1 and x2 must lie between 0 and 1; got x1 ${String(x1)} and x2 ${String(x2)}.`,
    );
  }
  /**
   * One axis of the cubic bezier with endpoints fixed at 0 and 1.
   *
   * @param firstControl - First control point on this axis.
   * @param secondControl - Second control point on this axis.
   * @param parameter - Curve parameter, usually between 0 and 1.
   * @returns The axis value at the parameter.
   */
  const axisValue = (firstControl: number, secondControl: number, parameter: number): number => {
    const complement = 1 - parameter;
    return (
      3 * complement * complement * parameter * firstControl +
      3 * complement * parameter * parameter * secondControl +
      parameter * parameter * parameter
    );
  };
  /**
   * The derivative of one bezier axis at a curve parameter.
   *
   * @param firstControl - First control point on this axis.
   * @param secondControl - Second control point on this axis.
   * @param parameter - Curve parameter, usually between 0 and 1.
   * @returns The axis slope at the parameter.
   */
  const axisDerivative = (
    firstControl: number,
    secondControl: number,
    parameter: number,
  ): number => {
    const complement = 1 - parameter;
    return (
      3 * complement * complement * firstControl +
      6 * complement * parameter * (secondControl - firstControl) +
      3 * parameter * parameter * (1 - secondControl)
    );
  };
  return (progress: number): number => {
    assertFiniteNumber(progress, 'easing progress');
    if (progress <= 0) {
      return 0;
    }
    if (progress >= 1) {
      return 1;
    }
    // Newton steps from the progress itself converge for every curve
    // whose control x points stay in range; fall back to bisection
    // when a step leaves the unit interval or stalls.
    let parameter = progress;
    let converged = false;
    for (let iterationIndex = 0; iterationIndex < 8; iterationIndex += 1) {
      const curveError = axisValue(x1, x2, parameter) - progress;
      if (Math.abs(curveError) < BEZIER_SOLVER_TOLERANCE) {
        converged = true;
        break;
      }
      const slope = axisDerivative(x1, x2, parameter);
      if (Math.abs(slope) < BEZIER_SOLVER_TOLERANCE) {
        break;
      }
      parameter -= curveError / slope;
      if (parameter < 0 || parameter > 1) {
        break;
      }
    }
    if (!converged) {
      let lowerBound = 0;
      let upperBound = 1;
      parameter = progress;
      for (let iterationIndex = 0; iterationIndex < 40; iterationIndex += 1) {
        const curveError = axisValue(x1, x2, parameter) - progress;
        if (Math.abs(curveError) < BEZIER_SOLVER_TOLERANCE) {
          break;
        }
        if (curveError < 0) {
          lowerBound = parameter;
        } else {
          upperBound = parameter;
        }
        parameter = (lowerBound + upperBound) / 2;
      }
    }
    return axisValue(y1, y2, parameter);
  };
}

/**
 * The series engine polynomial easings, kept exact (the same curves
 * the hand-built reels used), each clamping its input to the unit
 * range. Blocks that want CSS curves use {@link EASINGS} instead.
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeOutCubic(progress: number): number {
  return 1 - Math.pow(1 - clamp(progress), 3);
}

/**
 * Ease-in cubic: slow start, fast finish (the series engine curve).
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeInCubic(progress: number): number {
  return Math.pow(clamp(progress), 3);
}

/**
 * Ease-in-out cubic: slow at both ends (the series engine curve).
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeInOutCubic(progress: number): number {
  const clampedProgress = clamp(progress);
  return clampedProgress < 0.5
    ? 4 * clampedProgress * clampedProgress * clampedProgress
    : 1 - Math.pow(-2 * clampedProgress + 2, 3) / 2;
}

/**
 * Ease-out quart: a faster-settling ease-out than cubic (the series
 * engine curve).
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeOutQuart(progress: number): number {
  return 1 - Math.pow(1 - clamp(progress), 4);
}

/**
 * Named cubic-bezier easing presets using the standard CSS keyword
 * curves, so a block can write `EASINGS.easeOut` the way CSS authors
 * write `ease-out`.
 */
export const EASINGS = {
  /** Identity within the unit range (CSS `linear`). */
  linear: (progress: number): number => clamp(progress),
  /** The CSS `ease` curve: cubic-bezier(0.25, 0.1, 0.25, 1). */
  ease: cubicBezier(0.25, 0.1, 0.25, 1),
  /** The CSS `ease-in` curve: cubic-bezier(0.42, 0, 1, 1). */
  easeIn: cubicBezier(0.42, 0, 1, 1),
  /** The CSS `ease-out` curve: cubic-bezier(0, 0, 0.58, 1). */
  easeOut: cubicBezier(0, 0, 0.58, 1),
  /** The CSS `ease-in-out` curve: cubic-bezier(0.42, 0, 0.58, 1). */
  easeInOut: cubicBezier(0.42, 0, 0.58, 1),
} as const;

/** Names of the {@link EASINGS} presets. */
export type EasingPresetName = keyof typeof EASINGS;
