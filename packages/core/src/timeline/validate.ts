import { CutwrightError } from '../findings.js';
import type { Finding } from '../findings.js';
import { TIMELINE_INVALID_CODE, TIMELINE_TRANSITION_FIT_CODE, timelineFinding } from './model.js';
import type { Clip, Gap, Stack, Timeline, Track, TrackChild, Transition } from './model.js';

/**
 * Tests whether an untrusted value is a positive whole number, for frame
 * counts and rates that may arrive from literal timeline data.
 *
 * @param value - Value to test.
 * @returns True when `value` is a number, an integer, and above 0.
 */
function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Tests whether an untrusted value is a usable frame count.
 *
 * @param value - Value to test.
 * @returns True when `value` is a number, an integer, and at least 0.
 */
function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Tests whether a clip source range is mintable data: whole frames from
 * start to a strictly later end, so the clip lasts at least one frame.
 *
 * @param clip - Clip to test (its range may be runtime-invalid data).
 * @returns True when the range is valid and non-empty.
 */
function hasValidClipRange(clip: Clip): boolean {
  const range: unknown = clip.sourceRange;
  if (range === null || typeof range !== 'object') {
    return false;
  }
  const rangeRecord = range as { start?: unknown; end?: unknown };
  return (
    isNonNegativeInteger(rangeRecord.start) &&
    isNonNegativeInteger(rangeRecord.end) &&
    (rangeRecord.end as number) > (rangeRecord.start as number)
  );
}

/**
 * Measures a node without ever throwing, for transition fit checks over
 * possibly-invalid literal data: returns null when the node is null or
 * not an object, when a track or stack children value is not an array,
 * or when any scalar on the way down is invalid, so the fit check is
 * skipped and the finding already reported for that data (CR-E4102 from
 * the collectors above) stands alone instead of crashing here.
 *
 * @param node - Node to measure (may be runtime-invalid literal data).
 * @returns Duration in frames, or null when the node or a scalar is invalid.
 */
function safeDuration(node: TrackChild | Track): number | null {
  const candidate: unknown = node;
  if (candidate === null || typeof candidate !== 'object') {
    return null;
  }
  switch (node.type) {
    case 'Clip': {
      return hasValidClipRange(node) ? node.sourceRange.end - node.sourceRange.start : null;
    }
    case 'Gap': {
      return isPositiveInteger(node.durationFrames) ? node.durationFrames : null;
    }
    case 'Transition': {
      return isPositiveInteger(node.inOffsetFrames) && isPositiveInteger(node.outOffsetFrames)
        ? node.inOffsetFrames + node.outOffsetFrames
        : null;
    }
    case 'Track': {
      const trackChildrenCandidate: unknown = (candidate as { children?: unknown }).children;
      if (!Array.isArray(trackChildrenCandidate)) {
        return null;
      }
      let totalFrames = 0;
      for (const child of node.children) {
        const childDuration = safeDuration(child);
        if (childDuration === null) {
          return null;
        }
        if (child.type !== 'Transition') {
          totalFrames += childDuration;
        }
      }
      return totalFrames;
    }
    case 'Stack': {
      const stackChildrenCandidate: unknown = (candidate as { children?: unknown }).children;
      if (!Array.isArray(stackChildrenCandidate)) {
        return null;
      }
      let longestFrames = 0;
      for (const child of node.children) {
        const childDuration = safeDuration(child);
        if (childDuration === null) {
          return null;
        }
        longestFrames = Math.max(longestFrames, childDuration);
      }
      return longestFrames;
    }
    default: {
      return null;
    }
  }
}

/**
 * Reports a clip whose range is empty or invalid, or whose kind is not a
 * known clip kind. Ranges are measured in whole frames at the timeline
 * rate, and a clip must last at least one frame on the timeline.
 *
 * @param clip - Clip to check.
 * @param trackName - Owning track name for messages.
 * @param findings - Accumulator findings are pushed into.
 */
