import { describe, expect, expectTypeOf, it } from 'vitest';

import type { Frame, FrameRange, Rate } from '../src/index.js';
import {
  CutwrightError,
  RATE_23_976,
  RATE_29_97,
  RATE_59_94,
  frameRange,
  frameToSeconds,
  intersectRanges,
  normalizedRateKey,
  rangeContains,
  rangeLength,
  rangesOverlap,
  matchingWords,
  secondsToFrame,
  shiftRange,
  toFrame,
} from '../src/index.js';

/**
 * Casts a test value to a frame without checking it, so invalid-input tests
 * can pass values the type system would normally refuse (task P1.02 requires
 * those inputs to throw CR-E1001 at runtime).
 *
 * @param value - The value to cast.
 * @returns The same value typed as a frame.
 */
function frameInput(value: unknown): Frame {
  return value as Frame;
}

/**
 * Casts a test value to a rate without checking it, for invalid-input tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a rate.
 */
function rateInput(value: unknown): Rate {
  return value as Rate;
}

/**
 * Casts a test value to a frame range without checking it, for
 * invalid-input tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a frame range.
 */
function rangeInput(value: unknown): FrameRange {
  return value as FrameRange;
}

/**
 * Casts a test value to a number without checking it, for invalid-input
 * tests of seconds and shift amounts.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a number.
 */
function numberInput(value: unknown): number {
  return value as number;
}

/**
 * Casts a test value to a rounding mode without checking it, so a test can
 * pass a mode the type system would normally refuse.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a rounding mode.
 */
function roundInput(value: unknown): 'floor' | 'ceil' | 'nearest' {
  return value as 'floor' | 'ceil' | 'nearest';
}

/**
 * Builds a valid end-exclusive range from plain frame numbers for tests.
 *
 * @param start - First frame of the range.
 * @param end - Frame after the last frame of the range.
 * @returns The range for `start` to `end`.
 */
function rangeOf(start: number, end: number): FrameRange {
  return frameRange(toFrame(start), toFrame(end));
}

/**
 * Runs an invalid call and asserts it throws a CR-E1001 CutwrightError with a
 * message and a hint (task P1.02: the code is registered by P1.03).
 *
 * @param run - The invalid call expected to throw.
 */
function expectInvalidTime(run: () => unknown): void {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  if (caughtError instanceof CutwrightError) {
    expect(caughtError.finding.code).toBe('CR-E1001');
    expect(caughtError.finding.severity).toBe('error');
    expect(caughtError.finding.message.length).toBeGreaterThan(0);
    expect(caughtError.finding.hint.length).toBeGreaterThan(0);
  }
}

/** 30 frames per second, the integer rate most fixtures use. */
const RATE_30: Rate = { num: 30, den: 1 };

/** 25 frames per second. */
const RATE_25: Rate = { num: 25, den: 1 };

interface ConversionCase {
  name: string;
  seconds: number;
  rate: Rate;
  round: 'floor' | 'ceil' | 'nearest';
  expectedFrame: number;
}

