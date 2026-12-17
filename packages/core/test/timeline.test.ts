import { readFileSync } from 'node:fs';

import { describe, expect, expectTypeOf, it } from 'vitest';

import type {
  Clip,
  ClipKind,
  FrameRange,
  Gap,
  OtioObject,
  Rate,
  Stack,
  Timeline,
  Track,
  TrackChild,
  Transition,
} from '../src/index.js';
import {
  CutwrightError,
  append,
  assertValidTimeline,
  createClip,
  createGap,
  createStack,
  createTimeline,
  createTrack,
  createTransition,
  duration,
  flatten,
  frameRange,
  insert,
  rangeOf,
  split,
  toFrame,
  toOtioJson,
  trim,
  validateStack,
  validateTimeline,
  validateTrack,
  writeOtio,
} from '../src/index.js';

/** 30 frames per second, the integer rate the sample timeline uses. */
const RATE_30: Rate = { num: 30, den: 1 };

/**
 * Builds a frozen end-exclusive range from plain frame numbers for tests.
 *
 * @param start - First frame of the range.
 * @param end - Frame after the last frame of the range.
 * @returns The range for `start` to `end`.
 */
function sourceRange(start: number, end: number): FrameRange {
  return frameRange(toFrame(start), toFrame(end));
}

/**
 * Builds a media clip over a source range.
 *
 * @param name - Clip name.
 * @param start - First source frame.
 * @param end - Frame after the last source frame.
 * @param sourcePath - Media file the clip references.
 * @returns The clip.
 */
function mediaClip(name: string, start: number, end: number, sourcePath: string): Clip {
  return createClip(name, sourceRange(start, end), { sourcePath });
}

/**
 * Casts a test value to a track without checking it, so invalid-input tests
 * can pass shapes the type system would normally refuse (task P1.07 requires
 * validation to report them as findings, not crash).
 *
 * @param value - The value to cast.
 * @returns The same value typed as a track.
 */
function trackInput(value: unknown): Track {
  return value as Track;
}

/**
 * Casts a test value to a timeline without checking it, for invalid-input
 * validation tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a timeline.
 */
function timelineInput(value: unknown): Timeline {
  return value as Timeline;
}

/**
 * Casts a test value to a stack without checking it, for invalid-input
 * validation tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a stack.
 */
function stackInput(value: unknown): Stack {
  return value as Stack;
}

/**
 * Casts a test value to a clip without checking it, for invalid-input
 * validation tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a clip.
 */
function clipInput(value: unknown): Clip {
  return value as Clip;
}

/**
 * Casts a test value to a gap without checking it, for invalid-input
 * validation tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a gap.
 */
function gapInput(value: unknown): Gap {
  return value as Gap;
}

/**
 * Casts a test value to a track child without checking it, for
 * invalid-input validation and operation tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a track child.
 */
function childInput(value: unknown): TrackChild {
  return value as TrackChild;
}

/**
 * Casts a test value to a number without checking it, for invalid operation
 * argument tests.
 *
 * @param value - The value to cast.
 * @returns The same value typed as a number.
 */
function numberInput(value: unknown): number {
  return value as number;
}

/**
 * Runs an invalid timeline call and asserts it throws a CutwrightError carrying
 * the expected CR-E41xx code with a severity, message and hint (C4).
 *
 * @param run - The invalid call expected to throw.
 * @param code - The expected finding code.
 */
function expectTimelineError(run: () => unknown, code: string): void {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  if (caughtError instanceof CutwrightError) {
    expect(caughtError.finding.code).toBe(code);
    expect(caughtError.finding.severity).toBe('error');
    expect(caughtError.finding.message.length).toBeGreaterThan(0);
    expect(caughtError.finding.hint.length).toBeGreaterThan(0);
  }
}

/** The canonical sample timeline parts, shared by the OTIO writer tests. */
interface SampleParts {
  timeline: Timeline;
  clipA: Clip;
  dissolve: Transition;
  clipB: Clip;
  tailGap: Gap;
  trackV1: Track;
  adjustmentClip: Clip;
  adjustmentTrack: Track;
  innerClip: Clip;
  innerTrack: Track;
  nestedStack: Stack;
  trackV2: Track;
  tracks: Stack;
}

/**
 * Builds the sample timeline also written to the committed `.otio` fixture
 * the Python contract test loads: at 30fps, track V1 holds clip A (90
 * frames), a 12+12 frame dissolve, clip B (60) and a 30 frame gap (180 in
 * total); an adjustment track holds one 180 frame adjustment clip; track V2
 * holds a nested stack whose inner track holds clip C (30). The timeline
 * duration is the longest track, 180 frames.
 *
 * @returns Every part of the sample, so tests can assert on identities.
 */
function sampleParts(): SampleParts {
  const clipA = mediaClip('A', 10, 100, 'footage/a.mov');
  const dissolve = createTransition('dissolve', 'SMPTE_Dissolve', 12, 12);
  const clipB = mediaClip('B', 0, 60, 'footage/b.mov');
  const tailGap = createGap(30);
  const trackV1 = createTrack('V1', [clipA, dissolve, clipB, tailGap]);
  const adjustmentClip = createClip('grade', sourceRange(0, 180), { kind: 'adjustment' });
  const adjustmentTrack = createTrack('adjustment', [adjustmentClip]);
  const innerClip = mediaClip('C', 0, 30, 'footage/c.mov');
  const innerTrack = createTrack('inner', [innerClip]);
  const nestedStack = createStack('nested', [innerTrack]);
  const trackV2 = createTrack('V2', [nestedStack]);
  const tracks = createStack('tracks', [trackV1, adjustmentTrack, trackV2]);
  const timeline = createTimeline('sample', RATE_30, tracks);
  return {
    timeline,
    clipA,
    dissolve,
    clipB,
    tailGap,
    trackV1,
    adjustmentClip,
    adjustmentTrack,
    innerClip,
    innerTrack,
    nestedStack,
    trackV2,
    tracks,
  };
}