function validateClip(clip: Clip, trackName: string, findings: Finding[]): void {
  if (!hasValidClipRange(clip)) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        `Segment "${clip.name}" in track "${trackName}" has an invalid or empty source range.`,
        'Give the segment a source range that starts at a whole frame and ends after it.',
        { track: trackName, child: clip.name },
      ),
    );
  }
  const kindValue: string = clip.kind;
  if (kindValue !== 'media' && kindValue !== 'adjustment') {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        `Segment "${clip.name}" in track "${trackName}" has unknown kind "${kindValue}."`,
        'Use kind "media" for a footage segment or "adjustment" for an adjustment segment.',
        { track: trackName, child: clip.name },
      ),
    );
  }
}

/**
 * Reports a gap whose duration is not a positive whole frame count.
 *
 * @param gap - Gap to check.
 * @param trackName - Owning track name for messages.
 * @param findings - Accumulator findings are pushed into.
 */
function validateGap(gap: Gap, trackName: string, findings: Finding[]): void {
  if (!isPositiveInteger(gap.durationFrames)) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        `Gap "${gap.name}" in track "${trackName}" must last a positive whole number of frames; got ${String(gap.durationFrames)}.`,
        'Give the gap a duration of at least one frame.',
        { track: trackName, child: gap.name },
      ),
    );
  }
}

/**
 * Reports a transition that does not fit its neighbours, which is the
 * only way track children can overlap: a transition straddles the cut,
 * so its in-offset must fit inside the previous child and its out-offset
 * inside the next child, it must have a neighbour on both sides, and it
 * must not follow another transition (two transitions in a row would
 * overlap the same frames twice). Every other pair of track children is
 * placed contiguously by construction and so cannot overlap.
 *
 * @param transition - Transition to check.
 * @param track - Owning track.
 * @param index - Transition position in the track.
 * @param findings - Accumulator findings are pushed into.
 */
function validateTransitionFit(
  transition: Transition,
  track: Track,
  index: number,
  findings: Finding[],
): void {
  const previousChild = track.children[index - 1];
  const nextChild = track.children[index + 1];
  const data = { track: track.name, child: transition.name };
  if (previousChild === undefined || nextChild === undefined) {
    findings.push(
      timelineFinding(
        TIMELINE_TRANSITION_FIT_CODE,
        `Transition "${transition.name}" in track "${track.name}" must sit between two children.`,
        'Move the transition between the two segments it blends, with a segment or gap on each side.',
        data,
      ),
    );
    return;
  }
  if (previousChild.type === 'Transition' || nextChild.type === 'Transition') {
    findings.push(
      timelineFinding(
        TIMELINE_TRANSITION_FIT_CODE,
        `Transition "${transition.name}" in track "${track.name}" must not sit next to another transition.`,
        'Place a segment or gap between transitions so each blend overlaps only its own neighbours.',
        data,
      ),
    );
    return;
  }
  if (
    !isPositiveInteger(transition.inOffsetFrames) ||
    !isPositiveInteger(transition.outOffsetFrames)
  ) {
    return;
  }
  const previousDuration = safeDuration(previousChild);
  if (previousDuration !== null && transition.inOffsetFrames > previousDuration) {
    findings.push(
      timelineFinding(
        TIMELINE_TRANSITION_FIT_CODE,
        `Transition "${transition.name}" in track "${track.name}" overlaps the previous child by more than its ${String(previousDuration)} frames.`,
        'Shorten the transition in-offset so it fits inside the previous segment or gap.',
        data,
      ),
    );
  }
  const nextDuration = safeDuration(nextChild);
  if (nextDuration !== null && transition.outOffsetFrames > nextDuration) {
    findings.push(
      timelineFinding(
        TIMELINE_TRANSITION_FIT_CODE,
        `Transition "${transition.name}" in track "${track.name}" overlaps the next child by more than its ${String(nextDuration)} frames.`,
        'Shorten the transition out-offset so it fits inside the next segment or gap.',
        data,
      ),
    );
  }
}

