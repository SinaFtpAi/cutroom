import {
  assertFiniteNumber,
  assertPositiveNumber,
  invalidArgumentError,
} from './runtime-errors.js';

/**
 * Spring settle tolerance for position, as a fraction of the travel:
 * 0.1%, five times stricter than the task's 0.5% target check, so a
 * spring stretched to `durationInFrames` sits inside the target long
 * before its exact end frame returns the target value.
 */
const SPRING_SETTLE_POSITION_TOLERANCE = 0.001;
/** Spring settle tolerance for velocity, in travels per second. */
const SPRING_SETTLE_VELOCITY_TOLERANCE = 0.001;
/**
 * Longest spring simulation, in seconds of frames. A spring with
 * zero damping never settles; the cap keeps such a call bounded
 * instead of looping forever (callers get a finite, if still
 * swinging, value).
 */
const SPRING_MAX_SIMULATION_SECONDS = 30;

/** Names of the {@link SPRING_PRESETS} spring physics presets. */
export type SpringPresetName = 'smooth' | 'snappy' | 'bouncy' | 'heavy';

/**
 * One spring's physics: how stiffly it pulls to its target, how
 * strongly it resists velocity, and the mass it moves. Values are
 * Cutwright's own tunings for talking-head graphics (the research
 * recommends shipping our own numbers, inspired by preset names).
 */
export interface SpringPreset {
  /** Spring pull constant; higher snaps faster. */
  stiffness: number;
  /** Velocity resistance; at least the critical value avoids overshoot. */
  damping: number;
  /** Moving mass; higher feels heavier and slower. */
  mass: number;
}

/**
 * Named spring presets: `smooth` settles with no overshoot for text
 * and cards, `snappy` lands fast with a hint of overshoot, `bouncy`
 * overshoots clearly for playful hits, and `heavy` moves a large
 * mass slowly for weighty reveals.
 */
export const SPRING_PRESETS: Record<SpringPresetName, SpringPreset> = {
  smooth: { stiffness: 120, damping: 22, mass: 1 },
  snappy: { stiffness: 220, damping: 18, mass: 1 },
  bouncy: { stiffness: 160, damping: 8, mass: 1 },
  heavy: { stiffness: 60, damping: 14, mass: 2.5 },
};

/**
 * Options for {@link spring}. Physics defaults come from the named
 * preset when one is given, else stiffness 100, damping 10, mass
 * 0.5; explicit physics always wins over a preset.
 */
export interface SpringOptions {
  /** Frame to sample; at or before 0 the spring sits at `from`. */
  frame: number;
  /** Frames per second, used as the physics step rate. */
  fps: number;
  /** Spring pull constant; overrides the preset. */
  stiffness?: number;
  /** Velocity resistance; overrides the preset. */
  damping?: number;
  /** Moving mass; overrides the preset. */
  mass?: number;
  /**
   * Stretch or compress the spring so it reaches its target exactly
   * at this whole frame count (the researched exact-duration
   * behaviour): the natural settle time is measured once, then the
   * frame axis is rescaled onto it.
   */
  durationInFrames?: number;
  /** Named physics preset to start from. */
  preset?: SpringPresetName;
  /** Value before the spring moves; defaults to 0. */
  from?: number;
  /** Value the spring travels to; defaults to 1. */
  to?: number;
}

/**
 * Resolves the effective spring physics from preset plus overrides,
 * validating every value at this public boundary.
 *
 * @param options - Caller spring options.
 * @returns The physics triple to simulate.
 * @throws {CutwrightRuntimeError} When a physics value is invalid or the preset
 *   name names no known preset (possible from plain JavaScript).
 */
function resolveSpringPhysics(options: SpringOptions): SpringPreset {
  let preset: SpringPreset | undefined;
  if (options.preset !== undefined) {
    if (!Object.hasOwn(SPRING_PRESETS, options.preset)) {
      throw invalidArgumentError(
        `Unknown spring preset '${options.preset}'; use one of: ${Object.keys(SPRING_PRESETS).sort().join(', ')}.`,
      );
    }
    preset = SPRING_PRESETS[options.preset];
  }
  const physics: SpringPreset = {
    stiffness: options.stiffness ?? preset?.stiffness ?? 100,
    damping: options.damping ?? preset?.damping ?? 10,
    mass: options.mass ?? preset?.mass ?? 0.5,
  };
  assertPositiveNumber(physics.stiffness, 'stiffness');
  assertFiniteNumber(physics.damping, 'damping');
  if (physics.damping < 0) {
    throw invalidArgumentError(
      `damping must be greater than or equal to 0; got ${String(physics.damping)}.`,
    );
  }
  assertPositiveNumber(physics.mass, 'mass');
  return physics;
}