/**
 * Asserts a JSON value is an object and returns it as a string-keyed record,
 * for walking OTIO writer output in tests.
 *
 * @param value - The JSON value to narrow.
 * @returns The value as a record.
 */
function asRecord(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf('object');
  expect(value).not.toBeNull();
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

/**
 * Asserts a JSON value is an array and returns it element-wise, for walking
 * OTIO writer output in tests.
 *
 * @param value - The JSON value to narrow.
 * @returns The value as an array of unknown elements.
 */
function asArray(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}

/**
 * Reads one field of an OTIO object test value.
 *
 * @param value - The object value.
 * @param key - The field name.
 * @returns The field value, or undefined when absent.
 */
function fieldOf(value: unknown, key: string): unknown {
  return asRecord(value)[key];
}

/**
 * Finds a track object by name in an OTIO timeline object's tracks stack.
 *
 * @param timelineJson - The parsed OTIO timeline object.
 * @param trackName - The track name to find.
 * @returns The matching track object.
 */
function otioTrackByName(timelineJson: unknown, trackName: string): Record<string, unknown> {
  const trackObjects = asArray(fieldOf(fieldOf(timelineJson, 'tracks'), 'children'));
  for (const trackObject of trackObjects) {
    if (fieldOf(trackObject, 'name') === trackName) {
      return asRecord(trackObject);
    }
  }
  throw new Error(`No OTIO track named ${trackName}.`);
}

/**
 * Finds a child object by name in an OTIO track object's children.
 *
 * @param trackJson - The parsed OTIO track object.
 * @param childName - The child name to find.
 * @returns The matching child object.
 */
function otioChildByName(trackJson: unknown, childName: string): Record<string, unknown> {
  for (const childObject of asArray(fieldOf(trackJson, 'children'))) {
    if (fieldOf(childObject, 'name') === childName) {
      return asRecord(childObject);
    }
  }
  throw new Error(`No OTIO child named ${childName}.`);
}

describe('timeline model factories', () => {
  it('mints a frozen media clip with defaults and no sourcePath key when unset', () => {
    const clip = createClip('A', sourceRange(10, 100));
    expect(clip).toEqual({
      type: 'Clip',
      name: 'A',
      kind: 'media',
      sourceRange: { start: 10, end: 100 },
      enabled: true,
    });
    expect(Object.isFrozen(clip)).toBe(true);
    expect('sourcePath' in clip).toBe(false);
  });

  it('mints an adjustment clip and preserves explicit options verbatim', () => {
    const clip = createClip('grade', sourceRange(0, 180), { kind: 'adjustment', enabled: false });
    expect(clip.kind).toBe('adjustment');
    expect(clip.enabled).toBe(false);
    const withPath = mediaClip('A', 0, 30, 'footage/a.mov');
    expect(withPath.sourcePath).toBe('footage/a.mov');
    expect(withPath.enabled).toBe(true);
  });

  it('copies the source range instead of aliasing the caller object', () => {
    const range = sourceRange(0, 30);
    const clip = createClip('A', range);
    expect(clip.sourceRange).toEqual(range);
    expect(clip.sourceRange).not.toBe(range);
  });

  it('mints gaps and transitions with frame counts, frozen', () => {
    const gap = createGap(30);
    expect(gap).toEqual({ type: 'Gap', name: '', durationFrames: 30, enabled: true });
    expect(Object.isFrozen(gap)).toBe(true);
    const namedGap = createGap(12, { name: 'pause', enabled: false });
    expect(namedGap).toEqual({ type: 'Gap', name: 'pause', durationFrames: 12, enabled: false });
    const transition = createTransition('dissolve', 'SMPTE_Dissolve', 12, 6);
    expect(transition).toEqual({
      type: 'Transition',
      name: 'dissolve',
      transitionType: 'SMPTE_Dissolve',
      inOffsetFrames: 12,
      outOffsetFrames: 6,
    });
    expect(Object.isFrozen(transition)).toBe(true);
  });

  it('mints tracks and stacks with copied frozen children and defaults', () => {
    const clip = mediaClip('A', 0, 30, 'footage/a.mov');
    const inputChildren: TrackChild[] = [clip];
    const track = createTrack('V1', inputChildren);
    inputChildren.push(createGap(5));
    expect(track.children).toHaveLength(1);
    expect(track.children[0]).toBe(clip);
    expect(Object.isFrozen(track.children)).toBe(true);
    expect(track.kind).toBe('Video');
    expect(track.enabled).toBe(true);
    const audio = createTrack('A1', [], { kind: 'Audio', enabled: false });
    expect(audio.kind).toBe('Audio');
    expect(audio.enabled).toBe(false);
    const emptyTrack = createTrack('empty');
    expect(emptyTrack.children).toEqual([]);
    const stack = createStack('tracks', [track]);
    expect(stack).toEqual({ type: 'Stack', name: 'tracks', enabled: true, children: [track] });
    expect(Object.isFrozen(stack)).toBe(true);
    expect(createStack('empty').children).toEqual([]);
  });

  it('mints a timeline from a stack or from a track list, copying the rate', () => {
    const parts = sampleParts();
    expect(parts.timeline.tracks).toBe(parts.tracks);
    expect(parts.timeline.rate).toEqual({ num: 30, den: 1 });
    expect(Object.isFrozen(parts.timeline.rate)).toBe(true);
    const fromList = createTimeline('listed', RATE_30, [parts.trackV1]);
    expect(fromList.tracks.type).toBe('Stack');
    expect(fromList.tracks.name).toBe('tracks');
    expect(fromList.tracks.children[0]).toBe(parts.trackV1);
  });

  it('types clips, tracks and timelines as OTIO-shaped discriminated values', () => {
    expectTypeOf<Clip['type']>().toEqualTypeOf<'Clip'>();
    expectTypeOf<ClipKind>().toEqualTypeOf<'media' | 'adjustment'>();
    expectTypeOf<Clip['kind']>().toEqualTypeOf<'media' | 'adjustment'>();
    expectTypeOf<Gap['type']>().toEqualTypeOf<'Gap'>();
    expectTypeOf<Transition['type']>().toEqualTypeOf<'Transition'>();
    expectTypeOf<Track['type']>().toEqualTypeOf<'Track'>();
    expectTypeOf<Stack['type']>().toEqualTypeOf<'Stack'>();
    expectTypeOf<Timeline['type']>().toEqualTypeOf<'Timeline'>();
    expectTypeOf<Timeline['rate']>().toEqualTypeOf<Rate>();
    expectTypeOf<Timeline['tracks']>().toEqualTypeOf<Stack>();
  });
});

describe('duration and rangeOf', () => {
  it('measures clip, gap and transition durations in frames', () => {
    const parts = sampleParts();
    expect(duration(parts.clipA)).toBe(90);
    expect(duration(parts.tailGap)).toBe(30);
    expect(duration(parts.dissolve)).toBe(24);
    expect(duration(parts.adjustmentClip)).toBe(180);
  });

  it('measures a track as the sum of its children minus transition overlap', () => {
    const parts = sampleParts();
    expect(duration(parts.trackV1)).toBe(180);
    const sumOfChildren =
      duration(parts.clipA) +
      duration(parts.dissolve) +
      duration(parts.clipB) +
      duration(parts.tailGap);
    expect(duration(parts.trackV1)).toBe(sumOfChildren - 24);
  });

  it('measures a stack and a timeline as their longest child', () => {
    const parts = sampleParts();
    expect(duration(parts.nestedStack)).toBe(30);
    expect(duration(parts.trackV2)).toBe(30);
    expect(duration(parts.tracks)).toBe(180);
    expect(duration(parts.timeline)).toBe(180);
    expect(duration(createStack('empty'))).toBe(0);
    expect(duration(createTrack('empty'))).toBe(0);
    expect(duration(createTimeline('empty', RATE_30, createStack('tracks')))).toBe(0);
  });

  it('places track children contiguously, with the transition overlapping both neighbours', () => {
    const parts = sampleParts();
    expect(rangeOf(parts.trackV1, parts.clipA)).toEqual(sourceRange(0, 90));
    expect(rangeOf(parts.trackV1, parts.dissolve)).toEqual(sourceRange(78, 102));
    expect(rangeOf(parts.trackV1, parts.clipB)).toEqual(sourceRange(90, 150));
    expect(rangeOf(parts.trackV1, parts.tailGap)).toEqual(sourceRange(150, 180));
  });

  it('places stack children in parallel from frame zero', () => {
    const parts = sampleParts();
    expect(rangeOf(parts.tracks, parts.trackV1)).toEqual(sourceRange(0, 180));
    expect(rangeOf(parts.tracks, parts.trackV2)).toEqual(sourceRange(0, 30));
    expect(rangeOf(parts.nestedStack, parts.innerTrack)).toEqual(sourceRange(0, 30));
  });

  it('rejects rangeOf for a child that is not in the parent with CR-E4103', () => {
    const parts = sampleParts();
    const stranger = mediaClip('stranger', 0, 10, 'footage/x.mov');
    expectTimelineError(() => rangeOf(parts.trackV1, stranger), 'CR-E4103');
    expectTimelineError(() => rangeOf(parts.tracks, parts.innerTrack), 'CR-E4103');
  });

  it('rejects rangeOf for a transition starting before frame zero with CR-E4101', () => {
    const transition = createTransition('dissolve', 'SMPTE_Dissolve', 12, 12);
    const clip = mediaClip('A', 0, 30, 'footage/a.mov');
    const track = createTrack('V1', [transition, clip]);
    expectTimelineError(() => rangeOf(track, transition), 'CR-E4101');
  });

  it('rejects duration of an unknown node kind with CR-E4102', () => {
    expectTimelineError(() => duration(childInput({ type: 'Bogus', name: 'x' })), 'CR-E4102');
  });
});

describe('append and insert', () => {
  it('appends a child into a new track and leaves the original unchanged', () => {
    const clipA = mediaClip('A', 0, 30, 'footage/a.mov');
    const gap = createGap(10);
    const track = createTrack('V1', [clipA]);
    const appended = append(track, gap);
    expect(appended).not.toBe(track);
    expect(appended.children).toEqual([clipA, gap]);
    expect(track.children).toEqual([clipA]);
    expect(duration(appended)).toBe(40);
    expect(rangeOf(appended, gap)).toEqual(sourceRange(30, 40));
  });

  it('inserts at the start, middle and end into a new track', () => {
    const clipA = mediaClip('A', 0, 30, 'footage/a.mov');
    const clipB = mediaClip('B', 0, 60, 'footage/b.mov');
    const clipC = mediaClip('C', 0, 10, 'footage/c.mov');
    const track = createTrack('V1', [clipB]);
    const atStart = insert(track, 0, clipA);
    expect(atStart.children).toEqual([clipA, clipB]);
    const atMiddle = insert(atStart, 1, clipC);
    expect(atMiddle.children).toEqual([clipA, clipC, clipB]);
    const atEnd = insert(atMiddle, 3, createGap(5));
    expect(atEnd.children.map((child) => child.type)).toEqual(['Clip', 'Clip', 'Clip', 'Gap']);
    expect(track.children).toEqual([clipB]);
    expect(duration(atEnd)).toBe(105);
  });

  it('rejects insert indexes outside the child list with CR-E4103', () => {
    const track = createTrack('V1', [mediaClip('A', 0, 30, 'footage/a.mov')]);
    const gap = createGap(5);
    for (const badIndex of [-1, 2, 1.5, Number.NaN]) {
      expectTimelineError(() => insert(track, numberInput(badIndex), gap), 'CR-E4103');
    }
  });
});

describe('trim', () => {
  it('trims a clip by resizing its source range from its source start', () => {
    const clip = mediaClip('A', 10, 100, 'footage/a.mov');
    const track = createTrack('V1', [clip]);
    const trimmed = trim(track, clip, 45);
    const trimmedClip = trimmed.children[0];
    expect(trimmedClip?.type).toBe('Clip');
    if (trimmedClip?.type === 'Clip') {
      expect(trimmedClip.sourceRange).toEqual(sourceRange(10, 55));
      expect(trimmedClip.sourcePath).toBe('footage/a.mov');
      expect(trimmedClip.kind).toBe('media');
    }
    expect(duration(trimmed)).toBe(45);
    expect(clip.sourceRange).toEqual(sourceRange(10, 100));
    expect(track.children[0]).toBe(clip);
  });

  it('trims a gap to the new duration', () => {
    const gap = createGap(30, { name: 'pause' });
    const track = createTrack('V1', [gap]);
    const trimmed = trim(track, gap, 12);
    expect(trimmed.children[0]).toEqual({
      type: 'Gap',
      name: 'pause',
      durationFrames: 12,
      enabled: true,
    });
    expect(duration(trimmed)).toBe(12);
    expect(gap.durationFrames).toBe(30);
  });

  it('rejects zero, negative and fractional trim durations with CR-E4103', () => {
    const clip = mediaClip('A', 0, 90, 'footage/a.mov');
    const track = createTrack('V1', [clip]);
    for (const badDuration of [0, -5, 1.5, Number.NaN]) {
      expectTimelineError(() => trim(track, clip, numberInput(badDuration)), 'CR-E4103');
    }
  });

  it('rejects trimming a child that is not in the track with CR-E4103', () => {
    const track = createTrack('V1', [mediaClip('A', 0, 90, 'footage/a.mov')]);
    const stranger = mediaClip('B', 0, 10, 'footage/b.mov');
    expectTimelineError(() => trim(track, stranger, 10), 'CR-E4103');
  });

  it('rejects trimming a transition or a stack directly with CR-E4103', () => {
    const transition = createTransition('dissolve', 'SMPTE_Dissolve', 12, 12);
    const stack = createStack('nested', [createTrack('inner', [])]);
    const track = createTrack('V1', [
      mediaClip('A', 0, 90, 'footage/a.mov'),
      transition,
      mediaClip('B', 0, 60, 'footage/b.mov'),
      stack,
    ]);
    expectTimelineError(() => trim(track, transition, 10), 'CR-E4103');
    expectTimelineError(() => trim(track, stack, 10), 'CR-E4103');
  });

  it('rejects trimming an unknown child kind with CR-E4102', () => {
    const bogus = childInput({ type: 'Bogus', name: 'x' });
    const track = createTrack('V1', [bogus]);
    expectTimelineError(() => trim(track, bogus, 10), 'CR-E4102');
  });
});

describe('split', () => {
  it('splits a clip into two clips partitioning the original source range', () => {
    const clip = mediaClip('A', 10, 100, 'footage/a.mov');
    const track = createTrack('V1', [clip]);
    const splitTrack = split(track, clip, 30);
    expect(splitTrack.children).toHaveLength(2);
    const first = splitTrack.children[0];
    const second = splitTrack.children[1];
    if (first?.type === 'Clip' && second?.type === 'Clip') {
      expect(first.sourceRange).toEqual(sourceRange(10, 40));
      expect(second.sourceRange).toEqual(sourceRange(40, 100));
      expect(first.name).toBe('A');
      expect(second.name).toBe('A');
      expect(second.sourcePath).toBe('footage/a.mov');
    } else {
      throw new Error('split did not produce two clips');
    }
    expect(duration(splitTrack)).toBe(90);
    expect(rangeOf(splitTrack, second)).toEqual(sourceRange(30, 90));
    expect(track.children).toEqual([clip]);
    expect(clip.sourceRange).toEqual(sourceRange(10, 100));
  });

  it('splits a gap into two gaps sharing the original name and enabled flag', () => {
    const gap = createGap(30, { name: 'pause', enabled: false });
    const track = createTrack('V1', [gap]);
    const splitTrack = split(track, gap, 12);
    expect(splitTrack.children).toEqual([
      { type: 'Gap', name: 'pause', durationFrames: 12, enabled: false },
      { type: 'Gap', name: 'pause', durationFrames: 18, enabled: false },
    ]);
    expect(duration(splitTrack)).toBe(30);
  });

  it('rejects split offsets at or outside the child bounds with CR-E4103', () => {
    const clip = mediaClip('A', 0, 90, 'footage/a.mov');
    const track = createTrack('V1', [clip]);
    for (const badOffset of [0, 90, 120, -1, 1.5, Number.NaN]) {
      expectTimelineError(() => split(track, clip, numberInput(badOffset)), 'CR-E4103');
    }
    const gap = createGap(30);
    const gapTrack = createTrack('V1', [gap]);
    for (const badOffset of [0, 30, 45, -1, 1.5, Number.NaN]) {
      expectTimelineError(() => split(gapTrack, gap, numberInput(badOffset)), 'CR-E4103');
    }
  });

  it('rejects splitting a child that is not in the track with CR-E4103', () => {
    const track = createTrack('V1', [mediaClip('A', 0, 90, 'footage/a.mov')]);
    const stranger = createGap(20);
    expectTimelineError(() => split(track, stranger, 10), 'CR-E4103');
  });

  it('rejects splitting a transition or a stack with CR-E4103', () => {
    const transition = createTransition('dissolve', 'SMPTE_Dissolve', 12, 12);
    const stack = createStack('nested', [createTrack('inner', [])]);
    const track = createTrack('V1', [
      mediaClip('A', 0, 90, 'footage/a.mov'),
      transition,
      mediaClip('B', 0, 60, 'footage/b.mov'),
      stack,
    ]);
    expectTimelineError(() => split(track, transition, 5), 'CR-E4103');
    expectTimelineError(() => split(track, stack, 5), 'CR-E4103');
  });

  it('rejects splitting an unknown child kind with CR-E4102', () => {
    const bogus = childInput({ type: 'Bogus', name: 'x' });
    const track = createTrack('V1', [bogus]);
    expectTimelineError(() => split(track, bogus, 5), 'CR-E4102');
  });
});

describe('flatten', () => {
  it('expands a nested stack inside a track, preserving a single inner track', () => {
    const parts = sampleParts();
    const flattened = flatten(parts.trackV2);
    expect(flattened.name).toBe('V2');
    expect(flattened.children).toEqual([parts.innerClip]);
    expect(duration(flattened)).toBe(30);
    expect(parts.trackV2.children).toEqual([parts.nestedStack]);
  });

  it('keeps a plain track children untouched while returning a new track', () => {
    const parts = sampleParts();
    const flattened = flatten(parts.trackV1);
    expect(flattened).not.toBe(parts.trackV1);
    expect(flattened.children).toEqual(parts.trackV1.children);
    expect(flattened.children[0]).toBe(parts.clipA);
    expect(duration(flattened)).toBe(180);
  });

  it('serialises a stack into one sequential track whose duration is the sum', () => {
    const parts = sampleParts();
    const flattened = flatten(parts.tracks);
    expect(flattened.name).toBe('tracks');
    expect(flattened.children.map((child) => child.type)).toEqual([
      'Clip',
      'Transition',
      'Clip',
      'Gap',
      'Clip',
      'Clip',
    ]);
    expect(duration(flattened)).toBe(390);
  });

  it('flattens a timeline to one track named after the timeline', () => {
    const parts = sampleParts();
    const flattened = flatten(parts.timeline);
    expect(flattened.name).toBe('sample');
    expect(duration(flattened)).toBe(390);
    expect(flattened.kind).toBe('Video');
  });

  it('flattens an empty stack to an empty video track', () => {
    const flattened = flatten(createStack('empty'));
    expect(flattened.name).toBe('empty');
    expect(flattened.children).toEqual([]);
    expect(flattened.kind).toBe('Video');
    expect(duration(flattened)).toBe(0);
  });
});

describe('validation', () => {
  it('accepts the sample timeline, its tracks and its stacks', () => {
    const parts = sampleParts();
    expect(validateTimeline(parts.timeline)).toEqual([]);
    expect(validateTrack(parts.trackV1)).toEqual([]);
    expect(validateStack(parts.tracks)).toEqual([]);
    expect(validateStack(parts.nestedStack)).toEqual([]);
    expect(() => {
      assertValidTimeline(parts.timeline);
    }).not.toThrow();
  });

  it('reports a transition at the start or end of a track as CR-E4101', () => {
    const transition = createTransition('dissolve', 'SMPTE_Dissolve', 12, 12);
    const clip = mediaClip('A', 0, 90, 'footage/a.mov');
    const atStart = createTrack('V1', [transition, clip]);
    const atEnd = createTrack('V1', [clip, transition]);
    for (const track of [atStart, atEnd]) {
      const findings = validateTrack(track);
      expect(findings.map((finding) => finding.code)).toContain('CR-E4101');
      const fitFinding = findings.find((finding) => finding.code === 'CR-E4101');
      expect(fitFinding?.severity).toBe('error');
      expect(fitFinding?.message).toContain('dissolve');
      expect(fitFinding?.hint.length).toBeGreaterThan(0);
    }
  });

  it('reports consecutive transitions as CR-E4101', () => {
    const first = createTransition('d1', 'SMPTE_Dissolve', 12, 12);
    const second = createTransition('d2', 'SMPTE_Dissolve', 12, 12);
    const track = createTrack('V1', [
      mediaClip('A', 0, 90, 'footage/a.mov'),
      first,
      second,
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    expect(validateTrack(track).map((finding) => finding.code)).toContain('CR-E4101');
  });

  it('reports a transition that overlaps past its neighbours as CR-E4101', () => {
    const clipA = mediaClip('A', 0, 30, 'footage/a.mov');
    const clipB = mediaClip('B', 0, 90, 'footage/b.mov');
    const tooLongIn = createTrack('V1', [
      clipA,
      createTransition('dissolve', 'SMPTE_Dissolve', 40, 12),
      clipB,
    ]);
    const inFinding = validateTrack(tooLongIn)[0];
    expect(inFinding?.code).toBe('CR-E4101');
    expect(inFinding?.message).toContain('overlap');
    const tooLongOut = createTrack('V1', [
      clipA,
      createTransition('dissolve', 'SMPTE_Dissolve', 12, 100),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    const outFinding = validateTrack(tooLongOut)[0];
    expect(outFinding?.code).toBe('CR-E4101');
    expect(outFinding?.message).toContain('overlap');
  });

  it('reports zero transition offsets and an empty transition type as CR-E4102', () => {
    const zeroOffset = createTrack('V1', [
      mediaClip('A', 0, 90, 'footage/a.mov'),
      createTransition('dissolve', 'SMPTE_Dissolve', 0, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    expect(validateTrack(zeroOffset).map((finding) => finding.code)).toEqual(['CR-E4102']);
    const emptyType = createTrack('V1', [
      mediaClip('A', 0, 90, 'footage/a.mov'),
      createTransition('dissolve', '', 12, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    expect(validateTrack(emptyType).map((finding) => finding.code)).toEqual(['CR-E4102']);
  });

  it('reports empty, reversed and fractional clip ranges as CR-E4102', () => {
    const emptyClip = createClip('empty', sourceRange(10, 10));
    expect(validateTrack(createTrack('V1', [emptyClip])).map((finding) => finding.code)).toEqual([
      'CR-E4102',
    ]);
    const reversed = clipInput({
      type: 'Clip',
      name: 'bad',
      kind: 'media',
      enabled: true,
      sourceRange: { start: 50, end: 10 },
    });
    expect(validateTrack(createTrack('V1', [reversed])).map((finding) => finding.code)).toEqual([
      'CR-E4102',
    ]);
    const fractional = clipInput({
      type: 'Clip',
      name: 'bad',
      kind: 'media',
      enabled: true,
      sourceRange: { start: 0, end: 1.5 },
    });
    expect(validateTrack(createTrack('V1', [fractional])).map((finding) => finding.code)).toEqual([
      'CR-E4102',
    ]);
    const badKind = clipInput({
      type: 'Clip',
      name: 'bad',
      kind: 'poster',
      enabled: true,
      sourceRange: { start: 0, end: 30 },
    });
    expect(validateTrack(createTrack('V1', [badKind])).map((finding) => finding.code)).toEqual([
      'CR-E4102',
    ]);
  });

  it('reports zero and fractional gap durations as CR-E4102', () => {
    expect(validateTrack(createTrack('V1', [createGap(0)])).map((finding) => finding.code)).toEqual(
      ['CR-E4102'],
    );
    const fractional = gapInput({ type: 'Gap', name: '', durationFrames: 2.5, enabled: true });
    expect(validateTrack(createTrack('V1', [fractional])).map((finding) => finding.code)).toEqual([
      'CR-E4102',
    ]);
  });

  it('reports a null child, a null clip range, and fit checks beside invalid neighbours', () => {
    const nullChildTrack = trackInput({
      type: 'Track',
      name: 'V1',
      kind: 'Video',
      enabled: true,
      children: [null],
    });
    expect(validateTrack(nullChildTrack).map((finding) => finding.code)).toEqual(['CR-E4102']);
    const nullRangeClip = clipInput({
      type: 'Clip',
      name: 'bad',
      kind: 'media',
      enabled: true,
      sourceRange: null,
    });
    expect(
      validateTrack(createTrack('V1', [nullRangeClip])).map((finding) => finding.code),
    ).toEqual(['CR-E4102']);
    const bogusNeighbour = createTrack('V1', [
      mediaClip('A', 0, 90, 'footage/a.mov'),
      createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
      childInput({ type: 'Bogus', name: 'x' }),
    ]);
    const bogusFindings = validateTrack(bogusNeighbour);
    expect(bogusFindings.map((finding) => finding.code)).toEqual(['CR-E4102']);
    const emptyNeighbourStack = createStack('nested', [
      createTrack('inner', [createClip('empty', sourceRange(5, 5))]),
    ]);
    const besideInvalidStack = createTrack('V1', [
      emptyNeighbourStack,
      createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    expect(validateTrack(besideInvalidStack).map((finding) => finding.code)).toEqual(['CR-E4102']);
  });

  it('measures a transition fit against a nested stack neighbour and accepts stack-in-stack', () => {
    const nested = createStack('nested', [
      createTrack('inner', [mediaClip('A', 0, 30, 'footage/a.mov')]),
    ]);
    const track = createTrack('V1', [
      nested,
      createTransition('dissolve', 'SMPTE_Dissolve', 40, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    const findings = validateTrack(track);
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E4101']);
    expect(findings[0]?.message).toContain('overlap');
    const stackInStack = createTimeline(
      'sample',
      RATE_30,
      createStack('tracks', [
        createStack('group', [createTrack('V1', [mediaClip('A', 0, 30, 'footage/a.mov')])]),
      ]),
    );
    expect(validateTimeline(stackInStack)).toEqual([]);
  });

  it('does not crash on a null or non-object child inside a transition neighbour stack', () => {
    const nullChildTrack = trackInput({
      type: 'Track',
      name: 'inner',
      kind: 'Video',
      enabled: true,
      children: [null],
    });
    const besideNullStack = createTrack('V1', [
      createStack('nested', [nullChildTrack]),
      createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    const nullFindings = validateTrack(besideNullStack);
    expect(nullFindings.map((finding) => finding.code)).toEqual(['CR-E4102']);
    const stringChildTrack = trackInput({
      type: 'Track',
      name: 'inner',
      kind: 'Video',
      enabled: true,
      children: ['oops'],
    });
    const besideStringStack = createTrack('V1', [
      createStack('nested', [stringChildTrack]),
      createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    const stringFindings = validateTrack(besideStringStack);
    expect(stringFindings.map((finding) => finding.code)).toEqual(['CR-E4102']);
  });

  it('does not crash on non-iterable children inside a transition neighbour', () => {
    const nonIterableTrack = trackInput({
      type: 'Track',
      name: 'inner',
      kind: 'Video',
      enabled: true,
      children: 42,
    });
    const besideNonIterableTrackStack = createTrack('V1', [
      createStack('nested', [nonIterableTrack]),
      createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    const trackFindings = validateTrack(besideNonIterableTrackStack);
    expect(trackFindings.map((finding) => finding.code)).toEqual(['CR-E4102']);
    const nonIterableStack = stackInput({
      type: 'Stack',
      name: 'nested',
      enabled: true,
      children: 42,
    });
    const besideNonIterableStack = createTrack('V1', [
      nonIterableStack,
      createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
      mediaClip('B', 0, 90, 'footage/b.mov'),
    ]);
    const stackFindings = validateTrack(besideNonIterableStack);
    expect(stackFindings.map((finding) => finding.code)).toEqual(['CR-E4102']);
  });

  it('reports unknown children and non-array children as CR-E4102', () => {
    const bogusChild = childInput({ type: 'Bogus', name: 'x' });
    expect(validateTrack(createTrack('V1', [bogusChild])).map((finding) => finding.code)).toEqual([
      'CR-E4102',
    ]);
    const bogusTrack = trackInput({
      type: 'Track',
      name: 'V1',
      kind: 'Video',
      enabled: true,
      children: 'not-an-array',
    });
    expect(validateTrack(bogusTrack).map((finding) => finding.code)).toEqual(['CR-E4102']);
    const bogusStackChild = stackInput({ type: 'Clip', name: 'x' });
    const badStack = stackInput({
      type: 'Stack',
      name: 'tracks',
      enabled: true,
      children: [bogusStackChild],
    });
    expect(validateStack(badStack).map((finding) => finding.code)).toEqual(['CR-E4102']);
    const nonArrayStack = stackInput({
      type: 'Stack',
      name: 'tracks',
      enabled: true,
      children: 'not-an-array',
    });
    expect(validateStack(nonArrayStack).map((finding) => finding.code)).toEqual(['CR-E4102']);
  });

  it('reports invalid clips nested inside a stack in a track by recursion', () => {
    const badClip = clipInput({
      type: 'Clip',
      name: 'bad',
      kind: 'media',
      enabled: true,
      sourceRange: { start: 0, end: 0 },
    });
    const nested = createStack('nested', [createTrack('inner', [badClip])]);
    const timeline = createTimeline('sample', RATE_30, [createTrack('V1', [nested])]);
    const findings = validateTimeline(timeline);
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E4102']);
    expect(findings[0]?.message).toContain('bad');
  });

  it('reports a missing timeline shape, invalid rate and non-stack tracks as CR-E4102', () => {
    expect(validateTimeline(timelineInput(null)).map((finding) => finding.code)).toEqual([
      'CR-E4102',
    ]);
    expect(
      validateTimeline(timelineInput({ type: 'Track', name: 'x' })).map((finding) => finding.code),
    ).toEqual(['CR-E4102']);
    const parts = sampleParts();
    const badRate = timelineInput({
      type: 'Timeline',
      name: 'sample',
      rate: { num: 0, den: 1 },
      tracks: parts.tracks,
    });
    expect(validateTimeline(badRate).map((finding) => finding.code)).toContain('CR-E4102');
    const fractionalRate = timelineInput({
      type: 'Timeline',
      name: 'sample',
      rate: { num: 29.97, den: 1 },
      tracks: parts.tracks,
    });
    expect(validateTimeline(fractionalRate).map((finding) => finding.code)).toContain('CR-E4102');
    const nonStackTracks = timelineInput({
      type: 'Timeline',
      name: 'sample',
      rate: RATE_30,
      tracks: parts.trackV1,
    });
    expect(validateTimeline(nonStackTracks).map((finding) => finding.code)).toEqual(['CR-E4102']);
    expect(validateTrack(trackInput(null)).map((finding) => finding.code)).toEqual(['CR-E4102']);
    expect(validateStack(stackInput(null)).map((finding) => finding.code)).toEqual(['CR-E4102']);
  });

  it('throws the first finding from assertValidTimeline as a CutwrightError', () => {
    const transition = createTransition('dissolve', 'SMPTE_Dissolve', 12, 12);
    const bad = createTimeline('sample', RATE_30, [
      createTrack('V1', [transition, mediaClip('A', 0, 90, 'footage/a.mov')]),
    ]);
    expectTimelineError(() => {
      assertValidTimeline(bad);
    }, 'CR-E4101');
  });
});

describe('OTIO writer', () => {
  it('writes OTIO schema names for the timeline, stack, track and every child kind', () => {
    const parts = sampleParts();
    const json: OtioObject = toOtioJson(parts.timeline);
    expect(json.OTIO_SCHEMA).toBe('Timeline.1');
    expect(json.name).toBe('sample');
    expect(fieldOf(json.tracks, 'OTIO_SCHEMA')).toBe('Stack.1');
    const trackV1 = otioTrackByName(json, 'V1');
    expect(trackV1.OTIO_SCHEMA).toBe('Track.1');
    expect(trackV1.kind).toBe('Video');
    const clipAJson = otioChildByName(trackV1, 'A');
    expect(clipAJson.OTIO_SCHEMA).toBe('Clip.2');
    expect(fieldOf(clipAJson.source_range, 'OTIO_SCHEMA')).toBe('TimeRange.1');
    expect(fieldOf(fieldOf(clipAJson.source_range, 'start_time'), 'OTIO_SCHEMA')).toBe(
      'RationalTime.1',
    );
    const transitionJson = otioChildByName(trackV1, 'dissolve');
    expect(transitionJson.OTIO_SCHEMA).toBe('Transition.1');
    expect(transitionJson.transition_type).toBe('SMPTE_Dissolve');
    expect(fieldOf(transitionJson.in_offset, 'value')).toBe(12);
    expect(fieldOf(transitionJson.out_offset, 'value')).toBe(12);
    const gapJson = asArray(trackV1.children)[3];
    expect(fieldOf(gapJson, 'OTIO_SCHEMA')).toBe('Gap.1');
    expect(fieldOf(fieldOf(gapJson, 'source_range'), 'duration')).toMatchObject({ value: 30 });
  });

  it('writes source ranges as rational times at the timeline rate', () => {
    const parts = sampleParts();
    const trackV1 = otioTrackByName(toOtioJson(parts.timeline), 'V1');
    const clipAJson = otioChildByName(trackV1, 'A');
    expect(fieldOf(clipAJson.source_range, 'start_time')).toEqual({
      OTIO_SCHEMA: 'RationalTime.1',
      rate: 30,
      value: 10,
    });
    expect(fieldOf(clipAJson.source_range, 'duration')).toEqual({
      OTIO_SCHEMA: 'RationalTime.1',
      rate: 30,
      value: 90,
    });
  });

  it('puts Cutwright extras in metadata.cutwright: the rate and each clip kind', () => {
    const parts = sampleParts();
    const json = toOtioJson(parts.timeline);
    expect(fieldOf(json.metadata, 'cutwright')).toEqual({ rate: { num: 30, den: 1 } });
    const trackV1 = otioTrackByName(json, 'V1');
    expect(fieldOf(otioChildByName(trackV1, 'A').metadata, 'cutwright')).toEqual({
      kind: 'media',
    });
    const adjustmentTrack = otioTrackByName(json, 'adjustment');
    expect(fieldOf(otioChildByName(adjustmentTrack, 'grade').metadata, 'cutwright')).toEqual({
      kind: 'adjustment',
    });
  });

  it('writes external media references for clips with a path and missing ones otherwise', () => {
    const parts = sampleParts();
    const json = toOtioJson(parts.timeline);
    const clipAJson = otioChildByName(otioTrackByName(json, 'V1'), 'A');
    const mediaA = fieldOf(fieldOf(clipAJson, 'media_references'), 'DEFAULT_MEDIA');
    expect(fieldOf(mediaA, 'OTIO_SCHEMA')).toBe('ExternalReference.1');
    expect(fieldOf(mediaA, 'target_url')).toBe('footage/a.mov');
    expect(clipAJson.active_media_reference_key).toBe('DEFAULT_MEDIA');
    const gradeJson = otioChildByName(otioTrackByName(json, 'adjustment'), 'grade');
    const mediaGrade = fieldOf(fieldOf(gradeJson, 'media_references'), 'DEFAULT_MEDIA');
    expect(fieldOf(mediaGrade, 'OTIO_SCHEMA')).toBe('MissingReference.1');
    expect('target_url' in asRecord(mediaGrade)).toBe(false);
  });

  it('writes nested stacks inside tracks with their inner tracks', () => {
    const parts = sampleParts();
    const trackV2 = otioTrackByName(toOtioJson(parts.timeline), 'V2');
    const nestedJson = asArray(trackV2.children)[0];
    expect(fieldOf(nestedJson, 'OTIO_SCHEMA')).toBe('Stack.1');
    expect(fieldOf(nestedJson, 'name')).toBe('nested');
    const innerJson = asArray(fieldOf(nestedJson, 'children'))[0];
    expect(fieldOf(innerJson, 'OTIO_SCHEMA')).toBe('Track.1');
    expect(fieldOf(innerJson, 'name')).toBe('inner');
  });

  it('serialises a stack nested directly inside the tracks stack', () => {
    const clip = mediaClip('A', 0, 30, 'footage/a.mov');
    const timeline = createTimeline(
      'grouped',
      RATE_30,
      createStack('tracks', [createStack('group', [createTrack('V1', [clip])])]),
    );
    const writtenJson = asRecord(JSON.parse(writeOtio(timeline)) as unknown);
    const tracksJson = asRecord(writtenJson.tracks);
    expect(tracksJson.OTIO_SCHEMA).toBe('Stack.1');
    expect(tracksJson.name).toBe('tracks');
    const groupJson = asArray(tracksJson.children)[0];
    expect(fieldOf(groupJson, 'OTIO_SCHEMA')).toBe('Stack.1');
    expect(fieldOf(groupJson, 'name')).toBe('group');
    const trackJson = asArray(fieldOf(groupJson, 'children'))[0];
    expect(fieldOf(trackJson, 'OTIO_SCHEMA')).toBe('Track.1');
    expect(fieldOf(trackJson, 'name')).toBe('V1');
    const clipJson = asArray(fieldOf(trackJson, 'children'))[0];
    expect(fieldOf(clipJson, 'OTIO_SCHEMA')).toBe('Clip.2');
    expect(fieldOf(clipJson, 'name')).toBe('A');
    expect(() => {
      assertValidTimeline(timeline);
    }).not.toThrow();
  });

  it('serialises enabled flags and audio track kinds', () => {
    const clip = createClip('muted', sourceRange(0, 30), { enabled: false });
    const track = createTrack('A1', [clip, createGap(5, { enabled: false })], { kind: 'Audio' });
    const timeline = createTimeline('audio', RATE_30, [track]);
    const json = toOtioJson(timeline);
    const audioJson = otioTrackByName(json, 'A1');
    expect(audioJson.kind).toBe('Audio');
    const clipJson = otioChildByName(audioJson, 'muted');
    expect(clipJson.enabled).toBe(false);
    expect(asArray(audioJson.children)[1]).toMatchObject({ enabled: false });
  });

  it('writes the exact rational rate for NTSC timelines in metadata and float rates in times', () => {
    const clip = mediaClip('A', 0, 30000, 'footage/a.mov');
    const timeline = createTimeline('ntsc', { num: 30000, den: 1001 }, [createTrack('V1', [clip])]);
    const json = toOtioJson(timeline);
    expect(fieldOf(json.metadata, 'cutwright')).toEqual({ rate: { num: 30000, den: 1001 } });
    const clipJson = otioChildByName(otioTrackByName(json, 'V1'), 'A');
    const durationJson = fieldOf(fieldOf(clipJson, 'source_range'), 'duration');
    expect(fieldOf(durationJson, 'rate')).toBeCloseTo(30000 / 1001, 12);
    expect(fieldOf(durationJson, 'value')).toBe(30000);
  });

  it('produces deterministic bytes identical across calls', () => {
    const parts = sampleParts();
    const firstWrite = writeOtio(parts.timeline);
    const secondWrite = writeOtio(parts.timeline);
    expect(secondWrite).toBe(firstWrite);
    expect(firstWrite).toBe(`${JSON.stringify(toOtioJson(parts.timeline), null, 4)}\n`);
    expect(JSON.parse(firstWrite) as unknown).toEqual(toOtioJson(parts.timeline));
  });

  it('matches the committed OTIO fixture the Python contract test loads', () => {
    const parts = sampleParts();
    const fixturePath = new URL(
      '../../../py/cutwright_py/tests/fixtures/sample_timeline.otio',
      import.meta.url,
    );
    const fixtureText = readFileSync(fixturePath, 'utf8');
    expect(toOtioJson(parts.timeline)).toEqual(JSON.parse(fixtureText) as unknown);
  });

  it('refuses to write an invalid timeline with the validation code', () => {
    const transition = createTransition('dissolve', 'SMPTE_Dissolve', 12, 12);
    const bad = createTimeline('sample', RATE_30, [
      createTrack('V1', [transition, mediaClip('A', 0, 90, 'footage/a.mov')]),
    ]);
    expectTimelineError(() => writeOtio(bad), 'CR-E4101');
    expectTimelineError(() => toOtioJson(bad), 'CR-E4101');
  });
});