/**
 * Reports a transition whose offsets are not positive whole frame counts
 * or whose OTIO transition type is empty, then checks its fit.
 *
 * @param transition - Transition to check.
 * @param track - Owning track.
 * @param index - Transition position in the track.
 * @param findings - Accumulator findings are pushed into.
 */
function validateTransition(
  transition: Transition,
  track: Track,
  index: number,
  findings: Finding[],
): void {
  if (
    !isPositiveInteger(transition.inOffsetFrames) ||
    !isPositiveInteger(transition.outOffsetFrames)
  ) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        `Transition "${transition.name}" in track "${track.name}" must overlap both neighbours by a positive whole number of frames.`,
        'Give the transition in and out offsets of at least one frame each.',
        { track: track.name, child: transition.name },
      ),
    );
  }
  if (typeof transition.transitionType !== 'string' || transition.transitionType.length === 0) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        `Transition "${transition.name}" in track "${track.name}" has no transition type.`,
        'Name an OTIO transition type such as SMPTE_Dissolve.',
        { track: track.name, child: transition.name },
      ),
    );
  }
  validateTransitionFit(transition, track, index, findings);
}

/**
 * Collects the findings of one track into the accumulator: each child is
 * checked, transitions additionally for fit, and nested stacks recurse.
 *
 * @param track - Track to check (may be runtime-invalid literal data).
 * @param findings - Accumulator findings are pushed into.
 */
function collectTrackFindings(track: Track, findings: Finding[]): void {
  const candidate: unknown = track;
  const childrenCandidate: unknown =
    candidate === null || typeof candidate !== 'object'
      ? undefined
      : (candidate as { children?: unknown }).children;
  if (candidate === null || typeof candidate !== 'object' || !Array.isArray(childrenCandidate)) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        'A track must be an object with a children array.',
        'Build tracks with createTrack.',
      ),
    );
    return;
  }
  let index = 0;
  for (const childUnknown of track.children) {
    const child: unknown = childUnknown;
    if (child === null || typeof child !== 'object') {
      findings.push(
        timelineFinding(
          TIMELINE_INVALID_CODE,
          `Track "${track.name}" has an invalid child at position ${String(index)}.`,
          'Build children with createClip, createGap, createTransition or createStack.',
          { track: track.name },
        ),
      );
    } else {
      switch ((child as { type?: unknown }).type) {
        case 'Clip': {
          validateClip(child as Clip, track.name, findings);
          break;
        }
        case 'Gap': {
          validateGap(child as Gap, track.name, findings);
          break;
        }
        case 'Transition': {
          validateTransition(child as Transition, track, index, findings);
          break;
        }
        case 'Stack': {
          collectStackFindings(child as Stack, findings);
          break;
        }
        default: {
          findings.push(
            timelineFinding(
              TIMELINE_INVALID_CODE,
              `Track "${track.name}" has a child of unknown kind "${String((child as { type?: unknown }).type)}" at position ${String(index)}.`,
              'Use segments, gaps, transitions and nested stacks as track children.',
              { track: track.name },
            ),
          );
          break;
        }
      }
    }
    index += 1;
  }
}

/**
 * Collects the findings of one stack into the accumulator, recursing
 * into its tracks and nested stacks.
 *
 * @param stack - Stack to check (may be runtime-invalid literal data).
 * @param findings - Accumulator findings are pushed into.
 */
function collectStackFindings(stack: Stack, findings: Finding[]): void {
  const candidate: unknown = stack;
  const childrenCandidate: unknown =
    candidate === null || typeof candidate !== 'object'
      ? undefined
      : (candidate as { children?: unknown }).children;
  if (candidate === null || typeof candidate !== 'object' || !Array.isArray(childrenCandidate)) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        'A stack must be an object with a children array.',
        'Build stacks with createStack.',
      ),
    );
    return;
  }
  for (const childUnknown of stack.children) {
    const child: unknown = childUnknown;
    if (
      child !== null &&
      typeof child === 'object' &&
      (child as { type?: unknown }).type === 'Track'
    ) {
      collectTrackFindings(child as Track, findings);
    } else if (
      child !== null &&
      typeof child === 'object' &&
      (child as { type?: unknown }).type === 'Stack'
    ) {
      collectStackFindings(child as Stack, findings);
    } else {
      findings.push(
        timelineFinding(
          TIMELINE_INVALID_CODE,
          `Stack "${stack.name}" has a child that is not a track or a nested stack.`,
          'Put tracks (or nested stacks of tracks) in a stack.',
          { stack: stack.name },
        ),
      );
    }
  }
}