/**
 * The normalized spring (0 to 1, at rest at 0) evaluated in closed
 * form at one elapsed time in seconds. The physics is the damped
 * harmonic oscillator `mass*x'' + damping*x' + stiffness*(x-1) = 0`
 * with `x(0) = x'(0) = 0`, whose solution is analytic in all three
 * damping regimes, so the value is a pure O(1) function of the time:
 * no per-frame stepping (unstable at low frame rates, where one
 * Euler step per frame diverges for stiff presets), no stored
 * samples (a huge frame index stays O(1) in time and memory), and
 * the same value at every frame rate for the same elapsed seconds.
 *
 * @param physics - Spring physics triple.
 * @param seconds - Elapsed time; at or before 0 the spring sits at 0.
 * @returns The normalized position at that instant.
 */
function springNormalizedAtSeconds(physics: SpringPreset, seconds: number): number {
  if (seconds <= 0) {
    return 0;
  }
  const omega0 = Math.sqrt(physics.stiffness / physics.mass);
  const zeta = physics.damping / (2 * Math.sqrt(physics.stiffness * physics.mass));
  if (zeta < 1) {
    const alpha = zeta * omega0;
    const beta = omega0 * Math.sqrt(1 - zeta * zeta);
    return (
      1 -
      Math.exp(-alpha * seconds) *
        (Math.cos(beta * seconds) + (alpha / beta) * Math.sin(beta * seconds))
    );
  }
  if (zeta > 1) {
    const alpha = zeta * omega0;
    const discriminant = omega0 * Math.sqrt(zeta * zeta - 1);
    const slowRoot = -alpha + discriminant;
    const fastRoot = -alpha - discriminant;
    const slowCoefficient = fastRoot / (slowRoot - fastRoot);
    const fastCoefficient = -slowRoot / (slowRoot - fastRoot);
    return (
      1 +
      slowCoefficient * Math.exp(slowRoot * seconds) +
      fastCoefficient * Math.exp(fastRoot * seconds)
    );
  }
  return 1 - (1 + omega0 * seconds) * Math.exp(-omega0 * seconds);
}

/**
 * A conservative settle time in seconds for one spring: the first
 * instant by which an analytic envelope bounds both the position
 * error and the velocity inside the settle tolerances (and therefore
 * stays there, since every envelope decays monotonically past its
 * peak). One envelope pair covers every damping regime with
 * coefficients that stay finite at critical damping; undamped
 * physics (zero damping) never settles and yields Infinity, so
 * exact-duration scaling can refuse it. The bound is frame-rate
 * independent, unlike a stepped simulation.
 *
 * @param physics - Spring physics triple.
 * @returns Seconds until settled by the envelope, or Infinity.
 */
function envelopeSettleSeconds(
  envelope: (seconds: number) => number,
  peakSeconds: number,
  tolerance: number,
  decayRate: number,
): number {
  if (envelope(peakSeconds) <= tolerance) {
    return 0;
  }
  let lower = peakSeconds;
  let upper = peakSeconds + 1 / decayRate;
  let expansions = 0;
  while (envelope(upper) > tolerance && expansions < 200 && upper < 1e9) {
    lower = upper;
    upper = upper * 2 + 1 / decayRate;
    expansions += 1;
  }
  if (envelope(upper) > tolerance) {
    return upper;
  }
  for (let iteration = 0; iteration < 80; iteration += 1) {
    const midpoint = (lower + upper) / 2;
    if (envelope(midpoint) <= tolerance) {
      upper = midpoint;
    } else {
      lower = midpoint;
    }
  }
  return upper;
}