const conversionCases: ConversionCase[] = [
  {
    name: 'floor of zero seconds is frame 0',
    seconds: 0,
    rate: RATE_30,
    round: 'floor',
    expectedFrame: 0,
  },
  {
    name: 'ceil of zero seconds is frame 0',
    seconds: 0,
    rate: RATE_30,
    round: 'ceil',
    expectedFrame: 0,
  },
  {
    name: 'nearest of zero seconds is frame 0',
    seconds: 0,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 0,
  },
  {
    name: 'floor of one second at 30fps is frame 30',
    seconds: 1,
    rate: RATE_30,
    round: 'floor',
    expectedFrame: 30,
  },
  {
    name: 'ceil of one second at 30fps is frame 30',
    seconds: 1,
    rate: RATE_30,
    round: 'ceil',
    expectedFrame: 30,
  },
  {
    name: 'nearest of one second at 30fps is frame 30',
    seconds: 1,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 30,
  },
  {
    name: 'floor of 31.5 frames is frame 31',
    seconds: 1.05,
    rate: RATE_30,
    round: 'floor',
    expectedFrame: 31,
  },
  {
    name: 'ceil of 31.5 frames is frame 32',
    seconds: 1.05,
    rate: RATE_30,
    round: 'ceil',
    expectedFrame: 32,
  },
  {
    name: 'nearest of 31.5 frames ties to even frame 32',
    seconds: 1.05,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 32,
  },
  {
    name: 'nearest of 2.5 frames ties down to even frame 2',
    seconds: 2.5 / 30,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 2,
  },
  {
    name: 'nearest of 3.5 frames ties up to even frame 4',
    seconds: 3.5 / 30,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 4,
  },
  {
    name: 'nearest of 0.5 frames ties down to even frame 0',
    seconds: 0.5 / 30,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 0,
  },
  {
    name: 'nearest of 1.5 frames ties up to even frame 2',
    seconds: 1.5 / 30,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 2,
  },
  {
    name: 'nearest of 2.4 frames is frame 2',
    seconds: 2.4 / 30,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 2,
  },
  {
    name: 'nearest of 2.6 frames is frame 3',
    seconds: 2.6 / 30,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 3,
  },
  {
    name: 'floor just below one second within the epsilon is frame 30',
    seconds: 1 - 5e-10,
    rate: RATE_30,
    round: 'floor',
    expectedFrame: 30,
  },
  {
    name: 'ceil just above one second within the epsilon is frame 30',
    seconds: 1 + 5e-10,
    rate: RATE_30,
    round: 'ceil',
    expectedFrame: 30,
  },
  {
    name: 'floor below one second beyond the epsilon is frame 29',
    seconds: 1 - 2e-9,
    rate: RATE_30,
    round: 'floor',
    expectedFrame: 29,
  },
  {
    name: 'ceil above one second beyond the epsilon is frame 31',
    seconds: 1 + 2e-9,
    rate: RATE_30,
    round: 'ceil',
    expectedFrame: 31,
  },
  {
    name: 'nearest within the epsilon of a tie keeps the even frame',
    seconds: 2.5 / 30 + 5e-10,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 2,
  },
  {
    name: 'nearest beyond the epsilon of a tie rounds up',
    seconds: 2.5 / 30 + 2e-9,
    rate: RATE_30,
    round: 'nearest',
    expectedFrame: 3,
  },
  {
    name: 'floor of 1001 seconds at NTSC 29.97 is frame 30000',
    seconds: 1001,
    rate: RATE_29_97,
    round: 'floor',
    expectedFrame: 30000,
  },
  {
    name: 'ceil of 1001 seconds at NTSC 29.97 is frame 30000',
    seconds: 1001,
    rate: RATE_29_97,
    round: 'ceil',
    expectedFrame: 30000,
  },
  {
    name: 'nearest of 1001 seconds at NTSC 29.97 is frame 30000',
    seconds: 1001,
    rate: RATE_29_97,
    round: 'nearest',
    expectedFrame: 30000,
  },
  {
    name: 'nearest of 1.001 seconds at NTSC 29.97 is frame 30',
    seconds: 1.001,
    rate: RATE_29_97,
    round: 'nearest',
    expectedFrame: 30,
  },
  {
    name: 'nearest of 1.001 seconds at film rate 23.976 is frame 24',
    seconds: 1.001,
    rate: RATE_23_976,
    round: 'nearest',
    expectedFrame: 24,
  },
  {
    name: 'floor of one hour at 30fps is frame 108000',
    seconds: 3600,
    rate: RATE_30,
    round: 'floor',
    expectedFrame: 108000,
  },
];

