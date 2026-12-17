import * as fc from 'fast-check';
import { CutwrightError, frameRange, toFrame } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { CaptionGroup, CaptionTimingSegment, CaptionWord } from '../src/index.js';
import { timeCaptionGroups } from '../src/index.js';

/** 30 fps reel rate: the Studio delivery profile for reels 10 to 15. */
const RATE_30 = { num: 30, den: 1 };

/**
 * Builds one caption word at reel-timeline seconds.
 *
 * @param text - Word text.
 * @param startSeconds - Reel start time in seconds.
 * @param endSeconds - Reel end time in seconds.
 * @returns The caption word.
 */
function wordAt(text: string, startSeconds: number, endSeconds: number): CaptionWord {
  return { text, startSeconds, endSeconds };
}

/**
 * Builds a timing segment spanning frames 90 to 180 (3.0 to 6.0 seconds
 * at 30 fps) with words at fractional frame positions, so ceil and floor
 * rounding is visible in the expected frames.
 *
 * @returns The timing segment and its words.
 */
function fractionalSegment(): CaptionTimingSegment {
  return {
    id: 'L01',
    range: frameRange(toFrame(90), toFrame(180)),
    words: [
      wordAt('یک', 3.01, 3.4),
      wordAt('دو', 3.5, 3.9),
      wordAt('سه', 4.02, 4.5),
      wordAt('چهار', 4.6, 5.0),
      wordAt('پنج', 5.2, 5.6),
    ],
  };
}

/**
 * Builds caption groups tiling `wordCount` words of one segment.
 *
 * @param segmentId - Segment id.
 * @param counts - Word count per group, in order.
 * @returns The groups.
 */
function groupsFor(segmentId: string, counts: readonly number[]): CaptionGroup[] {
  const groups: CaptionGroup[] = [];
  let startWordIndex = 0;
  for (const wordCount of counts) {
    groups.push({
      segmentId,
      startWordIndex,
      wordCount,
      text: `group-${String(startWordIndex)}`,
      highlights: [],
    });
    startWordIndex += wordCount;
  }
  return groups;
}

/**
 * Asserts `body` throws a `CutwrightError` carrying code CR-E1001. A
 * try/catch is used instead of `expect.objectContaining` so the caught
 * finding stays typed under the strict lint rules.
 *
 * @param body - Call expected to throw.
 */
function expectTimingError(body: () => unknown): void {
  let caught: unknown;
  try {
    body();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CutwrightError);
  expect((caught as CutwrightError).finding.code).toBe('CR-E1001');
}

/**
 * Unit and property tests for frame-exact caption timing: a group shows
 * from its first word's start (rounded up to a frame) to the next group's
 * start or the segment end (rounded down), so no caption leaks across a
 * cut (EDITING_PLAYBOOK 2026-11-06).
 */
