import { CutwrightError, finding, frameRange, secondsToFrame } from '@cutwright/core';

import type { Frame, FrameRange, Rate } from '@cutwright/core';

import type { CaptionGroup, CaptionHighlight, CaptionWord } from './chunk.js';

/**
 * Frame-exact on-screen spans for caption groups (task P3.04, F-40).
 *
 * A group's span runs from its first word's start to the next group's
 * first word start, or to the segment end for the last group — the full
 * on-screen span, tail and gap included, not just the word spans
 * (playbook 2026-10-21, caption spans). Starts round up and ends round
 * down to whole frames (playbook 2026-11-06, cut-boundary rounding), so
 * a caption can never leak across a cut: every span is also clamped
 * inside its segment's frame range. Fractional boundaries leave at most
 * a one-frame gap between neighbouring groups, never an overlap.
 */

/**
 * One segment with its frame range on the reel timeline and its words
 * in reel seconds, ready for {@link timeCaptionGroups}.
 */
export interface CaptionTimingSegment {
  /** Segment id, matching its caption groups. */
  id: string;
  /** Segment span on the reel timeline; the last group holds to its end. */
  range: FrameRange;
  /** Segment words in spoken order, with reel-timeline seconds. */
  words: readonly CaptionWord[];
}

/**
 * One caption group with its on-screen frame span: the chunking fields
 * plus the end-exclusive {@link FrameRange} during which the group is
 * shown.
 */
export interface TimedCaptionGroup {
  /** Segment this group belongs to. */
  segmentId: string;
  /** Index of the group's first word inside its segment, from 0. */
  startWordIndex: number;
  /** Number of segment words in this group. */
  wordCount: number;
  /** Display text shown on screen for this group. */
  text: string;
  /** Highlighted phrases inside {@link TimedCaptionGroup.text}. */
  highlights: readonly CaptionHighlight[];
  /** On-screen span: from the first word start to the next group or the segment end. */
  range: FrameRange;
}

/**
 * Builds the CR-E1001 error for a caption span problem: invalid word
 * times reach here through `secondsToFrame`, and this covers spans that
 * round to nothing or groups that name words the segment does not have.
 *
 * @param message - What is wrong, in one sentence.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
function timingError(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(
    finding('CR-E1001', {
      message,
      hint: 'Fix the aligned word times so every caption group spans at least one whole frame inside its segment.',
      data,
    }),
  );
}

/**
 * End frame of one group: the next group's first word start rounded
 * down to a frame, clamped to the segment end, or the segment end
 * itself for the last group of the segment.
 *
 * @param segment - Timing segment the group belongs to.
 * @param ownGroups - The segment's groups in word order.
 * @param groupIndex - Index of the group inside `ownGroups`.
 * @param rate - Reel frame rate for the seconds-to-frame conversion.
 * @returns The end-exclusive frame where the group stops showing.
 * @throws {CutwrightError} CR-E1001 when the next group names a word the
 *   segment does not have.
 */
function groupEndFrame(
  segment: CaptionTimingSegment,
  ownGroups: readonly CaptionGroup[],
  groupIndex: number,
  rate: Rate,
): Frame {
  const nextGroup = ownGroups[groupIndex + 1];
  if (nextGroup === undefined) {
    return segment.range.end;
  }
  const nextWord = segment.words[nextGroup.startWordIndex];
  if (nextWord === undefined) {
    throw timingError(
      `Caption group in segment "${segment.id}" is followed by a group starting at word ${String(nextGroup.startWordIndex)}, which the segment does not have.`,
      { segmentId: segment.id, startWordIndex: nextGroup.startWordIndex },
    );
  }
  return Math.min(secondsToFrame(nextWord.startSeconds, rate, 'floor'), segment.range.end) as Frame;
}

/**
 * Times caption groups segment by segment. Groups are emitted in
 * segment order (the order of `segments`), each segment's groups in
 * word order. A group's start is its first word's start in seconds,
 * rounded up to a frame and clamped to the segment start; its end is
 * the next group's first word start rounded down, or the segment end
 * for the last group, clamped to the segment end either way.
 *
 * @param groups - Caption groups from chunking; each must name a segment
 *   in `segments` and words inside it.
 * @param segments - Timing segments with frame ranges and word times.
 * @param rate - Reel frame rate for the seconds-to-frame conversion.
 * @returns Timed groups in segment order, spans inside their segments.
 * @throws {CutwrightError} CR-E1001 when a group names an unknown segment
 *   or missing words, or when its rounded span is empty.
 */
export function timeCaptionGroups(
  groups: readonly CaptionGroup[],
  segments: readonly CaptionTimingSegment[],
  rate: Rate,
): TimedCaptionGroup[] {
  const segmentById = new Map<string, CaptionTimingSegment>();
  for (const segment of segments) {
    segmentById.set(segment.id, segment);
  }
  for (const group of groups) {
    if (!segmentById.has(group.segmentId)) {
      throw timingError(
        `Caption group refers to segment "${group.segmentId}", which has no timing segment.`,
        { segmentId: group.segmentId },
      );
    }
  }

  const timed: TimedCaptionGroup[] = [];
  for (const segment of segments) {
    const ownGroups = groups
      .filter((group) => group.segmentId === segment.id)
      .sort((left, right) => left.startWordIndex - right.startWordIndex);
    for (const [index, group] of ownGroups.entries()) {
      const firstWord = segment.words[group.startWordIndex];
      if (firstWord === undefined) {
        throw timingError(
          `Caption group in segment "${segment.id}" starts at word ${String(group.startWordIndex)}, which the segment does not have.`,
          { segmentId: segment.id, startWordIndex: group.startWordIndex },
        );
      }
      const startFrame = Math.max(
        secondsToFrame(firstWord.startSeconds, rate, 'ceil'),
        segment.range.start,
      ) as Frame;

      const endFrame = groupEndFrame(segment, ownGroups, index, rate);

      if (endFrame <= startFrame) {
        throw timingError(
          `Caption group in segment "${segment.id}" has an empty on-screen span after frame rounding.`,
          {
            segmentId: segment.id,
            startWordIndex: group.startWordIndex,
            startFrame,
            endFrame,
          },
        );
      }
      timed.push({
        segmentId: group.segmentId,
        startWordIndex: group.startWordIndex,
        wordCount: group.wordCount,
        text: group.text,
        highlights: group.highlights,
        range: frameRange(startFrame, endFrame),
      });
    }
  }
  return timed;
}
