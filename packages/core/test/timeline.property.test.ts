import { array, assert, integer, property } from 'fast-check';
import { describe, it } from 'vitest';

import type { FrameRange, Rate, Track, TrackChild, Transition } from '../src/index.js';
import {
  createClip,
  createStack,
  createTimeline,
  createTrack,
  createTransition,
  duration,
  flatten,
  frameRange,
  rangeOf,
  split,
  toFrame,
  trim,
  validateTimeline,
  validateTrack,
} from '../src/index.js';

/** 30 frames per second, the integer rate the properties use. */
const RATE_30: Rate = { num: 30, den: 1 };

/** Clip durations in frames: short clips up to about 17 seconds at 30fps. */
const arbitraryClipDurations = array(integer({ min: 1, max: 500 }), {
  minLength: 1,
  maxLength: 6,
});

/** Raw transition offset inputs, reduced modulo the neighbour duration. */
const arbitraryRawOffset = integer({ min: 0, max: 1000 });

/**
 * Builds a clip whose source range starts at zero.
 *
 * @param name - Clip name.
 * @param durationFrames - Clip duration in frames.
 * @returns The clip.
 */
function clipOfDuration(name: string, durationFrames: number) {
  return createClip(name, frameRange(toFrame(0), toFrame(durationFrames)), {
    sourcePath: `footage/${name}.mov`,
  });
}

/**
 * Tests whether a frame range equals the expected start and length.
 *
 * @param range - Range to test.
 * @param expectedStart - Expected first frame.
 * @param expectedLength - Expected length in frames.
 * @returns True when the range starts and ends where expected.
 */
function rangeIs(range: FrameRange, expectedStart: number, expectedLength: number): boolean {
  return range.start === expectedStart && range.end - range.start === expectedLength;
}

describe('track duration with transitions (property)', () => {
  it('duration of a track equals the sum of its children minus the transition overlap', () => {
    assert(
      property(
        arbitraryClipDurations,
        array(arbitraryRawOffset, { minLength: 0, maxLength: 10 }),
        (clipDurations, rawOffsets) => {
          const children: TrackChild[] = [];
          const transitions: Transition[] = [];
          const expectedRanges: { child: TrackChild; start: number; length: number }[] = [];
          let cursorFrames = 0;
          let transitionOverlapFrames = 0;
          for (let index = 0; index < clipDurations.length; index += 1) {
            const clipDuration = clipDurations[index];
            const nextClipDuration = clipDurations[index + 1];
            if (clipDuration === undefined) {
              return false;
            }
            const clip = clipOfDuration(`clip${String(index)}`, clipDuration);
            children.push(clip);
            expectedRanges.push({ child: clip, start: cursorFrames, length: clipDuration });
            cursorFrames += clipDuration;
            if (nextClipDuration !== undefined) {
              const rawInOffset = rawOffsets[index * 2] ?? 0;
              const rawOutOffset = rawOffsets[index * 2 + 1] ?? 0;
              const inOffsetFrames = 1 + (rawInOffset % clipDuration);
              const outOffsetFrames = 1 + (rawOutOffset % nextClipDuration);
              const transition = createTransition(
                `transition${String(index)}`,
                'SMPTE_Dissolve',
                inOffsetFrames,
                outOffsetFrames,
              );
              children.push(transition);
              transitions.push(transition);
              transitionOverlapFrames += inOffsetFrames + outOffsetFrames;
              expectedRanges.push({
                child: transition,
                start: cursorFrames - inOffsetFrames,
                length: inOffsetFrames + outOffsetFrames,
              });
            }
          }
          const track: Track = createTrack('V1', children);
          const sumOfChildren = children.reduce(
            (totalFrames, child) => totalFrames + duration(child),
            0,
          );
          const expectedDuration = clipDurations.reduce(
            (totalFrames, clipDuration) => totalFrames + clipDuration,
            0,
          );
          if (duration(track) !== expectedDuration) {
            return false;
          }
          if (duration(track) !== sumOfChildren - transitionOverlapFrames) {
            return false;
          }
          if (validateTrack(track).length !== 0) {
            return false;
          }
          for (const expectedRange of expectedRanges) {
            if (
              !rangeIs(
                rangeOf(track, expectedRange.child),
                expectedRange.start,
                expectedRange.length,
              )
            ) {
              return false;
            }
          }
          return transitions.length === Math.max(0, clipDurations.length - 1);
        },
      ),
      { seed: 20261220, numRuns: 200 },
    );
  });
});

