import { CutwrightError, finding } from '@cutwright/core';
import type { Frame } from '@cutwright/core';

/**
 * Front-layer keyframe optimisation (task P5.09 part b): the
 * `front` layer carries the caption words, so its picture is a
 * pure function of which words are visible and which front cues
 * are mounted. That picture can only change on a frame where a
 * word starts or ends, or a cue mounts or unmounts, so the front
 * layer renders only those unique keyframes and holds each one
 * until the next. This file plans the keyframes and the hold runs
 * the compositor expands them with; pure, no I/O.
 */

/**
 * Finding code for an invalid keyframe plan argument. Registered
 * with the other layer-render codes (P5.09).
 */
const INVALID_ARGUMENT_CODE = 'CR-E6204';

/**
 * One frame range whose edges are caption change points: a word
 * span for held caption timing, or a cue mount window.
 */
export interface CaptionChangeRange {
  /** First frame of the range, inclusive. */
  startFrame: number;
  /** First frame after the range, exclusive. */
  endFrame: number;
}

/**
 * Options for {@link planFrontKeyframes}.
 */
export interface FrontKeyframePlanOptions {
  /** Total timeline frames; keyframes land inside `[0, totalFrames)`. */
  totalFrames: number;
  /** Aligned words; each start and end is a caption change point. */
  words?: readonly CaptionChangeRange[];
  /** Front cue mount windows; each start and end is a change point. */
  cueRanges?: readonly CaptionChangeRange[];
}

/**
 * One stretch of timeline frames shown from a single rendered
 * keyframe: frames `[startFrame, endFrame)` all display the
 * keyframe rendered at `keyframeFrame`.
 */
export interface FrontHoldRun {
  /** Frame whose rendered still the run holds. */
  keyframeFrame: Frame;
  /** First frame of the run, inclusive. */
  startFrame: Frame;
  /** First frame after the run, exclusive. */
  endFrame: Frame;
}

/**
 * Builds a `CR-E6204` error for one invalid argument.
 *
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function invalidArgument(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(finding(INVALID_ARGUMENT_CODE, { message, data }));
}

/**
 * Throws `CR-E6204` unless `value` is a whole frame number at or
 * after 0.
 *
 * @param value - Value to check.
 * @param label - Argument name for error messages.
 */
function requireFrame(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw invalidArgument(`${label} must be a whole frame at or after 0; got ${String(value)}.`, {
      label,
      value,
    });
  }
}

/**
 * Validates one change range and adds its edges to `changes`:
 * both edges are caption change points (a word appearing or
 * leaving, a cue mounting or unmounting).
 *
 * @param range - Range to validate.
 * @param label - Range name for error messages.
 * @param changes - Seen change frames, updated in place.
 */
function collectRangeEdges(range: CaptionChangeRange, label: string, changes: Set<number>): void {
  requireFrame(range.startFrame, `${label} start frame`);
  requireFrame(range.endFrame, `${label} end frame`);
  if (range.endFrame < range.startFrame) {
    throw invalidArgument(
      `${label} ends at frame ${String(range.endFrame)} before it starts at ${String(range.startFrame)}.`,
      { label, startFrame: range.startFrame, endFrame: range.endFrame },
    );
  }
  changes.add(range.startFrame);
  changes.add(range.endFrame);
}

/**
 * Plans the unique front-layer keyframes for one timeline: frame
 * 0 (the empty pre-caption state), every word start and end, and
 * every front cue start and end, clamped inside
 * `[0, totalFrames)` and sorted. Rendering exactly these frames
 * and holding each until the next reproduces every front frame,
 * because the caption picture cannot change between them.
 *
 * @param options - Timeline length, words, and cue windows.
 * @returns Sorted unique keyframes, always starting at frame 0.
 * @throws {CutwrightError} `CR-E6204` for a non-positive timeline, a
 *   fractional or negative frame, or a reversed range.
 */