/**
 * Validates one track on its own: every clip range, gap duration and
 * transition offset must be a positive whole frame count, transitions
 * must fit the neighbours they overlap without overlapping past them,
 * and nested stacks are checked recursively. Returns every finding
 * found (constitution C4: all at once, not just the first), or an empty
 * array when the track is valid. Invalid literal data is reported, not
 * thrown on.
 *
 * @param track - Track to validate.
 * @returns All findings, in child order.
 */
export function validateTrack(track: Track): Finding[] {
  const findings: Finding[] = [];
  collectTrackFindings(track, findings);
  return findings;
}

/**
 * Validates one stack on its own, recursing into every track and nested
 * stack it contains.
 *
 * @param stack - Stack to validate.
 * @returns All findings, in document order.
 */
export function validateStack(stack: Stack): Finding[] {
  const findings: Finding[] = [];
  collectStackFindings(stack, findings);
  return findings;
}

/**
 * Validates a whole timeline: the rate must be a positive rational, the
 * tracks must be a stack, and every track and nested stack inside must
 * pass track and stack validation. Returns every finding found, or an
 * empty array when the timeline is valid.
 *
 * @param timeline - Timeline to validate (may be invalid literal data).
 * @returns All findings, in document order.
 */
export function validateTimeline(timeline: Timeline): Finding[] {
  const candidate: unknown = timeline;
  if (
    candidate === null ||
    typeof candidate !== 'object' ||
    (candidate as { type?: unknown }).type !== 'Timeline'
  ) {
    return [
      timelineFinding(
        TIMELINE_INVALID_CODE,
        'A timeline must be an object of type "Timeline" with a rate and a tracks stack.',
        'Build timelines with createTimeline.',
      ),
    ];
  }
  const findings: Finding[] = [];
  const rate: unknown = timeline.rate;
  if (
    rate === null ||
    typeof rate !== 'object' ||
    !isPositiveInteger((rate as { num?: unknown }).num) ||
    !isPositiveInteger((rate as { den?: unknown }).den)
  ) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        'Timeline rate must be a positive rational such as 30/1 or 30000/1001.',
        'Pass a rate with positive whole num and den, for example { num: 30, den: 1 }.',
      ),
    );
  }
  const tracksCandidate: unknown = timeline.tracks;
  if (
    tracksCandidate === null ||
    typeof tracksCandidate !== 'object' ||
    (tracksCandidate as { type?: unknown }).type !== 'Stack'
  ) {
    findings.push(
      timelineFinding(
        TIMELINE_INVALID_CODE,
        `Timeline "${timeline.name}" tracks must be a stack of tracks.`,
        'Build the tracks with createStack, or pass a bare track list to createTimeline.',
        { timeline: timeline.name },
      ),
    );
    return findings;
  }
  collectStackFindings(timeline.tracks, findings);
  return findings;
}

/**
 * Throws the first finding of {@link validateTimeline} as a
 * `CutwrightError`, for callers that need one valid timeline or nothing
 * (the OTIO writer uses it so an invalid timeline is never written).
 *
 * @param timeline - Timeline to assert valid.
 * @throws {CutwrightError} The first CR-E41xx finding when invalid.
 */
export function assertValidTimeline(timeline: Timeline): void {
  const firstFinding = validateTimeline(timeline)[0];
  if (firstFinding !== undefined) {
    throw new CutwrightError(firstFinding);
  }
}
