import { assert, constantFrom, double, integer, oneof, property, record, tuple } from 'fast-check';
import { describe, it } from 'vitest';

import type { Arbitrary } from 'fast-check';

import type { FrameRange, Rate } from '../src/index.js';
import {
  RATE_23_976,
  RATE_29_97,
  RATE_59_94,
  frameRange,
  frameToSeconds,
  intersectRanges,
  rangeContains,
  rangeLength,
  rangesOverlap,
  secondsToFrame,
  shiftRange,
  toFrame,
} from '../src/index.js';

/**
 * Float guard from P1.02: conversions tolerate 1e-9 seconds of float error.
 *
 * The properties below keep magnitudes where a double still resolves well
 * under that guard (seconds within a day, rates at or above 1 frame per
 * second and at most 240, frames within 200000), which mirrors real
 * timelines; beyond those bounds float spacing itself exceeds the guard.
 */
const FLOAT_GUARD_SECONDS = 1e-9;

/** Common timeline rates, including the NTSC rates from P1.02. */
const COMMON_RATES: Rate[] = [
  RATE_23_976,
  RATE_29_97,
  RATE_59_94,
  { num: 24, den: 1 },
  { num: 25, den: 1 },
  { num: 30, den: 1 },
  { num: 50, den: 1 },
  { num: 60, den: 1 },
];

/**
 * A valid timeline rate: a common rate, or an arbitrary rational rate of at
 * least 1 and at most 240 frames per second.
 */
const arbitraryRate: Arbitrary<Rate> = oneof(
  constantFrom(...COMMON_RATES),
  record({
    num: integer({ min: 1, max: 120000 }),
    den: integer({ min: 1, max: 1001 }),
  }).filter((rate) => rate.num >= rate.den && rate.num <= rate.den * 240),
);

/** Seconds within one day, so float spacing stays far below the guard. */
const arbitrarySeconds: Arbitrary<number> = double({
  min: 0,
  max: 86400,
  noNaN: true,
  noDefaultInfinity: true,
});

/** Integer frame numbers up to 200000, about two hours at 30fps. */
const arbitraryFrameCount: Arbitrary<number> = integer({ min: 0, max: 200000 });

/** A positive span of at least one frame, for the captions rule. */
const arbitrarySpanFrames: Arbitrary<number> = integer({ min: 1, max: 200000 });

interface OrderedFramePair {
  start: number;
  end: number;
}

/** An ordered pair of frame numbers, generated unordered then sorted. */
const arbitraryOrderedPair: Arbitrary<OrderedFramePair> = tuple(
  integer({ min: 0, max: 10000 }),
  integer({ min: 0, max: 10000 }),
).map(([first, second]) =>
  first <= second ? { start: first, end: second } : { start: second, end: first },
);

/**
 * Builds a valid range from generated ordered frame numbers.
 *
 * @param pair - The generated ordered pair.
 * @returns The range for the pair.
 */
function rangeFromPair(pair: OrderedFramePair): FrameRange {
  return frameRange(toFrame(pair.start), toFrame(pair.end));
}

describe('time conversions (property)', () => {
  it('floor never converts past the input seconds, within the float guard', () => {
    assert(
      property(arbitrarySeconds, arbitraryRate, (seconds, rate) => {
        const frameSeconds = frameToSeconds(secondsToFrame(seconds, rate, 'floor'), rate);
        const frameDurationSeconds = rate.den / rate.num;
        return (
          frameSeconds <= seconds + FLOAT_GUARD_SECONDS &&
          frameSeconds > seconds - frameDurationSeconds - FLOAT_GUARD_SECONDS
        );
      }),
      { seed: 20261210, numRuns: 200 },
    );
  });

  it('ceil never converts before the input seconds, within the float guard', () => {
    assert(
      property(arbitrarySeconds, arbitraryRate, (seconds, rate) => {
        const frameSeconds = frameToSeconds(secondsToFrame(seconds, rate, 'ceil'), rate);
        const frameDurationSeconds = rate.den / rate.num;
        return (
          frameSeconds >= seconds - FLOAT_GUARD_SECONDS &&
          frameSeconds < seconds + frameDurationSeconds + FLOAT_GUARD_SECONDS
        );
      }),
      { seed: 20261211, numRuns: 200 },
    );
  });

  it('nearest stays within half a frame of the input seconds, within the float guard', () => {
    assert(
      property(arbitrarySeconds, arbitraryRate, (seconds, rate) => {
        const frameSeconds = frameToSeconds(secondsToFrame(seconds, rate, 'nearest'), rate);
        const halfFrameDurationSeconds = rate.den / rate.num / 2;
        return Math.abs(frameSeconds - seconds) <= halfFrameDurationSeconds + FLOAT_GUARD_SECONDS;
      }),
      { seed: 20261212, numRuns: 200 },
    );
  });

  it('round-trips every integer frame in every rounding mode', () => {
    assert(
      property(arbitraryFrameCount, arbitraryRate, (frameCount, rate) => {
        const frame = toFrame(frameCount);
        const seconds = frameToSeconds(frame, rate);
        return (
          secondsToFrame(seconds, rate, 'floor') === frame &&
          secondsToFrame(seconds, rate, 'ceil') === frame &&
          secondsToFrame(seconds, rate, 'nearest') === frame
        );
      }),
      { seed: 20261213, numRuns: 200 },
    );
  });

  it('captions rule (start ceil, end floor) never produces end before start for spans of at least one frame', () => {
    assert(
      property(
        arbitrarySeconds,
        arbitrarySpanFrames,
        arbitraryRate,
        (startSeconds, spanFrames, rate) => {
          const endSeconds = startSeconds + frameToSeconds(toFrame(spanFrames), rate);
          const startFrame = secondsToFrame(startSeconds, rate, 'ceil');
          const endFrame = secondsToFrame(endSeconds, rate, 'floor');
          return (
            endFrame >= startFrame && rangeLength(frameRange(startFrame, endFrame)) <= spanFrames
          );
        },
      ),
      { seed: 20261214, numRuns: 200 },
    );
  });
});

describe('frame range algebra (property)', () => {
  it('overlap, intersection, length and containment agree with the frame numbers', () => {
    assert(
      property(arbitraryOrderedPair, arbitraryOrderedPair, (firstPair, secondPair) => {
        const first = rangeFromPair(firstPair);
        const second = rangeFromPair(secondPair);
        const overlap = rangesOverlap(first, second);
        const intersection = intersectRanges(first, second);
        if (!overlap) {
          return intersection === null;
        }
        if (intersection === null) {
          return false;
        }
        const expectedIntersectionLength =
          Math.min(firstPair.end, secondPair.end) - Math.max(firstPair.start, secondPair.start);
        return (
          rangeLength(intersection) === expectedIntersectionLength &&
          rangeContains(intersection, intersection.start) &&
          !rangeContains(intersection, intersection.end) &&
          rangesOverlap(second, first)
        );
      }),
      { seed: 20261215, numRuns: 200 },
    );
  });

  it('shifting preserves length and moves both endpoints by the shift', () => {
    assert(
      property(arbitraryOrderedPair, integer({ min: -10000, max: 10000 }), (pair, delta) => {
        const range = rangeFromPair(pair);
        if (pair.start + delta < 0) {
          return true;
        }
        const shifted = shiftRange(range, delta);
        return (
          rangeLength(shifted) === rangeLength(range) &&
          Number(shifted.start) === pair.start + delta &&
          Number(shifted.end) === pair.end + delta
        );
      }),
      { seed: 20261216, numRuns: 200 },
    );
  });
});
