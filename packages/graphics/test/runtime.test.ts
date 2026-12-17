import { describe, expect, it } from 'vitest';

import {
  CutwrightRuntimeError,
  EASINGS,
  SPRING_PRESETS,
  all,
  clamp,
  cubicBezier,
  delay,
  easeInCubic,
  easeInOutCubic,
  easeOutCubic,
  easeOutQuart,
  interpolate,
  lerp,
  loop,
  random,
  sequence,
  spring,
} from '../runtime/src/index.js';
import type { SpringPresetName } from '../runtime/src/index.js';

/**
 * Runs one call expected to throw a {@link CutwrightRuntimeError} and
 * returns the caught error, so tests can pin its finding code.
 *
 * @param call - Call that must throw.
 * @returns The caught coded runtime error.
 */
function captureRuntimeError(call: () => unknown): CutwrightRuntimeError {
  try {
    call();
  } catch (error) {
    if (error instanceof CutwrightRuntimeError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw a CutwrightRuntimeError');
}

/**
 * Samples one spring at every frame of a span and returns the largest
 * value seen, for overshoot checks.
 *
 * @param presetName - Named spring to sample.
 * @param lastFrame - Last frame to sample, inclusive.
 * @returns The peak spring value over the span.
 */
function springPeak(presetName: SpringPresetName, lastFrame: number): number {
  let peak = 0;
  for (let frame = 0; frame <= lastFrame; frame += 1) {
    peak = Math.max(peak, spring({ frame, fps: 30, preset: presetName }));
  }
  return peak;
}

/**
 * Samples one spring at every frame of a span and returns the first
 * frame where it reaches at least half its target.
 *
 * @param presetName - Named spring to sample.
 * @param lastFrame - Last frame to sample, inclusive.
 * @returns The first half-target frame, or -1 when never reached.
 */
function springHalfFrame(presetName: SpringPresetName, lastFrame: number): number {
  for (let frame = 0; frame <= lastFrame; frame += 1) {
    if (spring({ frame, fps: 30, preset: presetName }) >= 0.5) {
      return frame;
    }
  }
  return -1;
}

describe('clamp and lerp', () => {
  it('clamps to the unit range by default, like the series engine', () => {
    expect(clamp(-1)).toBe(0);
    expect(clamp(0.5)).toBe(0.5);
    expect(clamp(2)).toBe(1);
  });

  it('clamps to an explicit range', () => {
    expect(clamp(5, 10, 20)).toBe(10);
    expect(clamp(25, 10, 20)).toBe(20);
  });

  it('interpolates linearly between two values', () => {
    expect(lerp(10, 20, 0)).toBe(10);
    expect(lerp(10, 20, 0.25)).toBe(12.5);
    expect(lerp(10, 20, 1)).toBe(20);
  });
});

describe('cubicBezier and easings', () => {
  it('passes through both endpoints', () => {
    const easeInOut = cubicBezier(0.42, 0, 0.58, 1);
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
  });

  it('is symmetric at the midpoint for a symmetric curve', () => {
    expect(cubicBezier(0.42, 0, 0.58, 1)(0.5)).toBeCloseTo(0.5, 6);
  });

  it('clamps inputs outside the unit range', () => {
    const curve = cubicBezier(0.25, 0.1, 0.25, 1);
    expect(curve(-1)).toBe(0);
    expect(curve(2)).toBe(1);
  });

  it('refuses control points outside the CSS x range', () => {
    expect(() => cubicBezier(1.5, 0, 0.5, 1)).toThrow(TypeError);
    expect(() => cubicBezier(0.5, 0, -0.1, 1)).toThrow(/x1 and x2/);
  });

  it('ships the standard CSS named presets', () => {
    expect(Object.keys(EASINGS).sort()).toEqual([
      'ease',
      'easeIn',
      'easeInOut',
      'easeOut',
      'linear',
    ]);
    expect(EASINGS.linear(0.37)).toBe(0.37);
    expect(EASINGS.easeIn(0.5)).toBeLessThan(0.5);
    expect(EASINGS.easeOut(0.5)).toBeGreaterThan(0.5);
    expect(EASINGS.easeInOut(0.5)).toBeCloseTo(0.5, 6);
    expect(EASINGS.ease(0)).toBe(0);
    expect(EASINGS.ease(1)).toBe(1);
  });

  it('keeps the series engine polynomial easings exact', () => {
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 10);
    expect(easeInCubic(0.5)).toBeCloseTo(0.125, 10);
    expect(easeInOutCubic(0.25)).toBeCloseTo(0.0625, 10);
    expect(easeInOutCubic(0.75)).toBeCloseTo(0.9375, 10);
    expect(easeOutQuart(0.5)).toBeCloseTo(0.9375, 10);
    expect(easeOutCubic(-1)).toBe(0);
    expect(easeOutCubic(2)).toBe(1);
  });
});

describe('interpolate', () => {
  it('maps a frame linearly between two stops', () => {
    expect(interpolate(5, [0, 10], [0, 100])).toBe(50);
    expect(interpolate(0, [0, 10], [0, 100])).toBe(0);
    expect(interpolate(10, [0, 10], [0, 100])).toBe(100);
  });

  it('walks several stops segment by segment', () => {
    expect(interpolate(15, [0, 10, 20], [0, 100, 50])).toBe(75);
    expect(interpolate(10, [0, 10, 20], [0, 100, 50])).toBe(100);
  });

  it('clamps outside the input range by default', () => {
    expect(interpolate(-5, [0, 10], [0, 100])).toBe(0);
    expect(interpolate(15, [0, 10], [0, 100])).toBe(100);
  });

  it('extends with the end slopes when clamp is false', () => {
    expect(interpolate(-5, [0, 10, 20], [0, 100, 50], { clamp: false })).toBe(-50);
    expect(interpolate(25, [0, 10, 20], [0, 100, 50], { clamp: false })).toBe(25);
  });

  it('applies one easing to every segment', () => {
    expect(interpolate(5, [0, 10], [0, 100], { easing: easeOutCubic })).toBeCloseTo(87.5, 6);
  });

  it('applies a per-segment easing array', () => {
    const value = interpolate(15, [0, 10, 20], [0, 100, 200], {
      easing: [EASINGS.linear, easeInCubic],
    });
    expect(value).toBeCloseTo(112.5, 6);
  });

  it('refuses malformed ranges and options', () => {
    expect(() => interpolate(5, [0, 10], [0])).toThrow(/same length/);
    expect(() => interpolate(5, [10], [0])).toThrow(/at least two/);
    expect(() => interpolate(5, [0, 0], [0, 100])).toThrow(/increasing/);
    expect(() => interpolate(5, [10, 0], [0, 100])).toThrow(/increasing/);
    expect(() => interpolate(Number.NaN, [0, 10], [0, 100])).toThrow(/finite/);
    expect(() => interpolate(5, [0, 10, 20], [0, 100, 200], { easing: [EASINGS.linear] })).toThrow(
      /one easing per segment/,
    );
  });
});

describe('spring', () => {
  it('starts at zero before and at frame zero', () => {
    expect(spring({ frame: -3, fps: 30 })).toBe(0);
    expect(spring({ frame: 0, fps: 30 })).toBe(0);
  });

  it('reaches its target within 0.5% at durationInFrames for every named spring', () => {
    const presetNames: SpringPresetName[] = ['smooth', 'snappy', 'bouncy', 'heavy'];
    for (const presetName of presetNames) {
      const valueAtDuration = spring({
        frame: 24,
        fps: 30,
        preset: presetName,
        durationInFrames: 24,
      });
      expect(Math.abs(valueAtDuration - 1), presetName).toBeLessThanOrEqual(0.005);
      const valueAfterDuration = spring({
        frame: 40,
        fps: 30,
        preset: presetName,
        durationInFrames: 24,
      });
      expect(valueAfterDuration, presetName).toBe(1);
    }
  });

  it('reaches a custom target range at durationInFrames', () => {
    expect(spring({ frame: 12, fps: 30, durationInFrames: 12, from: 10, to: 20 })).toBe(20);
    expect(spring({ frame: 0, fps: 30, durationInFrames: 12, from: 10, to: 20 })).toBe(10);
  });

  it('settles at the target without a duration too', () => {
    const settled = spring({ frame: 300, fps: 30, preset: 'smooth' });
    expect(Math.abs(settled - 1)).toBeLessThanOrEqual(0.005);
  });

  it('overshoots for bouncy and never for smooth', () => {
    expect(springPeak('bouncy', 90)).toBeGreaterThan(1.05);
    expect(springPeak('smooth', 90)).toBeLessThanOrEqual(1.001);
  });

  it('moves heavy later than snappy', () => {
    expect(springHalfFrame('heavy', 90)).toBeGreaterThan(springHalfFrame('snappy', 90));
  });

  it('ships all four named presets with usable physics', () => {
    expect(Object.keys(SPRING_PRESETS).sort()).toEqual(['bouncy', 'heavy', 'smooth', 'snappy']);
    for (const preset of Object.values(SPRING_PRESETS)) {
      expect(preset.stiffness).toBeGreaterThan(0);
      expect(preset.damping).toBeGreaterThan(0);
      expect(preset.mass).toBeGreaterThan(0);
    }
  });

  it('lets explicit physics override a preset', () => {
    const value = spring({
      frame: 300,
      fps: 30,
      preset: 'bouncy',
      stiffness: 120,
      damping: 22,
      mass: 1,
    });
    expect(Math.abs(value - 1)).toBeLessThanOrEqual(0.005);
  });

  it('stays finite with zero damping instead of hanging', () => {
    const value = spring({ frame: 10, fps: 30, stiffness: 100, damping: 0, mass: 1 });
    expect(Number.isFinite(value)).toBe(true);
  });

  it('refuses invalid physics and timing', () => {
    expect(() => spring({ frame: 1, fps: 0 })).toThrow(/fps/);
    expect(() => spring({ frame: 1, fps: 30, stiffness: 0 })).toThrow(/stiffness/);
    expect(() => spring({ frame: 1, fps: 30, damping: -1 })).toThrow(/damping/);
    expect(() => spring({ frame: 1, fps: 30, mass: 0 })).toThrow(/mass/);
    expect(() => spring({ frame: 1, fps: 30, durationInFrames: 0 })).toThrow(/durationInFrames/);
    expect(() => spring({ frame: 1, fps: 30, durationInFrames: 1.5 })).toThrow(/durationInFrames/);
    expect(() => spring({ frame: Number.NaN, fps: 30 })).toThrow(/frame/);
  });

  it('validates physics at frame zero instead of silently returning from', () => {
    // Regression (P5.02 review finding 6): the frame <= 0 early
    // return used to skip preset and physics validation, so a
    // plain-JS block script with bad physics passed at frame 0.
    expect(() => spring({ frame: 0, fps: 30, stiffness: 0 })).toThrow(/stiffness/);
    expect(() => spring({ frame: 0, fps: 30, damping: -1 })).toThrow(/damping/);
    expect(() => spring({ frame: -3, fps: 30, mass: 0 })).toThrow(/mass/);
    const unknownPreset = 'nope' as unknown as SpringPresetName;
    expect(() => spring({ frame: 0, fps: 30, preset: unknownPreset })).toThrow(
      /Unknown spring preset/,
    );
    expect(() => spring({ frame: 1, fps: 30, preset: unknownPreset })).toThrow(
      /Unknown spring preset/,
    );
  });

  it('stretches settled physics monotonically onto the exact duration', () => {
    const sampled = [0, 6, 12, 18, 24].map((frame) =>
      spring({ frame, fps: 30, preset: 'smooth', durationInFrames: 24 }),
    );
    expect(sampled[0]).toBe(0);
    expect(sampled[4]).toBe(1);
    for (let sampleIndex = 1; sampleIndex < sampled.length; sampleIndex += 1) {
      expect(sampled[sampleIndex]).toBeGreaterThan(sampled[sampleIndex - 1] ?? 0);
    }
  });

  it('refuses an exact duration for physics that never settles', () => {
    // Regression (finding 6): zero damping never settles, so scaling
    // the capped simulation used to jump from mid-swing to the
    // target at durationInFrames. It must refuse instead.
    expect(() =>
      spring({ frame: 12, fps: 30, stiffness: 100, damping: 0, mass: 1, durationInFrames: 24 }),
    ).toThrow(/does not settle/);
    const caught = captureRuntimeError(() =>
      spring({ frame: 12, fps: 30, stiffness: 100, damping: 0, mass: 1, durationInFrames: 24 }),
    );
    expect(caught.code).toBe('CR-E6103');
    expect(caught.finding.hint).toContain('damping');
  });

  it('accepts exact durations just below, at, and just above critical damping', () => {
    // Regression (Codex R2 finding 4): stiffness 0.25 with mass 1 is
    // critically damped at damping 1; the old settle envelope divided
    // by the damped frequency, so samples either side of critical
    // (and the exact-critical branch) reported settle times beyond
    // the 30s cap even though position and velocity had settled.
    for (const damping of [0.999999999, 1, 1.000000001]) {
      expect(
        spring({ frame: 24, fps: 30, stiffness: 0.25, damping, mass: 1, durationInFrames: 24 }),
        `damping ${String(damping)} at endpoint`,
      ).toBe(1);
      const midValue = spring({
        frame: 12,
        fps: 30,
        stiffness: 0.25,
        damping,
        mass: 1,
        durationInFrames: 24,
      });
      expect(Number.isFinite(midValue), `damping ${String(damping)} mid`).toBe(true);
      expect(midValue, `damping ${String(damping)} mid`).toBeGreaterThan(0);
      expect(midValue, `damping ${String(damping)} mid`).toBeLessThan(1);
    }
  });

  it('stays stable at a low frame rate and returns the exact endpoint', () => {
    // Regression (P5.01/P5.02 review finding 5): the integrator stepped
    // once per output frame, so at 12 fps `smooth` and `snappy`
    // diverged and threw "does not settle" even at the exact endpoint
    // frame, where the value must be the target. The solver must be
    // stable at every supported rate, not just 30 fps and up.
    for (const presetName of ['smooth', 'snappy', 'bouncy', 'heavy'] as const) {
      expect(
        spring({ frame: 12, fps: 12, preset: presetName, durationInFrames: 12 }),
        presetName,
      ).toBe(1);
      const midValue = spring({ frame: 6, fps: 12, preset: presetName, durationInFrames: 12 });
      expect(Number.isFinite(midValue), presetName).toBe(true);
    }
    // No divergence means no runaway overshoot at 12 fps either: the
    // sampled peak stays near the analytic peak for each preset.
    let smoothPeak = 0;
    for (let frame = 0; frame <= 48; frame += 1) {
      smoothPeak = Math.max(smoothPeak, spring({ frame, fps: 12, preset: 'smooth' }));
    }
    expect(smoothPeak).toBeLessThanOrEqual(1.001);
  });

  it('handles critically damped physics and very large frame indices in O(1)', () => {
    // stiffness 100, mass 1, damping 20 is exactly critically damped
    // (damping ratio 1): the closed form has a dedicated branch.
    expect(
      spring({ frame: 24, fps: 30, stiffness: 100, damping: 20, mass: 1, durationInFrames: 24 }),
    ).toBe(1);
    expect(
      spring({ frame: 12, fps: 30, stiffness: 100, damping: 20, mass: 1, durationInFrames: 24 }),
    ).toBeGreaterThan(0);
    // A huge frame index must not allocate or loop per frame: the
    // undamped spring (which never settles) still answers analytically
    // with a bounded value.
    const undamped = spring({ frame: 1_000_000, fps: 30, stiffness: 100, damping: 0, mass: 1 });
    expect(Number.isFinite(undamped)).toBe(true);
    expect(undamped).toBeGreaterThanOrEqual(0);
    expect(undamped).toBeLessThanOrEqual(2);
    const dampedLate = spring({ frame: 1_000_000, fps: 12, preset: 'smooth' });
    expect(Math.abs(dampedLate - 1)).toBeLessThanOrEqual(0.005);
  });

  it('throws coded runtime errors carrying their finding (finding 2)', () => {
    const invalid = captureRuntimeError(() => spring({ frame: 1, fps: 30, stiffness: 0 }));
    expect(invalid).toBeInstanceOf(TypeError);
    expect(invalid.code).toBe('CR-E6103');
    expect(invalid.finding).toMatchObject({
      code: 'CR-E6103',
      severity: 'error',
      docs: 'docs/findings/CR-E6103.md',
    });
    expect(invalid.finding.message).toContain('stiffness');
    const badSeed = captureRuntimeError(() => random(Number.NaN));
    expect(badSeed.code).toBe('CR-E6103');
    const badCurve = captureRuntimeError(() => cubicBezier(1.5, 0, 0.5, 1));
    expect(badCurve).toBeInstanceOf(TypeError);
    expect(badCurve.code).toBe('CR-E6103');
  });
});

describe('sequence, all, delay, and loop', () => {
  it('delays a frame function by the given frames', () => {
    const delayed = delay((frame: number) => frame * 2, 10);
    expect(delayed(15)).toBe(10);
    expect(delayed(5)).toBe(-10);
  });

  it('runs every function at the same frame with all', () => {
    const combined = all(
      (frame: number) => frame + 1,
      (frame: number) => frame * 10,
    );
    expect(combined(2)).toEqual([3, 20]);
  });

  it('plays sequence steps in order and ends exclusive', () => {
    const sequenced = sequence([
      { durationInFrames: 10, run: (frame: number) => `first:${String(frame)}` },
      { durationInFrames: 5, run: (frame: number) => `second:${String(frame)}` },
    ]);
    expect(sequenced(-1)).toBeUndefined();
    expect(sequenced(0)).toBe('first:0');
    expect(sequenced(9)).toBe('first:9');
    expect(sequenced(10)).toBe('second:0');
    expect(sequenced(14)).toBe('second:4');
    expect(sequenced(15)).toBeUndefined();
  });

  it('loops a frame function on its period', () => {
    const looped = loop((frame: number) => frame, 10);
    expect(looped(3)).toBe(3);
    expect(looped(13)).toBe(3);
    expect(looped(20)).toBe(0);
    expect(looped(-2)).toBe(-2);
  });

  it('stops a finite loop after its iterations', () => {
    const twice = loop((frame: number) => frame, 10, 2);
    expect(twice(19)).toBe(9);
    expect(twice(20)).toBeUndefined();
  });

  it('refuses invalid timing', () => {
    expect(() => delay(() => 0, Number.NaN)).toThrow(/delay/);
    expect(() => sequence([{ durationInFrames: 0, run: () => 0 }])).toThrow(/durationInFrames/);
    expect(() => loop(() => 0, 0)).toThrow(/period/);
    expect(() => loop(() => 0, 10, 0)).toThrow(/iterations/);
    expect(() => loop(() => 0, 10, 1.5)).toThrow(/iterations/);
  });
});

describe('random', () => {
  it('repeats the same sequence for the same numeric seed', () => {
    const firstStream = random(42);
    const secondStream = random(42);
    const firstValues = [firstStream(), firstStream(), firstStream(), firstStream()];
    const secondValues = [secondStream(), secondStream(), secondStream(), secondStream()];
    expect(firstValues).toEqual(secondValues);
  });

  it('differs for different seeds', () => {
    expect(random(1)()).not.toBe(random(2)());
  });

  it('stays inside the unit range', () => {
    const stream = random(7);
    for (let drawIndex = 0; drawIndex < 200; drawIndex += 1) {
      const value = stream();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('accepts zero, negative, and string seeds deterministically', () => {
    expect(random(0)()).toBe(random(0)());
    expect(random(-5)()).toBe(random(-5)());
    expect(random('segment-L04')()).toBe(random('segment-L04')());
    expect(random('segment-L04')()).not.toBe(random('segment-L05')());
  });

  it('refuses non-finite numeric seeds', () => {
    expect(() => random(Number.NaN)).toThrow(/finite/);
    expect(() => random(Number.POSITIVE_INFINITY)).toThrow(/finite/);
  });
});
