import { frameRange, toFrame } from '../time.js';
import type { FrameRange } from '../time.js';
import {
  createClip,
  createGap,
  createTrack,
  TIMELINE_INVALID_CODE,
  TIMELINE_OPERATION_CODE,
  TIMELINE_TRANSITION_FIT_CODE,
  timelineError,
} from './model.js';
import type { Clip, Stack, Timeline, TimelineNode, Track, TrackChild } from './model.js';

/**
 * Counts the frames a timeline node lasts at the timeline rate.
 *
 * A clip lasts its source range length, a gap its frame count and a
 * transition the sum of its two offsets. A track lasts the sum of its
 * children minus the transition overlaps, because each transition
 * straddles the cut between its neighbours instead of adding time (the
 * children are placed contiguously and a transition does not advance the
 * cursor, exactly as OpenTimelineIO places it). A stack and a timeline
 * last as long as their longest child, because stack children play in
 * parallel. Disabled nodes still count: OTIO durations include them.
 *
 * @param node - The node to measure.
 * @returns Duration in frames.
 * @throws {CutwrightError} CR-E4102 when the node kind is unknown at runtime.
 */
export function duration(node: TimelineNode): number {
  switch (node.type) {
    case 'Clip': {
      return node.sourceRange.end - node.sourceRange.start;
    }
    case 'Gap': {
      return node.durationFrames;
    }
    case 'Transition': {
      return node.inOffsetFrames + node.outOffsetFrames;
    }
    case 'Track': {
      let totalFrames = 0;
      for (const child of node.children) {
        if (child.type !== 'Transition') {
          totalFrames += duration(child);
        }
      }
      return totalFrames;
    }
    case 'Stack': {
      let longestFrames = 0;
      for (const child of node.children) {
        longestFrames = Math.max(longestFrames, duration(child));
      }
      return longestFrames;
    }
    case 'Timeline': {
      return duration(node.tracks);
    }
    default: {
      throw timelineError(
        TIMELINE_INVALID_CODE,
        `Unknown timeline node kind "${String((node as { type?: unknown }).type)}."`,
        'Build the node with createClip, createGap, createTransition, createTrack or createStack.',
      );
    }
  }
}

/**
 * Places a track child on the track timeline: clips, gaps and nested
 * stacks occupy contiguous ranges in order, and a transition occupies
 * the range straddling the cut, starting its in-offset before the cursor
 * and ending its out-offset after it (the same placement OpenTimelineIO
 * computes for trimmed ranges).
 *
 * @param track - The track holding the child.
 * @param child - The child to place (by identity).
 * @returns The child's end-exclusive range on the track.
 * @throws {CutwrightError} CR-E4103 when the child is not in the track.
 * @throws {CutwrightError} CR-E4101 when a transition would start before
 *   frame zero because it has no room in its previous neighbour.
 */
export function rangeOf(track: Track, child: TrackChild): FrameRange;
/**
 * Places a stack child on the stack timeline: stack children play in
 * parallel, so every child starts at frame zero and lasts its own
 * duration.
 *
 * @param stack - The stack holding the child.
 * @param child - The child to place (by identity).
 * @returns The child's end-exclusive range on the stack.
 * @throws {CutwrightError} CR-E4103 when the child is not in the stack.
 */
