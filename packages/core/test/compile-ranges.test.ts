import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  MATTE_HANDLE_SECONDS_DEFAULT,
  expandFrameRange,
  matteRangeCacheKey,
  mergeFrameRanges,
  planMatteRanges,
  totalMatteFrames,
} from '../src/compile/ranges.js';
import type { MatteCueSpan } from '../src/compile/ranges.js';
import { CutwrightError } from '../src/findings.js';
import { frameRange, toFrame } from '../src/time.js';

/**
 * Tests for the matte range planner (task P8.06): cue layers that need
 * the person (`back`, `wall`), handle expansion, overlap merging, and
 * per-range cache keys that stay stable when an unrelated cue is added.
 */

const RATE_30 = { num: 30, den: 1 };

/**
 * Builds one cue span in source frame space.
 *
 * @param sourceId - Source the cue span belongs to.
 * @param layer - Graphics layer of the cue.
 * @param start - First cue frame.
 * @param end - First frame after the cue.
 * @returns The cue span.
 */
function cueSpan(
  sourceId: string,
  layer: MatteCueSpan['layer'],
  start: number,
  end: number,
): MatteCueSpan {
  return { sourceId, layer, range: frameRange(toFrame(start), toFrame(end)) };
}

describe('mergeFrameRanges', () => {
  it('sorts, merges overlaps and touching ranges, and drops empty ranges', () => {
    const merged = mergeFrameRanges([
      frameRange(toFrame(40), toFrame(50)),
      frameRange(toFrame(10), toFrame(20)),
      frameRange(toFrame(20), toFrame(35)),
      frameRange(toFrame(90), toFrame(90)),
    ]);
    expect(merged).toEqual([
      frameRange(toFrame(10), toFrame(35)),
      frameRange(toFrame(40), toFrame(50)),
    ]);
  });

  it('keeps disjoint ranges apart in order', () => {
    expect(
      mergeFrameRanges([
        frameRange(toFrame(100), toFrame(110)),
        frameRange(toFrame(0), toFrame(5)),
      ]),
    ).toEqual([frameRange(toFrame(0), toFrame(5)), frameRange(toFrame(100), toFrame(110))]);
  });

  it('satisfies merge invariants for arbitrary ranges (property)', () => {
    const rangeArb = fc
      .record({
        start: fc.integer({ min: 0, max: 500 }),
        length: fc.integer({ min: 0, max: 120 }),
      })
      .map(({ start, length }) => frameRange(toFrame(start), toFrame(start + length)));
    fc.assert(
      fc.property(fc.array(rangeArb, { maxLength: 12 }), (ranges) => {
        const merged = mergeFrameRanges(ranges);
        // Sorted, non-empty, and separated by at least one frame.
        for (let index = 0; index < merged.length; index += 1) {
          const current = merged[index];
          if (current === undefined) {
            return false;
          }
          if (current.end <= current.start) {
            return false;
          }
          const next = merged[index + 1];
          if (next !== undefined && next.start <= current.end) {
            return false;
          }
        }
        // The union covers exactly the same frames as the input.
        const coveredBy = (rangeList: typeof merged): Set<number> => {
          const frames = new Set<number>();
          for (const range of rangeList) {
            for (let frame: number = range.start; frame < range.end; frame += 1) {
              frames.add(frame);
            }
          }
          return frames;
        };
        const before = coveredBy(ranges);
        const after = coveredBy(merged);
        if (before.size !== after.size) {
          return false;
        }
        for (const frame of before) {
          if (!after.has(frame)) {
            return false;
          }
        }
        // Merging is idempotent.
        return JSON.stringify(mergeFrameRanges(merged)) === JSON.stringify(merged);
      }),
    );
  });
});

describe('expandFrameRange', () => {
  it('expands both sides by the handle and clamps at 0 and at the source length', () => {
    expect(expandFrameRange(frameRange(toFrame(10), toFrame(20)), 15, 100)).toEqual(
      frameRange(toFrame(0), toFrame(35)),
    );
    expect(expandFrameRange(frameRange(toFrame(90), toFrame(100)), 15, 100)).toEqual(
      frameRange(toFrame(75), toFrame(100)),
    );
  });

  it('refuses a fractional or negative handle', () => {
    expect(() => expandFrameRange(frameRange(toFrame(10), toFrame(20)), 1.5)).toThrow();
    expect(() => expandFrameRange(frameRange(toFrame(10), toFrame(20)), -1)).toThrow();
  });
});

