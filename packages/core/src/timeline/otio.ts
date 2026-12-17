import type { Clip, Gap, Stack, Timeline, Track, TrackChild, Transition } from './model.js';
import { assertValidTimeline } from './validate.js';

/**
 * One `.otio` JSON object, keyed by OTIO schema field names. Values are
 * `unknown` because every value is built here as JSON data (objects,
 * arrays, strings, numbers, booleans and nulls) at this file boundary.
 */
export type OtioObject = Record<string, unknown>;

/**
 * Builds an OTIO `RationalTime.1` for a frame count at the timeline rate.
 * OTIO rates are floats, so an NTSC rate such as 30000/1001 is written as
 * its float value; the exact rational rate travels in the timeline
 * `metadata.cutwright.rate` written by {@link toOtioJson}.
 *
 * @param frames - Frame count (a value, not a position in seconds).
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The rational time object.
 */
function rationalTime(frames: number, rateValue: number): OtioObject {
  return { OTIO_SCHEMA: 'RationalTime.1', rate: rateValue, value: frames };
}

/**
 * Builds an OTIO `TimeRange.1` from a start frame and a duration in frames.
 *
 * @param startFrames - First frame of the range.
 * @param durationFrames - Length of the range in frames.
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The time range object.
 */
function timeRange(startFrames: number, durationFrames: number, rateValue: number): OtioObject {
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    duration: rationalTime(durationFrames, rateValue),
    start_time: rationalTime(startFrames, rateValue),
  };
}

/**
 * Builds the media reference object of a clip: an `ExternalReference.1`
 * pointing at the clip source path when it has one, otherwise the
 * `MissingReference.1` OpenTimelineIO writes for clips without media
 * (adjustment clips among them).
 *
 * @param clip - Clip to reference.
 * @returns The media reference object.
 */
function mediaReference(clip: Clip): OtioObject {
  return {
    OTIO_SCHEMA: clip.sourcePath === undefined ? 'MissingReference.1' : 'ExternalReference.1',
    metadata: {},
    name: '',
    available_range: null,
    available_image_bounds: null,
    ...(clip.sourcePath === undefined ? {} : { target_url: clip.sourcePath }),
  };
}

/**
 * Serialises one clip as OTIO `Clip.2`, with the Cutwright clip kind in
 * `metadata.cutwright.kind` (the adjustment-clip marker) and its source
 * span as a frame-exact time range.
 *
 * @param clip - Clip to serialise.
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The clip object.
 */
function clipToOtio(clip: Clip, rateValue: number): OtioObject {
  return {
    OTIO_SCHEMA: 'Clip.2',
    metadata: { cutwright: { kind: clip.kind } },
    name: clip.name,
    source_range: timeRange(
      clip.sourceRange.start,
      clip.sourceRange.end - clip.sourceRange.start,
      rateValue,
    ),
    effects: [],
    markers: [],
    enabled: clip.enabled,
    color: null,
    media_references: { DEFAULT_MEDIA: mediaReference(clip) },
    active_media_reference_key: 'DEFAULT_MEDIA',
  };
}

/**
 * Serialises one gap as OTIO `Gap.1` with a zero start time, the shape
 * OpenTimelineIO writes for gaps (only the duration carries meaning).
 *
 * @param gap - Gap to serialise.
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The gap object.
 */
function gapToOtio(gap: Gap, rateValue: number): OtioObject {
  return {
    OTIO_SCHEMA: 'Gap.1',
    metadata: {},
    name: gap.name,
    source_range: timeRange(0, gap.durationFrames, rateValue),
    effects: [],
    markers: [],
    enabled: gap.enabled,
    color: null,
  };
}

/**
 * Serialises one transition as OTIO `Transition.1` with its two overlap
 * offsets as rational times.
 *
 * @param transition - Transition to serialise.
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The transition object.
 */
function transitionToOtio(transition: Transition, rateValue: number): OtioObject {
  return {
    OTIO_SCHEMA: 'Transition.1',
    metadata: {},
    name: transition.name,
    in_offset: rationalTime(transition.inOffsetFrames, rateValue),
    out_offset: rationalTime(transition.outOffsetFrames, rateValue),
    transition_type: transition.transitionType,
  };
}