export function rangeOf(stack: Stack, child: Stack['children'][number]): FrameRange;
export function rangeOf(
  parent: Track | Stack,
  child: TrackChild | Stack['children'][number],
): FrameRange {
  if (parent.type === 'Stack') {
    if (!parent.children.includes(child as Stack['children'][number])) {
      throw timelineError(
        TIMELINE_OPERATION_CODE,
        `Child "${child.name}" is not in stack "${parent.name}."`,
        'Pass a child object taken from the stack children, not a copy.',
        { stack: parent.name, child: child.name },
      );
    }
    return frameRange(toFrame(0), toFrame(duration(child)));
  }
  let cursorFrames = 0;
  for (const candidate of parent.children) {
    if (candidate === child) {
      if (candidate.type === 'Transition') {
        const startFrames = cursorFrames - candidate.inOffsetFrames;
        if (startFrames < 0) {
          throw timelineError(
            TIMELINE_TRANSITION_FIT_CODE,
            `Transition "${candidate.name}" in track "${parent.name}" overlaps past the start of the track.`,
            'Remove the transition, move it between two segments, or shorten its in-offset.',
            { track: parent.name, child: candidate.name },
          );
        }
        return frameRange(
          toFrame(startFrames),
          toFrame(startFrames + candidate.inOffsetFrames + candidate.outOffsetFrames),
        );
      }
      return frameRange(toFrame(cursorFrames), toFrame(cursorFrames + duration(candidate)));
    }
    if (candidate.type !== 'Transition') {
      cursorFrames += duration(candidate);
    }
  }
  throw timelineError(
    TIMELINE_OPERATION_CODE,
    `Child "${child.name}" is not in track "${parent.name}."`,
    'Pass a child object taken from the track children, not a copy.',
    { track: parent.name, child: child.name },
  );
}

/**
 * Appends a child at the end of a track, returning a new frozen track;
 * the input track is unchanged. Appending a transition leaves the track
 * temporarily invalid until a following child exists: callers building a
 * cut with a transition append both neighbours, or build the whole track
 * with `createTrack` and let `validateTimeline` check the fit.
 *
 * @param track - Track to extend.
 * @param child - Child to append.
 * @returns The new track.
 */
export function append(track: Track, child: TrackChild): Track {
  return createTrack(track.name, [...track.children, child], {
    kind: track.kind,
    enabled: track.enabled,
  });
}

/**
 * Inserts a child at an index of a track, returning a new frozen track;
 * the input track is unchanged. Index `track.children.length` appends.
 *
 * @param track - Track to edit.
 * @param index - Position to insert at, from 0 to the child count.
 * @param child - Child to insert.
 * @returns The new track.
 * @throws {CutwrightError} CR-E4103 when the index is not a whole number
 *   inside the track.
 */
export function insert(track: Track, index: number, child: TrackChild): Track {
  if (!Number.isInteger(index) || index < 0 || index > track.children.length) {
    throw timelineError(
      TIMELINE_OPERATION_CODE,
      `Insert index ${String(index)} is outside track "${track.name}" with ${String(track.children.length)} children.`,
      'Pass a whole index from 0 to the number of children in the track.',
      { track: track.name },
    );
  }
  const nextChildren = [...track.children];
  nextChildren.splice(index, 0, child);
  return createTrack(track.name, nextChildren, { kind: track.kind, enabled: track.enabled });
}

/**
 * Finds a track child's index by identity, the lookup every child-addressed
 * operation shares so a copy is never silently edited instead.
 *
 * @param track - Track to search.
 * @param child - Child object to find.
 * @returns The child index.
 * @throws {CutwrightError} CR-E4103 when the child is not in the track.
 */
function indexOfChild(track: Track, child: TrackChild): number {
  const index = track.children.indexOf(child);
  if (index === -1) {
    throw timelineError(
      TIMELINE_OPERATION_CODE,
      `Child "${child.name}" is not in track "${track.name}."`,
      'Pass a child object taken from the track children, not a copy.',
      { track: track.name, child: child.name },
    );
  }
  return index;
}

/**
 * Returns a copy of a track with one child replaced, keeping the track
 * name, kind and enabled flag, without mutating the input track.
 *
 * @param track - Track to copy.
 * @param index - Position of the child to replace.
 * @param replacements - Children to splice in at that position.
 * @returns The new track.
 */
function replacingChild(track: Track, index: number, replacements: readonly TrackChild[]): Track {
  const nextChildren = [...track.children];
  nextChildren.splice(index, 1, ...replacements);
  return createTrack(track.name, nextChildren, { kind: track.kind, enabled: track.enabled });
}

/**
 * Rebuilds a clip over a new source range, keeping its kind, source path
 * and enabled flag.
 *
 * @param clip - The clip to rebuild.
 * @param startFrames - New source start frame.
 * @param endFrames - New source end frame, exclusive.
 * @returns The rebuilt clip.
 */