describe('nested stack and timeline durations (property)', () => {
  it('a stack and its timeline last as long as their longest track', () => {
    assert(
      property(arbitraryClipDurations, (trackDurations) => {
        const tracks = trackDurations.map((trackDuration, index) =>
          createTrack(`track${String(index)}`, [
            clipOfDuration(`clip${String(index)}`, trackDuration),
          ]),
        );
        const stack = createStack('tracks', tracks);
        const timeline = createTimeline('nested', RATE_30, stack);
        const expectedDuration = Math.max(...trackDurations);
        if (duration(stack) !== expectedDuration || duration(timeline) !== expectedDuration) {
          return false;
        }
        if (validateTimeline(timeline).length !== 0) {
          return false;
        }
        for (let index = 0; index < tracks.length; index += 1) {
          const track = tracks[index];
          const trackDuration = trackDurations[index];
          if (track === undefined || trackDuration === undefined) {
            return false;
          }
          if (!rangeIs(rangeOf(stack, track), 0, trackDuration)) {
            return false;
          }
        }
        return true;
      }),
      { seed: 20261221, numRuns: 200 },
    );
  });

  it('flattening a stack concatenates its tracks in order', () => {
    assert(
      property(arbitraryClipDurations, (trackDurations) => {
        const tracks = trackDurations.map((trackDuration, index) =>
          createTrack(`track${String(index)}`, [
            clipOfDuration(`clip${String(index)}`, trackDuration),
          ]),
        );
        const flattened = flatten(createStack('tracks', tracks));
        const expectedDuration = trackDurations.reduce(
          (totalFrames, trackDuration) => totalFrames + trackDuration,
          0,
        );
        return (
          duration(flattened) === expectedDuration &&
          flattened.children.length === tracks.length &&
          validateTrack(flattened).length === 0 &&
          flattened.children.every(
            (child, index) => child.type === 'Clip' && child.name === `clip${String(index)}`,
          )
        );
      }),
      { seed: 20261222, numRuns: 200 },
    );
  });
});

describe('split and trim (property)', () => {
  it('splitting a clip partitions its source range and preserves track duration', () => {
    assert(
      property(integer({ min: 2, max: 1000 }), arbitraryRawOffset, (clipDuration, rawOffset) => {
        const offsetFrames = 1 + (rawOffset % (clipDuration - 1));
        const clip = clipOfDuration('A', clipDuration);
        const track = createTrack('V1', [clip]);
        const splitTrack = split(track, clip, offsetFrames);
        const [firstChild, secondChild] = splitTrack.children;
        if (firstChild?.type !== 'Clip' || secondChild?.type !== 'Clip') {
          return false;
        }
        return (
          duration(splitTrack) === clipDuration &&
          firstChild.sourceRange.start === clip.sourceRange.start &&
          firstChild.sourceRange.end === clip.sourceRange.start + offsetFrames &&
          secondChild.sourceRange.start === clip.sourceRange.start + offsetFrames &&
          secondChild.sourceRange.end === clip.sourceRange.end &&
          rangeOf(splitTrack, firstChild).start === 0 &&
          rangeOf(splitTrack, secondChild).start === offsetFrames &&
          validateTrack(splitTrack).length === 0
        );
      }),
      { seed: 20261223, numRuns: 200 },
    );
  });

  it('trimming a clip sets its duration and keeps its source start', () => {
    assert(
      property(
        integer({ min: 1, max: 1000 }),
        integer({ min: 1, max: 1000 }),
        (clipDuration, newDurationFrames) => {
          const clip = createClip('A', frameRange(toFrame(7), toFrame(7 + clipDuration)), {
            sourcePath: 'footage/A.mov',
          });
          const track = createTrack('V1', [clip]);
          const trimmedTrack = trim(track, clip, newDurationFrames);
          const [trimmedChild] = trimmedTrack.children;
          if (trimmedChild?.type !== 'Clip') {
            return false;
          }
          return (
            duration(trimmedTrack) === newDurationFrames &&
            trimmedChild.sourceRange.start === 7 &&
            trimmedChild.sourceRange.end === 7 + newDurationFrames &&
            validateTrack(trimmedTrack).length === 0
          );
        },
      ),
      { seed: 20261224, numRuns: 200 },
    );
  });
});