describe('secondsToFrame', () => {
  for (const conversionCase of conversionCases) {
    it(conversionCase.name, () => {
      const frame = secondsToFrame(
        conversionCase.seconds,
        conversionCase.rate,
        conversionCase.round,
      );
      expect(frame).toBe(conversionCase.expectedFrame);
    });
  }

  it('round-trips integer frames at common rates in every rounding mode', () => {
    const rates: Rate[] = [RATE_30, RATE_25, RATE_29_97, RATE_23_976, RATE_59_94];
    const frames: Frame[] = [
      toFrame(0),
      toFrame(1),
      toFrame(29),
      toFrame(30),
      toFrame(31),
      toFrame(90),
      toFrame(1000),
      toFrame(12345),
    ];
    for (const rate of rates) {
      for (const frame of frames) {
        const seconds = frameToSeconds(frame, rate);
        expect(secondsToFrame(seconds, rate, 'floor')).toBe(frame);
        expect(secondsToFrame(seconds, rate, 'ceil')).toBe(frame);
        expect(secondsToFrame(seconds, rate, 'nearest')).toBe(frame);
      }
    }
  });

  it('reports the offending seconds in the error message', () => {
    let caughtError: unknown = null;
    try {
      secondsToFrame(-1, RATE_30, 'floor');
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (caughtError instanceof CutwrightError) {
      expect(caughtError.finding.message).toContain('-1');
    }
  });
});

interface SecondsCase {
  frame: number;
  rate: Rate;
  expectedSeconds: number;
}

const secondsCases: SecondsCase[] = [
  { frame: 0, rate: RATE_30, expectedSeconds: 0 },
  { frame: 90, rate: RATE_30, expectedSeconds: 3 },
  { frame: 1, rate: RATE_25, expectedSeconds: 0.04 },
  { frame: 30, rate: RATE_30, expectedSeconds: 1 },
  { frame: 30000, rate: RATE_29_97, expectedSeconds: 1001 },
  { frame: 24000, rate: RATE_23_976, expectedSeconds: 1001 },
  { frame: 60000, rate: RATE_59_94, expectedSeconds: 1001 },
];

describe('frameToSeconds', () => {
  for (const secondsCase of secondsCases) {
    it(`converts frame ${String(secondsCase.frame)} at ${String(secondsCase.rate.num)}/${String(secondsCase.rate.den)} to ${String(secondsCase.expectedSeconds)} seconds`, () => {
      expect(frameToSeconds(toFrame(secondsCase.frame), secondsCase.rate)).toBe(
        secondsCase.expectedSeconds,
      );
    });
  }
});

describe('NTSC rates', () => {
  it('exports the NTSC rates as frozen rational rates', () => {
    expect(RATE_23_976).toEqual({ num: 24000, den: 1001 });
    expect(RATE_29_97).toEqual({ num: 30000, den: 1001 });
    expect(RATE_59_94).toEqual({ num: 60000, den: 1001 });
    expect(Object.isFrozen(RATE_23_976)).toBe(true);
    expect(Object.isFrozen(RATE_29_97)).toBe(true);
    expect(Object.isFrozen(RATE_59_94)).toBe(true);
  });
});

describe('toFrame', () => {
  it('mints a frame from a non-negative integer', () => {
    expect(toFrame(0)).toBe(0);
    expect(toFrame(42)).toBe(42);
  });

  it('normalises negative zero to frame 0', () => {
    expect(Object.is(toFrame(-0), 0)).toBe(true);
  });
});

describe('frameRange and rangeLength', () => {
  it('builds a frozen end-exclusive range', () => {
    const range = rangeOf(0, 30);
    expect(range).toEqual({ start: 0, end: 30 });
    expect(Object.isFrozen(range)).toBe(true);
  });

  it('measures length in frames, including empty and single-frame ranges', () => {
    expect(rangeLength(rangeOf(0, 30))).toBe(30);
    expect(rangeLength(rangeOf(10, 25))).toBe(15);
    expect(rangeLength(rangeOf(5, 5))).toBe(0);
    expect(rangeLength(rangeOf(7, 8))).toBe(1);
  });
});

describe('rangeContains', () => {
  it('contains frames from the start up to but not including the end', () => {
    const range = rangeOf(10, 20);
    expect(rangeContains(range, toFrame(10))).toBe(true);
    expect(rangeContains(range, toFrame(19))).toBe(true);
    expect(rangeContains(range, toFrame(20))).toBe(false);
    expect(rangeContains(range, toFrame(9))).toBe(false);
    expect(rangeContains(rangeOf(5, 5), toFrame(5))).toBe(false);
    expect(rangeContains(rangeOf(0, 1), toFrame(0))).toBe(true);
  });
});

interface OverlapCase {
  first: FrameRange;
  second: FrameRange;
  expected: boolean;
}

const overlapCases: OverlapCase[] = [
  { first: rangeOf(0, 10), second: rangeOf(5, 15), expected: true },
  { first: rangeOf(5, 15), second: rangeOf(0, 10), expected: true },
  { first: rangeOf(0, 20), second: rangeOf(5, 10), expected: true },
  { first: rangeOf(5, 10), second: rangeOf(0, 20), expected: true },
  { first: rangeOf(3, 7), second: rangeOf(3, 7), expected: true },
  { first: rangeOf(0, 10), second: rangeOf(10, 20), expected: false },
  { first: rangeOf(10, 20), second: rangeOf(0, 10), expected: false },
  { first: rangeOf(0, 5), second: rangeOf(10, 20), expected: false },
  { first: rangeOf(10, 20), second: rangeOf(0, 5), expected: false },
  { first: rangeOf(5, 5), second: rangeOf(0, 10), expected: false },
  { first: rangeOf(0, 10), second: rangeOf(5, 5), expected: false },
  { first: rangeOf(5, 5), second: rangeOf(5, 5), expected: false },
];

describe('rangesOverlap', () => {
  for (const overlapCase of overlapCases) {
    it(`reports overlap=${String(overlapCase.expected)} for [${String(overlapCase.first.start)}, ${String(overlapCase.first.end)}) against [${String(overlapCase.second.start)}, ${String(overlapCase.second.end)})`, () => {
      expect(rangesOverlap(overlapCase.first, overlapCase.second)).toBe(overlapCase.expected);
    });
  }
});

interface IntersectCase {
  name: string;
  first: FrameRange;
  second: FrameRange;
  expected: FrameRange | null;
}

const intersectCases: IntersectCase[] = [
  {
    name: 'partial overlap',
    first: rangeOf(0, 10),
    second: rangeOf(5, 15),
    expected: rangeOf(5, 10),
  },
  {
    name: 'partial overlap reversed',
    first: rangeOf(5, 15),
    second: rangeOf(0, 10),
    expected: rangeOf(5, 10),
  },
  { name: 'containment', first: rangeOf(0, 20), second: rangeOf(5, 10), expected: rangeOf(5, 10) },
  {
    name: 'identical ranges',
    first: rangeOf(3, 7),
    second: rangeOf(3, 7),
    expected: rangeOf(3, 7),
  },
  { name: 'disjoint ranges', first: rangeOf(0, 5), second: rangeOf(10, 20), expected: null },
  { name: 'touching ranges', first: rangeOf(0, 10), second: rangeOf(10, 20), expected: null },
  { name: 'empty range', first: rangeOf(5, 5), second: rangeOf(0, 10), expected: null },
];

describe('intersectRanges', () => {
  for (const intersectCase of intersectCases) {
    it(`intersects ${intersectCase.name}`, () => {
      const intersection = intersectRanges(intersectCase.first, intersectCase.second);
      if (intersectCase.expected === null) {
        expect(intersection).toBeNull();
      } else {
        expect(intersection).toEqual(intersectCase.expected);
        expect(Object.isFrozen(intersection)).toBe(true);
      }
    });
  }
});

describe('shiftRange', () => {
  it('shifts a range by a positive, negative and zero amount', () => {
    const range = rangeOf(10, 20);
    expect(shiftRange(range, 5)).toEqual(rangeOf(15, 25));
    expect(shiftRange(range, -5)).toEqual(rangeOf(5, 15));
    expect(shiftRange(range, -10)).toEqual(rangeOf(0, 10));
    const unshifted = shiftRange(range, 0);
    expect(unshifted).toEqual(range);
    expect(unshifted).not.toBe(range);
  });
});

describe('invalid time input throws CR-E1001', () => {
  const invalidSeconds: { name: string; seconds: unknown }[] = [
    { name: 'negative seconds', seconds: -1 },
    { name: 'negative fractional seconds', seconds: -0.5 },
    { name: 'NaN seconds', seconds: Number.NaN },
    { name: 'infinite seconds', seconds: Number.POSITIVE_INFINITY },
    { name: 'negative infinite seconds', seconds: Number.NEGATIVE_INFINITY },
    { name: 'string seconds', seconds: '1.5' },
    { name: 'null seconds', seconds: null },
  ];

  for (const invalidCase of invalidSeconds) {
    it(`rejects secondsToFrame with ${invalidCase.name}`, () => {
      expectInvalidTime(() => secondsToFrame(numberInput(invalidCase.seconds), RATE_30, 'floor'));
    });
  }

  const invalidRates: { name: string; rate: unknown }[] = [
    { name: 'zero numerator', rate: { num: 0, den: 1 } },
    { name: 'negative numerator', rate: { num: -30, den: 1 } },
    { name: 'zero denominator', rate: { num: 30, den: 0 } },
    { name: 'negative denominator', rate: { num: 30, den: -1 } },
    { name: 'fractional numerator', rate: { num: 29.97, den: 1 } },
    { name: 'fractional denominator', rate: { num: 30, den: 1.5 } },
    { name: 'NaN numerator', rate: { num: Number.NaN, den: 1 } },
    { name: 'NaN denominator', rate: { num: 30, den: Number.NaN } },
    { name: 'infinite numerator', rate: { num: Number.POSITIVE_INFINITY, den: 1 } },
    { name: 'infinite denominator', rate: { num: 30, den: Number.POSITIVE_INFINITY } },
    { name: 'string numerator', rate: { num: '30', den: 1 } },
    { name: 'string denominator', rate: { num: 30, den: '1' } },
    { name: 'missing numerator', rate: { den: 1 } },
    { name: 'missing denominator', rate: { num: 30 } },
    { name: 'null rate', rate: null },
    { name: 'undefined rate', rate: undefined },
    { name: 'numeric rate', rate: 30 },
  ];

  for (const invalidCase of invalidRates) {
    it(`rejects secondsToFrame with ${invalidCase.name} rate`, () => {
      expectInvalidTime(() => secondsToFrame(1, rateInput(invalidCase.rate), 'floor'));
    });
  }

  it('rejects frameToSeconds with an invalid rate', () => {
    expectInvalidTime(() => frameToSeconds(toFrame(90), rateInput({ num: 0, den: 1 })));
  });

  it('rejects secondsToFrame with an unknown rounding mode', () => {
    expectInvalidTime(() => secondsToFrame(1, RATE_30, roundInput('half-up')));
  });

  it('rejects seconds too large to convert to a finite frame', () => {
    expectInvalidTime(() => secondsToFrame(Number.MAX_VALUE, RATE_30, 'floor'));
  });

  const invalidFrames: { name: string; frame: unknown }[] = [
    { name: 'negative frame', frame: -1 },
    { name: 'fractional frame', frame: 1.5 },
    { name: 'NaN frame', frame: Number.NaN },
    { name: 'infinite frame', frame: Number.POSITIVE_INFINITY },
    { name: 'string frame', frame: '90' },
    { name: 'null frame', frame: null },
  ];

  for (const invalidCase of invalidFrames) {
    it(`rejects frameToSeconds with ${invalidCase.name}`, () => {
      expectInvalidTime(() => frameToSeconds(frameInput(invalidCase.frame), RATE_30));
    });
    it(`rejects toFrame with ${invalidCase.name}`, () => {
      expectInvalidTime(() => toFrame(numberInput(invalidCase.frame)));
    });
  }

  it('rejects a frame too large to express in finite seconds', () => {
    expectInvalidTime(() => frameToSeconds(frameInput(Number.MAX_VALUE), { num: 1, den: 2 }));
  });

  it('rejects frameRange with an invalid start or end frame', () => {
    expectInvalidTime(() => frameRange(frameInput(-1), toFrame(5)));
    expectInvalidTime(() => frameRange(frameInput(1.5), toFrame(5)));
    expectInvalidTime(() => frameRange(toFrame(0), frameInput(-1)));
    expectInvalidTime(() => frameRange(toFrame(0), frameInput(2.5)));
  });

  it('rejects frameRange whose end is before its start', () => {
    expectInvalidTime(() => frameRange(toFrame(10), toFrame(5)));
  });

  it('rejects range helpers given a missing or invalid range', () => {
    expectInvalidTime(() => rangeLength(rangeInput(null)));
    expectInvalidTime(() => rangeLength(rangeInput(42)));
    expectInvalidTime(() => rangeLength(rangeInput({ start: -1, end: 5 })));
    expectInvalidTime(() => rangeLength(rangeInput({ start: 0, end: -1 })));
    expectInvalidTime(() => rangeLength(rangeInput({ start: 10, end: 5 })));
    expectInvalidTime(() => rangeLength(rangeInput({ start: 0 })));
    expectInvalidTime(() => rangeLength(rangeInput({ start: 0, end: '5' })));
    expectInvalidTime(() => rangeContains(rangeInput(null), toFrame(0)));
    expectInvalidTime(() => rangesOverlap(rangeOf(0, 10), rangeInput(null)));
    expectInvalidTime(() => intersectRanges(rangeInput(null), rangeOf(0, 10)));
    expectInvalidTime(() => intersectRanges(rangeOf(0, 10), rangeInput({ start: 10, end: 5 })));
  });

  it('rejects rangeContains with an invalid frame', () => {
    expectInvalidTime(() => rangeContains(rangeOf(10, 20), frameInput(-1)));
  });

  it('rejects shiftRange with an invalid shift or range', () => {
    expectInvalidTime(() => shiftRange(rangeOf(10, 20), -11));
    expectInvalidTime(() => shiftRange(rangeOf(10, 20), numberInput(1.5)));
    expectInvalidTime(() => shiftRange(rangeOf(10, 20), Number.NaN));
    expectInvalidTime(() => shiftRange(rangeOf(10, 20), Number.POSITIVE_INFINITY));
    expectInvalidTime(() => shiftRange(rangeOf(10, 20), numberInput('5')));
    expectInvalidTime(() => shiftRange(rangeInput(null), 5));
  });

  it('rejects a shift whose end would overflow to a non-finite frame', () => {
    const hugeRange = frameRange(toFrame(0), frameInput(Number.MAX_VALUE));
    expectInvalidTime(() => shiftRange(hugeRange, Number.MAX_VALUE));
  });
});

describe('matchingWords', () => {
  const words = [
    { segmentId: 'L04', text: 'نسخه', startFrame: 190 },
    { segmentId: 'L04', text: '۱۴۰۰', startFrame: 210 },
    { segmentId: 'L04', text: '۱۴۰۰', startFrame: 245 },
    { segmentId: 'L03', text: '۱۴۰۰', startFrame: 90 },
  ];

  it('returns every exact match in a segment, in order', () => {
    expect(matchingWords(words, 'L04', '۱۴۰۰').map((word) => word.startFrame)).toEqual([210, 245]);
  });

  it('returns no words when the segment never speaks the word', () => {
    expect(matchingWords(words, 'L04', 'نبود')).toEqual([]);
    expect(matchingWords(words, 'L09', '۱۴۰۰')).toEqual([]);
    expect(matchingWords([], 'L04', '۱۴۰۰')).toEqual([]);
  });

  it('does not normalise text silently', () => {
    expect(matchingWords(words, 'L04', '1400')).toEqual([]);
  });
});

describe('normalizedRateKey', () => {
  it('reduces equivalent rates to one key and keeps distinct rates apart', () => {
    expect(normalizedRateKey({ num: 60, den: 2 })).toBe('30/1');
    expect(normalizedRateKey({ num: 30, den: 1 })).toBe('30/1');
    expect(normalizedRateKey({ num: 30000, den: 1001 })).toBe('30000/1001');
    expect(normalizedRateKey({ num: 0, den: 5 })).toBe('0/1');
    expect(normalizedRateKey({ num: 30, den: 0 })).toBe('30/0');
  });
});

describe('time helper signatures', () => {
  it('types every new helper exactly as declared in time.ts', () => {
    expectTypeOf(toFrame).toEqualTypeOf<(value: number) => Frame>();
    expectTypeOf(frameRange).toEqualTypeOf<(start: Frame, end: Frame) => FrameRange>();
    expectTypeOf(rangeLength).toEqualTypeOf<(range: FrameRange) => number>();
    expectTypeOf(rangeContains).toEqualTypeOf<(range: FrameRange, frame: Frame) => boolean>();
    expectTypeOf(rangesOverlap).toEqualTypeOf<(first: FrameRange, second: FrameRange) => boolean>();
    expectTypeOf(intersectRanges).toEqualTypeOf<
      (first: FrameRange, second: FrameRange) => FrameRange | null
    >();
    expectTypeOf(shiftRange).toEqualTypeOf<
      (range: FrameRange, deltaFrames: number) => FrameRange
    >();
  });
});