describe('planMatteRanges', () => {
  it('mattes two ranges for two back cues, with the default 0.5 s handle at 30 fps', () => {
    expect(MATTE_HANDLE_SECONDS_DEFAULT).toBe(0.5);
    const plan = planMatteRanges(
      [cueSpan('take-a', 'back', 100, 130), cueSpan('take-a', 'back', 300, 340)],
      [],
      { rate: RATE_30 },
    );
    expect(plan.bySource.get('take-a')).toEqual([
      frameRange(toFrame(85), toFrame(145)),
      frameRange(toFrame(285), toFrame(355)),
    ]);
    expect(totalMatteFrames(plan)).toBe(60 + 70);
  });

  it('ignores front and full cues, keeps wall cues, and adds person-needed ranges', () => {
    const plan = planMatteRanges(
      [
        cueSpan('take-a', 'front', 100, 130),
        cueSpan('take-a', 'full', 200, 230),
        cueSpan('take-a', 'wall', 300, 330),
      ],
      [{ sourceId: 'take-b', range: frameRange(toFrame(50), toFrame(80)) }],
      { rate: RATE_30, handleSeconds: 0 },
    );
    expect(plan.bySource.get('take-a')).toEqual([frameRange(toFrame(300), toFrame(330))]);
    expect(plan.bySource.get('take-b')).toEqual([frameRange(toFrame(50), toFrame(80))]);
  });

  it('merges overlapping cue ranges per source and keeps sources apart', () => {
    const plan = planMatteRanges(
      [
        cueSpan('take-a', 'back', 100, 200),
        cueSpan('take-a', 'back', 150, 250),
        cueSpan('take-b', 'back', 100, 200),
      ],
      [],
      { rate: RATE_30, handleSeconds: 0 },
    );
    expect(plan.bySource.get('take-a')).toEqual([frameRange(toFrame(100), toFrame(250))]);
    expect(plan.bySource.get('take-b')).toEqual([frameRange(toFrame(100), toFrame(200))]);
  });

  it('clamps expanded ranges to the declared source lengths', () => {
    const plan = planMatteRanges([cueSpan('take-a', 'back', 5, 95)], [], {
      rate: RATE_30,
      handleSeconds: 1,
      sourceLengths: { 'take-a': 100 },
    });
    expect(plan.bySource.get('take-a')).toEqual([frameRange(toFrame(0), toFrame(100))]);
  });

  it('returns an empty plan when no cue or node needs the person', () => {
    const plan = planMatteRanges([cueSpan('take-a', 'front', 100, 130)], [], { rate: RATE_30 });
    expect(plan.bySource.size).toBe(0);
    expect(totalMatteFrames(plan)).toBe(0);
  });

  it('refuses a cue span that starts at or past the known source end instead of dropping it silently', () => {
    // A span past the source end means the compiler mapped the cue
    // wrongly; planning nothing for it would composite the person
    // opaque over the back with no error anywhere.
    let caughtError: unknown = null;
    try {
      planMatteRanges([cueSpan('take-a', 'back', 100, 130)], [], {
        rate: RATE_30,
        handleSeconds: 0,
        sourceLengths: { 'take-a': 100 },
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (caughtError instanceof CutwrightError) {
      expect(caughtError.finding.code).toBe('CR-E1001');
      expect(caughtError.finding.message).toContain('take-a');
    }
    // The same refusal covers a node-declared person range.
    expect(() =>
      planMatteRanges([], [{ sourceId: 'take-b', range: frameRange(toFrame(50), toFrame(80)) }], {
        rate: RATE_30,
        handleSeconds: 0,
        sourceLengths: { 'take-b': 50 },
      }),
    ).toThrow();
  });

  it('refuses a negative handle time', () => {
    expect(() =>
      planMatteRanges([cueSpan('take-a', 'back', 100, 130)], [], {
        rate: RATE_30,
        handleSeconds: -0.5,
      }),
    ).toThrow();
  });
});

describe('matteRangeCacheKey', () => {
  it('keeps existing range keys when a third cue adds a new range', () => {
    const matteParams = { device: 'cpu', engine: 'mattehq' };
    const twoCues = planMatteRanges(
      [cueSpan('take-a', 'back', 100, 130), cueSpan('take-a', 'back', 300, 340)],
      [],
      { rate: RATE_30 },
    );
    const threeCues = planMatteRanges(
      [
        cueSpan('take-a', 'back', 100, 130),
        cueSpan('take-a', 'back', 300, 340),
        cueSpan('take-a', 'back', 500, 540),
      ],
      [],
      { rate: RATE_30 },
    );
    const keysOf = (plan: typeof twoCues): string[] =>
      (plan.bySource.get('take-a') ?? []).map((range) =>
        matteRangeCacheKey('take-a', range, matteParams),
      );
    const twoKeys = keysOf(twoCues);
    const threeKeys = keysOf(threeCues);
    expect(threeKeys.slice(0, 2)).toEqual(twoKeys);
    expect(threeKeys[2]).toBeDefined();
    expect(new Set(threeKeys).size).toBe(3);
  });

  it('changes when the range or the matte parameters change', () => {
    const range = frameRange(toFrame(85), toFrame(145));
    const base = matteRangeCacheKey('take-a', range, { device: 'cpu' });
    expect(
      matteRangeCacheKey('take-a', frameRange(toFrame(85), toFrame(146)), { device: 'cpu' }),
    ).not.toBe(base);
    expect(matteRangeCacheKey('take-a', range, { device: 'cuda' })).not.toBe(base);
    expect(matteRangeCacheKey('take-b', range, { device: 'cpu' })).not.toBe(base);
    // Key order in the params object does not matter.
    expect(matteRangeCacheKey('take-a', range, { engine: 'mattehq', device: 'cpu' })).toBe(
      matteRangeCacheKey('take-a', range, { device: 'cpu', engine: 'mattehq' }),
    );
  });

  it('ignores zero-length cue ranges and supports zero handleSeconds', () => {
    const plan = planMatteRanges(
      [cueSpan('take-a', 'back', 10, 10), cueSpan('take-a', 'wall', 30, 60)],
      [],
      { rate: RATE_30, handleSeconds: 0 },
    );
    expect(plan.bySource.get('take-a')).toEqual([frameRange(toFrame(30), toFrame(60))]);
  });
});
