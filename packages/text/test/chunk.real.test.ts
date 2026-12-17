import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { frameRange, toFrame } from '@cutwright/core';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import type {
  CaptionOverrideGroup,
  CaptionSegmentInput,
  CaptionTimingSegment,
} from '../src/index.js';
import { chunkCaptions, groupsFromOverrides, timeCaptionGroups } from '../src/index.js';

/**
 * Real-world caption tests (`@real`, `plan/testing.md` section 5):
 * fixtures stay outside the repo under `$CUTWRIGHT_FIXTURES` (default the
 * Studio checkout, as `fixtures.manifest.yaml` records). These tests
 * fail explicitly, naming the missing files, when a required reel is
 * absent: a `@real` gate that silently passes without checking a reel
 * proves nothing. With fixtures present they prove reel 15's stored
 * caption groups are reproduced from overrides and that automatic
 * chunking on reels 10 to 15 passes the cue-QA invariants on the
 * auto-chunked output (partitioned words, groups inside their segment,
 * ordered non-overlapping frame spans that stay inside the cut).
 */

/** Fixtures root: environment override, else the Studio default. */
const FIXTURES_ROOT = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';

/** Sina series reels with stored captions, in order. */
const REELS = [
  '10-tl-database',
  '11-1110-engineer',
  '12-dont-say-yes',
  '13-52-minutes',
  '14-ram-307-to-8',
  '15-twenty-times-faster',
] as const;

/** One Studio timeline segment on reel frames. */
interface StudioSegment {
  id: string;
  f0: number;
  f1: number;
}

/** One Studio aligned word on reel seconds. */
interface StudioWord {
  seg: string;
  text: string;
  start: number;
  end: number;
}

/** One stored caption group as `[word count, text, highlights]`. */
type StoredGroup = [number, string, [string, string][]];

/**
 * Reads a JSON fixture as an array or record, failing the test with the
 * path when the shape is unexpected.
 *
 * @param path - Fixture file path.
 * @returns The parsed JSON value.
 */
function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

/**
 * Loads one reel's timeline segments, aligned words and stored caption
 * groups, keeping only the segments of this reel's chosen cut variant
 * (a stored `captions.yaml` may carry alternate openings for other
 * variants, exactly as Studio `build_captions.py` filters them).
 *
 * @param reel - Reel folder name, such as `15-twenty-times-faster`.
 * @returns Timeline segments, segment inputs, timing segments and the
 *   stored groups keyed by segment id.
 */
function loadReel(reel: string): {
  segments: StudioSegment[];
  inputs: CaptionSegmentInput[];
  timing: CaptionTimingSegment[];
  stored: Record<string, StoredGroup[]>;
  rate: { num: number; den: number };
} {
  const editDir = join(FIXTURES_ROOT, 'creators', 'sina', 'reels', reel, 'edit');
  const timeline = readJson(join(editDir, 'timeline.json')) as {
    fps?: unknown;
    segments?: unknown;
  };
  const rawSegments = timeline.segments as StudioSegment[];
  const fpsValue = timeline.fps;
  const fps = typeof fpsValue === 'number' && Number.isInteger(fpsValue) ? fpsValue : 30;
  const words = readJson(join(editDir, 'words.json')) as StudioWord[];
  const stored = parse(readFileSync(join(editDir, 'captions.yaml'), 'utf8')) as Record<
    string,
    StoredGroup[]
  >;
  const inputs: CaptionSegmentInput[] = [];
  const timing: CaptionTimingSegment[] = [];
  for (const seg of rawSegments) {
    const ownWords = words
      .filter((word) => word.seg === seg.id)
      .map((word) => ({ text: word.text, startSeconds: word.start, endSeconds: word.end }));
    inputs.push({ id: seg.id, words: ownWords });
    timing.push({
      id: seg.id,
      range: frameRange(toFrame(seg.f0), toFrame(seg.f1)),
      words: ownWords,
    });
  }
  return {
    segments: rawSegments,
    inputs,
    timing,
    stored,
    rate: { num: fps, den: 1 },
  };
}

/**
 * Converts stored Studio groups (`[count, text, [[phrase, tone]]]`) to
 * Cutwright edit overrides (`[count, text, { highlight: { phrase: tone } }]`).
 *
 * @param groups - Stored groups of one segment.
 * @returns Cutwright caption override groups.
 */
function toOverrides(groups: readonly StoredGroup[]): CaptionOverrideGroup[] {
  return groups.map((group): CaptionOverrideGroup => {
    const [wordCount, text, highlights] = group;
    if (highlights.length === 0) {
      return [wordCount, text];
    }
    const highlight: Record<string, string> = {};
    for (const [phrase, tone] of highlights) {
      highlight[phrase] = tone;
    }
    return [wordCount, text, { highlight }];
  });
}

/**
 * Fails the test explicitly when a required reel's three inputs are
 * missing, naming every missing file and the fixtures root to fix, so
 * `@real` can never pass without actually checking the reel.
 *
 * @param reel - Reel folder name.
 */
function requireReel(reel: string): void {
  const editDir = join(FIXTURES_ROOT, 'creators', 'sina', 'reels', reel, 'edit');
  const missing = ['captions.yaml', 'words.json', 'timeline.json']
    .map((fileName) => join(editDir, fileName))
    .filter((path) => !existsSync(path));
  expect(
    missing,
    `real fixtures for reel ${reel} are missing under CUTWRIGHT_FIXTURES=${FIXTURES_ROOT}; ` +
      `set CUTWRIGHT_FIXTURES to the Studio checkout (see fixtures.manifest.yaml): ${missing.join(', ')}`,
  ).toEqual([]);
}