export function planFrontKeyframes(options: FrontKeyframePlanOptions): Frame[] {
  if (!Number.isInteger(options.totalFrames) || options.totalFrames < 1) {
    throw invalidArgument(
      `Front keyframe planning needs at least one timeline frame; got ${String(options.totalFrames)}.`,
      { totalFrames: options.totalFrames },
    );
  }
  const changes = new Set<number>([0]);
  for (const word of options.words ?? []) {
    collectRangeEdges(word, 'Word', changes);
  }
  for (const cue of options.cueRanges ?? []) {
    collectRangeEdges(cue, 'Cue', changes);
  }
  // A change at the exclusive end frame is outside the timeline:
  // no frame shows that state, so it is not a keyframe.
  return [...changes]
    .filter((frame) => frame < options.totalFrames)
    .sort((left, right) => left - right)
    .map((frame) => frame as Frame);
}

/**
 * Validates a keyframe plan against one timeline: non-empty,
 * whole frames, strictly increasing, inside `[0, totalFrames)`.
 * The planner's output always passes; direct callers are checked
 * because a bad plan would silently drop or repeat frames.
 *
 * @param keyframes - Plan to validate.
 * @param totalFrames - Timeline length in frames.
 */
function validateKeyframes(keyframes: readonly number[], totalFrames: number): void {
  if (!Number.isInteger(totalFrames) || totalFrames < 1) {
    throw invalidArgument(
      `Keyframe holds need at least one timeline frame; got ${String(totalFrames)}.`,
      { totalFrames },
    );
  }
  if (keyframes.length === 0) {
    throw invalidArgument('Keyframe holds need at least one keyframe.', { totalFrames });
  }
  let previous = -1;
  for (const keyframe of keyframes) {
    requireFrame(keyframe, 'Keyframe frame');
    if (keyframe >= totalFrames) {
      throw invalidArgument(
        `Keyframe at frame ${String(keyframe)} lies outside the ${String(totalFrames)} frame timeline.`,
        { keyframe, totalFrames },
      );
    }
    if (keyframe <= previous) {
      throw invalidArgument(
        `Keyframes must strictly increase; frame ${String(keyframe)} follows ${String(previous)}.`,
        { keyframe, previous },
      );
    }
    previous = keyframe;
  }
}

/**
 * Expands a keyframe plan into hold runs tiling the whole
 * timeline: each run starts at its keyframe and ends where the
 * next keyframe begins (the last run ends at `totalFrames`).
 *
 * @param keyframes - Sorted unique keyframes from the planner.
 * @param totalFrames - Timeline length in frames.
 * @returns Hold runs covering every frame exactly once.
 * @throws {CutwrightError} `CR-E6204` for an invalid plan (see the
 *   validation above).
 */
export function holdRunsForKeyframes(
  keyframes: readonly number[],
  totalFrames: number,
): FrontHoldRun[] {
  validateKeyframes(keyframes, totalFrames);
  return keyframes.map((keyframe, index) => {
    const next = keyframes[index + 1];
    return {
      keyframeFrame: keyframe as Frame,
      startFrame: keyframe as Frame,
      endFrame: (next ?? totalFrames) as Frame,
    };
  });
}

/**
 * Finds the keyframe one frame is held from: the greatest
 * keyframe at or before it. Binary search, because a reel plan
 * holds thousands of keyframes and the compositor asks per frame.
 *
 * @param keyframes - Sorted unique keyframes.
 * @param frame - Timeline frame to resolve.
 * @returns The keyframe frame to display at `frame`.
 * @throws {CutwrightError} `CR-E6204` when the plan is empty, the
 *   frame is before the first keyframe, or either is invalid.
 */
export function keyframeForFrame(keyframes: readonly number[], frame: number): Frame {
  requireFrame(frame, 'Frame');
  if (keyframes.length === 0) {
    throw invalidArgument('A frame needs at least one keyframe to hold from.', { frame });
  }
  let low = 0;
  let high = keyframes.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = keyframes[middle] ?? 0;
    if (candidate <= frame) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (found === -1) {
    throw invalidArgument(
      `Frame ${String(frame)} lies before the first keyframe at ${String(keyframes[0])}.`,
      { frame, firstKeyframe: keyframes[0] ?? null },
    );
  }
  return keyframes[found] as Frame;
}