function clipWithSourceRange(clip: Clip, startFrames: number, endFrames: number): Clip {
  const options: { kind: Clip['kind']; enabled: boolean; sourcePath?: string } = {
    kind: clip.kind,
    enabled: clip.enabled,
  };
  if (clip.sourcePath !== undefined) {
    options.sourcePath = clip.sourcePath;
  }
  return createClip(clip.name, frameRange(toFrame(startFrames), toFrame(endFrames)), options);
}

/**
 * Trims a clip or gap in a track to a new duration in frames, returning a
 * new track; the input is unchanged. A clip keeps its source start and its
 * end moves to the new duration, so trimming never silently changes which
 * source frame starts the clip. Trimming a transition or a stack directly
 * is refused: trim a neighbouring clip or gap instead, or trim inside the
 * stack's tracks. The result is not re-validated here, so trimming a
 * neighbour below a transition offset is reported by `validateTimeline`
 * (and refused by the OTIO writer), not hidden by the trim.
 *
 * @param track - Track holding the child.
 * @param child - Child to trim (by identity).
 * @param durationFrames - New duration in frames, at least 1.
 * @returns The new track.
 * @throws {CutwrightError} CR-E4103 when the duration is not a positive
 *   whole frame count, the child is not in the track, or the child is a
 *   transition or a stack.
 * @throws {CutwrightError} CR-E4102 when the child kind is unknown.
 */
export function trim(track: Track, child: TrackChild, durationFrames: number): Track {
  if (!Number.isInteger(durationFrames) || durationFrames < 1) {
    throw timelineError(
      TIMELINE_OPERATION_CODE,
      `Trim duration ${String(durationFrames)} for child "${child.name}" in track "${track.name}" must be a whole frame count of at least 1.`,
      'Pass a trim duration of at least one frame.',
      { track: track.name, child: child.name },
    );
  }
  const index = indexOfChild(track, child);
  switch (child.type) {
    case 'Clip': {
      return replacingChild(track, index, [
        clipWithSourceRange(
          child,
          child.sourceRange.start,
          child.sourceRange.start + durationFrames,
        ),
      ]);
    }
    case 'Gap': {
      return replacingChild(track, index, [
        createGap(durationFrames, { name: child.name, enabled: child.enabled }),
      ]);
    }
    case 'Transition': {
      throw timelineError(
        TIMELINE_OPERATION_CODE,
        `Transition "${child.name}" in track "${track.name}" cannot be trimmed directly.`,
        'Trim the segment or gap before or after the transition instead.',
        { track: track.name, child: child.name },
      );
    }
    case 'Stack': {
      throw timelineError(
        TIMELINE_OPERATION_CODE,
        `Stack "${child.name}" in track "${track.name}" cannot be trimmed directly.`,
        'Trim a segment or gap inside one of the stack tracks instead.',
        { track: track.name, child: child.name },
      );
    }
    default: {
      throw timelineError(
        TIMELINE_INVALID_CODE,
        `Unknown timeline node kind "${String((child as { type?: unknown }).type)}."`,
        'Build the node with createClip, createGap, createTransition, createTrack or createStack.',
        { track: track.name },
      );
    }
  }
}

/**
 * Splits a clip or gap in a track at an offset from the child's start,
 * returning a new track; the input is unchanged. Both halves keep the
 * original name, kind, source path and enabled flag, a clip's halves
 * partition its source range, and the track duration is unchanged.
 * Splitting a transition or a stack is refused: split a neighbouring
 * clip or gap, or split inside the stack's tracks.
 *
 * @param track - Track holding the child.
 * @param child - Child to split (by identity).
 * @param offsetFrames - Frames from the child start to the cut, strictly
 *   inside the child.
 * @returns The new track.
 * @throws {CutwrightError} CR-E4103 when the offset is not strictly inside
 *   the child, the child is not in the track, or the child is a
 *   transition or a stack.
 * @throws {CutwrightError} CR-E4102 when the child kind is unknown.
 */