describe('timeCaptionGroups', () => {
  it('rounds starts up and ends down to frames inside the segment', () => {
    const timed = timeCaptionGroups(groupsFor('L01', [2, 3]), [fractionalSegment()], RATE_30);
    // First word starts at 3.01 s = frame 90.3, so ceil gives 91.
    expect(timed[0]?.range.start).toBe(91);
    // Next group starts at 4.02 s = frame 120.6, so floor gives 120 and
    // the next group starts at ceil 121: a one-frame gap, never overlap.
    expect(timed[0]?.range.end).toBe(120);
    expect(timed[1]?.range.start).toBe(121);
    // The last group holds to the end of its segment picture.
    expect(timed[1]?.range.end).toBe(180);
    expect(timed[0]?.text).toBe('group-0');
    expect(timed[1]?.startWordIndex).toBe(2);
  });

  it('keeps exact frame times exact', () => {
    const input: CaptionTimingSegment = {
      id: 'L01',
      range: frameRange(toFrame(90), toFrame(180)),
      words: [wordAt('یک', 3.0, 3.5), wordAt('دو', 3.5, 4.0), wordAt('سه', 4.0, 5.0)],
    };
    const timed = timeCaptionGroups(groupsFor('L01', [1, 2]), [input], RATE_30);
    expect(timed[0]?.range.start).toBe(90);
    expect(timed[0]?.range.end).toBe(105);
    expect(timed[1]?.range.start).toBe(105);
    expect(timed[1]?.range.end).toBe(180);
  });

  it('clamps a start that rounds before the segment to the segment start', () => {
    const input: CaptionTimingSegment = {
      id: 'L01',
      range: frameRange(toFrame(100), toFrame(200)),
      words: [wordAt('یک', 3.3, 3.9), wordAt('دو', 4.0, 4.9), wordAt('سه', 5.0, 5.9)],
    };
    const timed = timeCaptionGroups(groupsFor('L01', [1, 2]), [input], RATE_30);
    // 3.3 s ceils to frame 99, before the segment cut at 100.
    expect(timed[0]?.range.start).toBe(100);
    expect(timed[1]?.range.end).toBe(200);
  });

  it('holds the only group of a segment to the segment end', () => {
    const timed = timeCaptionGroups(groupsFor('L01', [5]), [fractionalSegment()], RATE_30);
    expect(timed).toHaveLength(1);
    expect(timed[0]?.range.end).toBe(180);
  });

  it('returns no timed groups for no groups', () => {
    expect(timeCaptionGroups([], [fractionalSegment()], RATE_30)).toEqual([]);
  });

  it('times several segments in segment order without crossing a cut', () => {
    const first = fractionalSegment();
    const second: CaptionTimingSegment = {
      id: 'L02',
      range: frameRange(toFrame(180), toFrame(270)),
      words: [wordAt('شش', 6.01, 6.5), wordAt('هفت', 6.6, 7.0), wordAt('هشت', 8.0, 8.9)],
    };
    const timed = timeCaptionGroups(
      [...groupsFor('L02', [1, 2]), ...groupsFor('L01', [2, 3])],
      [first, second],
      RATE_30,
    );
    expect(timed.map((group) => group.segmentId)).toEqual(['L01', 'L01', 'L02', 'L02']);
    for (const group of timed) {
      const owner = group.segmentId === 'L01' ? first : second;
      expect(group.range.start).toBeGreaterThanOrEqual(owner.range.start);
      expect(group.range.end).toBeLessThanOrEqual(owner.range.end);
      expect(group.range.end).toBeGreaterThan(group.range.start);
    }
    expect(timed[3]?.range.end).toBe(270);
  });

  it('rejects a group whose rounded span is empty', () => {
    const input: CaptionTimingSegment = {
      id: 'L01',
      range: frameRange(toFrame(90), toFrame(180)),
      words: [wordAt('یک', 3.01, 3.02), wordAt('دو', 3.02, 3.5), wordAt('سه', 4.0, 5.0)],
    };
    let caught: unknown;
    try {
      timeCaptionGroups(groupsFor('L01', [1, 2]), [input], RATE_30);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    expect((caught as CutwrightError).finding.code).toBe('CR-E1001');
  });

  it('rejects a group naming an unknown segment', () => {
    expectTimingError(() =>
      timeCaptionGroups(groupsFor('L99', [1]), [fractionalSegment()], RATE_30),
    );
  });

  it('rejects a group starting beyond the segment words', () => {
    const stray: CaptionGroup = {
      segmentId: 'L01',
      startWordIndex: 99,
      wordCount: 1,
      text: 'stray',
      highlights: [],
    };
    expectTimingError(() => timeCaptionGroups([stray], [fractionalSegment()], RATE_30));
  });

  it('rejects a group followed by a group starting beyond the segment words', () => {
    const stray: CaptionGroup = {
      segmentId: 'L01',
      startWordIndex: 99,
      wordCount: 1,
      text: 'stray',
      highlights: [],
    };
    expectTimingError(() =>
      timeCaptionGroups([...groupsFor('L01', [1]), stray], [fractionalSegment()], RATE_30),
    );
  });

  it('never overlaps or leaves the segment for spaced word times (property)', () => {
    const arbitrary = fc.record({
      segmentStartFrame: fc.integer({ min: 0, max: 900 }),
      wordCount: fc.integer({ min: 1, max: 12 }),
      groupWordCount: fc.integer({ min: 1, max: 4 }),
    });
    fc.assert(
      fc.property(arbitrary, ({ segmentStartFrame, wordCount, groupWordCount }) => {
        // Words start at least two frames apart, so ceil/floor spans stay
        // non-empty: start times sit mid-frame to exercise the rounding.
        const frameDurationSeconds = 1 / 30;
        const words: CaptionWord[] = [];
        for (let index = 0; index < wordCount; index += 1) {
          const startSeconds =
            (segmentStartFrame + index * 3) * frameDurationSeconds + frameDurationSeconds / 2;
          words.push({
            text: `w${String(index)}`,
            startSeconds,
            endSeconds: startSeconds + frameDurationSeconds,
          });
        }
        const segmentEndFrame = segmentStartFrame + wordCount * 3 + 30;
        const input: CaptionTimingSegment = {
          id: 'L01',
          range: frameRange(toFrame(segmentStartFrame), toFrame(segmentEndFrame)),
          words,
        };
        const counts: number[] = [];
        let remaining = wordCount;
        while (remaining > 0) {
          const take = Math.min(remaining, groupWordCount);
          counts.push(take);
          remaining -= take;
        }
        const timed = timeCaptionGroups(groupsFor('L01', counts), [input], RATE_30);
        for (const [index, group] of timed.entries()) {
          expect(group.range.start).toBeGreaterThanOrEqual(segmentStartFrame);
          expect(group.range.end).toBeLessThanOrEqual(segmentEndFrame);
          expect(group.range.end).toBeGreaterThan(group.range.start);
          if (index > 0) {
            expect(group.range.start).toBeGreaterThanOrEqual(timed[index - 1]?.range.end ?? 0);
          }
        }
        expect(timed[timed.length - 1]?.range.end).toBe(segmentEndFrame);
      }),
      { numRuns: 150 },
    );
  });
});