/**
 * Serialises one track child, dispatching on its kind. Nested stacks
 * serialise recursively, so a nested sequence stays nested in the file.
 * Unknown child kinds cannot reach here: the writer validates the whole
 * timeline first, and validation reports them as CR-E4102.
 *
 * @param child - Child to serialise.
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The child object.
 */
function trackChildToOtio(child: TrackChild, rateValue: number): OtioObject {
  if (child.type === 'Clip') {
    return clipToOtio(child, rateValue);
  }
  if (child.type === 'Gap') {
    return gapToOtio(child, rateValue);
  }
  if (child.type === 'Transition') {
    return transitionToOtio(child, rateValue);
  }
  return stackToOtio(child, rateValue);
}

/**
 * Serialises one track as OTIO `Track.1`, keeping the Cutwright track kind
 * (`Video` or `Audio`) as the OTIO track kind.
 *
 * @param track - Track to serialise.
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The track object.
 */
function trackToOtio(track: Track, rateValue: number): OtioObject {
  return {
    OTIO_SCHEMA: 'Track.1',
    metadata: {},
    name: track.name,
    source_range: null,
    effects: [],
    markers: [],
    enabled: track.enabled,
    color: null,
    children: track.children.map((child) => trackChildToOtio(child, rateValue)),
    kind: track.kind,
  };
}

/**
 * Serialises one stack as OTIO `Stack.1`, recursing into tracks and
 * nested stacks. Unknown stack children cannot reach here: the writer
 * validates the whole timeline first.
 *
 * @param stack - Stack to serialise.
 * @param rateValue - Timeline rate as a float, `num / den`.
 * @returns The stack object.
 */
function stackToOtio(stack: Stack, rateValue: number): OtioObject {
  const children: OtioObject[] = [];
  for (const child of stack.children) {
    if (child.type === 'Track') {
      children.push(trackToOtio(child, rateValue));
    } else {
      children.push(stackToOtio(child, rateValue));
    }
  }
  return {
    OTIO_SCHEMA: 'Stack.1',
    metadata: {},
    name: stack.name,
    source_range: null,
    effects: [],
    markers: [],
    enabled: stack.enabled,
    color: null,
    children,
  };
}

/**
 * Serialises a timeline as an OTIO `Timeline.1` JSON object, using the
 * OTIO schema names and versions OpenTimelineIO writes (`Stack.1`,
 * `Track.1`, `Clip.2`, `Gap.1`, `Transition.1`, `RationalTime.1`,
 * `TimeRange.1`) and carrying Cutwright extras only inside
 * `metadata.cutwright`: the exact rational rate on the timeline and the
 * clip kind on every clip. The result is deterministic for a given
 * timeline (fixed key order, no timestamps), so the same timeline always
 * writes the same bytes. An invalid timeline is refused with its first
 * validation finding instead of being written half-valid.
 *
 * @param timeline - Timeline to serialise.
 * @returns The OTIO document as a JSON object tree.
 * @throws {CutwrightError} The first CR-E41xx validation finding when the
 *   timeline is invalid.
 */
export function toOtioJson(timeline: Timeline): OtioObject {
  assertValidTimeline(timeline);
  const rateValue = timeline.rate.num / timeline.rate.den;
  return {
    OTIO_SCHEMA: 'Timeline.1',
    metadata: { cutwright: { rate: { num: timeline.rate.num, den: timeline.rate.den } } },
    name: timeline.name,
    global_start_time: null,
    tracks: stackToOtio(timeline.tracks, rateValue),
  };
}

/**
 * Writes a timeline as `.otio` JSON text: {@link toOtioJson} pretty
 * printed with a four-space indent (the layout OpenTimelineIO writes)
 * and a trailing newline, so written files are byte-stable across runs.
 *
 * @param timeline - Timeline to write.
 * @returns The `.otio` file contents.
 * @throws {CutwrightError} The first CR-E41xx validation finding when the
 *   timeline is invalid.
 */
export function writeOtio(timeline: Timeline): string {
  return `${JSON.stringify(toOtioJson(timeline), null, 4)}\n`;
}