describe('@real reel 15 stored captions reproduced from overrides', () => {
  it('reproduces every stored group of the chosen cut', () => {
    requireReel('15-twenty-times-faster');
    const reel = loadReel('15-twenty-times-faster');
    expect(reel.inputs.length).toBeGreaterThan(0);
    for (const input of reel.inputs) {
      const storedGroups = reel.stored[input.id];
      expect(storedGroups, `stored captions for ${input.id}`).toBeDefined();
      if (storedGroups === undefined) {
        continue;
      }
      const reproduced = groupsFromOverrides(input, toOverrides(storedGroups));
      expect(reproduced.map((group) => group.wordCount)).toEqual(
        storedGroups.map((group) => group[0]),
      );
      expect(reproduced.map((group) => group.text)).toEqual(storedGroups.map((group) => group[1]));
      expect(reproduced.map((group) => group.segmentId)).toEqual(storedGroups.map(() => input.id));
      for (const [index, group] of reproduced.entries()) {
        const storedHighlights = storedGroups[index]?.[2] ?? [];
        expect(group.highlights).toEqual(
          storedHighlights.map(([phrase, tone]) => ({ text: phrase, tone })),
        );
      }
      // Word counts of the stored groups cover the aligned words exactly.
      expect(reproduced.map((group) => group.wordCount).reduce((a, b) => a + b, 0)).toBe(
        input.words.length,
      );
    }
  });

  it('times the reproduced reel 15 groups inside their cuts', () => {
    requireReel('15-twenty-times-faster');
    const reel = loadReel('15-twenty-times-faster');
    expect(reel.inputs.length).toBeGreaterThan(0);
    const groups = reel.inputs.flatMap((input) =>
      groupsFromOverrides(input, toOverrides(reel.stored[input.id] ?? [])),
    );
    const timed = timeCaptionGroups(groups, reel.timing, reel.rate);
    expect(timed).toHaveLength(groups.length);
    const segmentById = new Map(reel.timing.map((seg) => [seg.id, seg]));
    for (const group of timed) {
      const owner = segmentById.get(group.segmentId);
      expect(owner).toBeDefined();
      if (owner === undefined) {
        continue;
      }
      expect(group.range.start).toBeGreaterThanOrEqual(owner.range.start);
      expect(group.range.end).toBeLessThanOrEqual(owner.range.end);
      expect(group.range.end).toBeGreaterThan(group.range.start);
    }
    for (const seg of reel.timing) {
      const own = timed.filter((group) => group.segmentId === seg.id);
      expect(own[own.length - 1]?.range.end).toBe(seg.range.end);
      for (let index = 1; index < own.length; index += 1) {
        const previous = own[index - 1];
        const current = own[index];
        expect(previous).toBeDefined();
        expect(current).toBeDefined();
        if (previous !== undefined && current !== undefined) {
          expect(current.range.start).toBeGreaterThanOrEqual(previous.range.end);
        }
      }
    }
  });
});

for (const reelName of REELS) {
  describe(`@real auto chunking cue QA on ${reelName}`, () => {
    it('partitions every word once and times groups inside their segment', () => {
      requireReel(reelName);
      const reel = loadReel(reelName);
      expect(reel.inputs.length).toBeGreaterThan(0);
      const groups = chunkCaptions(reel.inputs, { minWords: 3, maxWords: 5 });
      expect(groups.length).toBeGreaterThan(0);
      for (const input of reel.inputs) {
        const own = groups.filter((group) => group.segmentId === input.id);
        expect(own.map((group) => group.wordCount).reduce((a, b) => a + b, 0)).toBe(
          input.words.length,
        );
        let nextIndex = 0;
        for (const group of own) {
          expect(group.startWordIndex).toBe(nextIndex);
          expect(group.wordCount).toBeGreaterThan(0);
          expect(group.text).toBe(
            input.words
              .slice(group.startWordIndex, group.startWordIndex + group.wordCount)
              .map((word) => word.text)
              .join(' '),
          );
          nextIndex += group.wordCount;
        }
        expect(nextIndex).toBe(input.words.length);
      }
      // Cue QA shape: every timed group is non-empty, ordered and inside
      // its segment, and the last group holds to the segment end.
      const timed = timeCaptionGroups(groups, reel.timing, reel.rate);
      expect(timed).toHaveLength(groups.length);
      for (const seg of reel.timing) {
        const own = timed.filter((group) => group.segmentId === seg.id);
        for (const [index, group] of own.entries()) {
          expect(group.range.start).toBeGreaterThanOrEqual(seg.range.start);
          expect(group.range.end).toBeLessThanOrEqual(seg.range.end);
          expect(group.range.end).toBeGreaterThan(group.range.start);
          if (index > 0) {
            const previous = own[index - 1];
            expect(previous).toBeDefined();
            if (previous !== undefined) {
              expect(group.range.start).toBeGreaterThanOrEqual(previous.range.end);
            }
          }
        }
        expect(own[own.length - 1]?.range.end).toBe(seg.range.end);
      }
    });
  });
}