export function split(track: Track, child: TrackChild, offsetFrames: number): Track {
  const index = indexOfChild(track, child);
  switch (child.type) {
    case 'Clip': {
      const clipDurationFrames = child.sourceRange.end - child.sourceRange.start;
      if (
        !Number.isInteger(offsetFrames) ||
        offsetFrames < 1 ||
        offsetFrames >= clipDurationFrames
      ) {
        throw timelineError(
          TIMELINE_OPERATION_CODE,
          `Split offset ${String(offsetFrames)} is not strictly inside segment "${child.name}" (${String(clipDurationFrames)} frames) in track "${track.name}."`,
          'Pass a whole split offset from 1 to one less than the segment duration.',
          { track: track.name, child: child.name },
        );
      }
      return replacingChild(track, index, [
        clipWithSourceRange(child, child.sourceRange.start, child.sourceRange.start + offsetFrames),
        clipWithSourceRange(child, child.sourceRange.start + offsetFrames, child.sourceRange.end),
      ]);
    }
    case 'Gap': {
      if (
        !Number.isInteger(offsetFrames) ||
        offsetFrames < 1 ||
        offsetFrames >= child.durationFrames
      ) {
        throw timelineError(
          TIMELINE_OPERATION_CODE,
          `Split offset ${String(offsetFrames)} is not strictly inside gap "${child.name}" (${String(child.durationFrames)} frames) in track "${track.name}."`,
          'Pass a whole split offset from 1 to one less than the gap duration.',
          { track: track.name, child: child.name },
        );
      }
      return replacingChild(track, index, [
        createGap(offsetFrames, { name: child.name, enabled: child.enabled }),
        createGap(child.durationFrames - offsetFrames, {
          name: child.name,
          enabled: child.enabled,
        }),
      ]);
    }
    case 'Transition': {
      throw timelineError(
        TIMELINE_OPERATION_CODE,
        `Transition "${child.name}" in track "${track.name}" cannot be split.`,
        'Split the segment or gap before or after the transition instead.',
        { track: track.name, child: child.name },
      );
    }
    case 'Stack': {
      throw timelineError(
        TIMELINE_OPERATION_CODE,
        `Stack "${child.name}" in track "${track.name}" cannot be split.`,
        'Split a segment or gap inside one of the stack tracks instead.',
        { track: track.name, child: child.name },
      );
    }
    default: {
      throw timelineError(
        TIMELINE_INVALID_CODE,
        `Unknown timeline node kind "${String((child as { type?: unknown }).type)}."`,
        'Build the node with createClip, createGap, createTransition, createTrack or createStack.',
        { track: track.name },
      );
    }
  }
}

/**
 * Flattens nested stacks away into one sequential track. A nested stack
 * inside a track is replaced by the flattened children of its tracks, in
 * order; a stack flattens by concatenating the flattened children of
 * every track in it; a timeline flattens its tracks stack under the
 * timeline name. Flattening changes parallel playback into sequential
 * playback, so a flattened stack lasts the sum of its tracks rather than
 * the longest one. The flattened track takes the first track's kind, or
 * `Video` when there is none. Plain track children keep their identity.
 *
 * @param node - Track, stack or timeline to flatten.
 * @returns The flattened track.
 */
export function flatten(node: Track | Stack | Timeline): Track {
  switch (node.type) {
    case 'Timeline': {
      const flattenedTracks = flatten(node.tracks);
      return createTrack(node.name, flattenedTracks.children, {
        kind: flattenedTracks.kind,
        enabled: flattenedTracks.enabled,
      });
    }
    case 'Track': {
      const flattenedChildren: TrackChild[] = [];
      for (const child of node.children) {
        if (child.type === 'Stack') {
          flattenedChildren.push(...flatten(child).children);
        } else {
          flattenedChildren.push(child);
        }
      }
      return createTrack(node.name, flattenedChildren, {
        kind: node.kind,
        enabled: node.enabled,
      });
    }
    case 'Stack': {
      const flattenedChildren: TrackChild[] = [];
      let flattenedKind: Track['kind'] = 'Video';
      let sawTrack = false;
      for (const child of node.children) {
        const flattenedChild = flatten(child);
        if (!sawTrack) {
          flattenedKind = flattenedChild.kind;
          sawTrack = true;
        }
        flattenedChildren.push(...flattenedChild.children);
      }
      return createTrack(node.name, flattenedChildren, { kind: flattenedKind });
    }
  }
}