function springSettleSeconds(physics: SpringPreset): number {
  const omega0 = Math.sqrt(physics.stiffness / physics.mass);
  const zeta = physics.damping / (2 * Math.sqrt(physics.stiffness * physics.mass));
  // One envelope pair for every damping regime (Codex R2 finding 4):
  // position error stays under `(1 + C*t) * exp(-lambda*t)` and
  // velocity under `omega0^2 * t * exp(-lambda*t)`, where lambda is
  // the slowest decay rate and C the polynomial coefficient. The
  // underdamped bounds follow from |sin(beta*t)| <= beta*t, the
  // overdamped ones from the same inequality applied to the gap
  // between the slow and fast roots, and critical damping is the
  // common limit. Unlike coefficients that divide by the damped
  // frequency or by the root gap, C and lambda stay finite as zeta
  // approaches 1 from either side, so near-critical springs keep a
  // finite, tight settle bound.
  let decayRate: number;
  let polynomialCoefficient: number;
  if (zeta < 1) {
    const alpha = zeta * omega0;
    if (alpha <= 0) {
      return Number.POSITIVE_INFINITY;
    }
    decayRate = alpha;
    polynomialCoefficient = alpha;
  } else if (zeta > 1) {
    const alpha = zeta * omega0;
    const discriminant = omega0 * Math.sqrt(zeta * zeta - 1);
    decayRate = alpha - discriminant;
    polynomialCoefficient = alpha + discriminant;
  } else {
    decayRate = omega0;
    polynomialCoefficient = omega0;
  }
  if (!(decayRate > 0) || !Number.isFinite(decayRate)) {
    return Number.POSITIVE_INFINITY;
  }
  const positionPeak =
    polynomialCoefficient > decayRate
      ? (polynomialCoefficient - decayRate) / (decayRate * polynomialCoefficient)
      : 0;
  const positionSeconds = envelopeSettleSeconds(
    (seconds) => (1 + polynomialCoefficient * seconds) * Math.exp(-decayRate * seconds),
    positionPeak,
    SPRING_SETTLE_POSITION_TOLERANCE,
    decayRate,
  );
  const velocitySeconds = envelopeSettleSeconds(
    (seconds) => omega0 * omega0 * seconds * Math.exp(-decayRate * seconds),
    1 / decayRate,
    SPRING_SETTLE_VELOCITY_TOLERANCE,
    decayRate,
  );
  return Math.max(0, positionSeconds, velocitySeconds);
}

/**
 * Evaluates a physics spring at one frame, normalized so frame 0 is
 * `from` and the settled value is `to`. With `durationInFrames` the
 * spring is stretched or compressed onto that exact frame count and
 * returns `to` at and after it; without one it runs at its natural
 * physics until it settles (within the simulation cap). The spring
 * is re-simulated from rest on every call, so the result depends on
 * the frame alone: seeking backwards or across parallel renders
 * gives the same value.
 *
 * Physics is validated before the frame-zero early return, so a
 * plain-JavaScript block script with a bad preset or stiffness fails
 * at every frame including frame 0, where the spring sits at `from`.
 * With `durationInFrames`, physics that never settles inside the
 * simulation cap (for example zero damping) is refused instead of
 * scaling a capped mid-swing simulation and jumping to `to` at the
 * duration: stretching needs a measured natural settle time.
 *
 * @param options - Frame, rate, physics, and target range.
 * @returns The spring value at the frame.
 * @throws {CutwrightRuntimeError} When fps, physics, frame, or duration values
 *   are invalid, the preset name is unknown, or exact-duration
 *   physics never settles.
 */
export function spring(options: SpringOptions): number {
  assertFiniteNumber(options.frame, 'frame');
  assertPositiveNumber(options.fps, 'fps');
  const fromValue = options.from ?? 0;
  const toValue = options.to ?? 1;
  assertFiniteNumber(fromValue, 'from');
  assertFiniteNumber(toValue, 'to');
  const durationInFrames = options.durationInFrames;
  if (durationInFrames !== undefined) {
    if (!Number.isInteger(durationInFrames) || durationInFrames <= 0) {
      throw invalidArgumentError(
        `durationInFrames must be a whole frame count above 0; got ${String(durationInFrames)}.`,
      );
    }
  }
  // Validate physics before the frame-zero return below: a bad
  // preset or stiffness from a plain-JS block must fail at frame 0
  // too, not silently pass until the spring starts moving.
  const physics = resolveSpringPhysics(options);
  if (options.frame <= 0) {
    return fromValue;
  }
  let normalizedValue: number;
  if (durationInFrames !== undefined) {
    const settleSeconds = springSettleSeconds(physics);
    if (!Number.isFinite(settleSeconds) || settleSeconds > SPRING_MAX_SIMULATION_SECONDS) {
      throw invalidArgumentError(
        `Spring physics (stiffness ${String(physics.stiffness)}, damping ${String(physics.damping)}, mass ${String(physics.mass)}) does not settle within ${String(SPRING_MAX_SIMULATION_SECONDS)} seconds, so it cannot be stretched onto durationInFrames ${String(durationInFrames)}.`,
        'Add damping above 0 (or use a named preset such as smooth) so the spring settles, then stretch it onto durationInFrames.',
      );
    }
    if (options.frame >= durationInFrames) {
      return toValue;
    }
    const scaledSeconds = (options.frame / durationInFrames) * settleSeconds;
    normalizedValue = springNormalizedAtSeconds(physics, scaledSeconds);
  } else {
    normalizedValue = springNormalizedAtSeconds(physics, options.frame / options.fps);
  }
  return fromValue + (toValue - fromValue) * normalizedValue;
}
