import {
  createClip,
  createTimeline,
  createTrack,
  frameRange,
  frameToSeconds,
  secondsToFrame,
  toFrame,
} from '@cutwright/core';
import type { Rate, Timeline } from '@cutwright/core';
import { speechSpansFromSilences } from '@cutwright/media';
import type { SilenceSpan } from '@cutwright/media';

import type {
  CutPlanSegmentInput,
  CutSourceMeasurement,
  PlanHandles,
  PlannedSegment,
} from './cut-plan-types.js';
import {
  assertExpectRange,
  assertFrameCount,
  assertHandleSeconds,
  cutPlanFailure,
  expectedEdgeFailure,
} from './cut-plan-types.js';

/**
 * Plans one segment's edges from its source measurement. Pure: no
 * file or process access, so the edge arithmetic (including the
 * settled story values) is pinned by unit tests. Window, skip and
 * expectation semantics are documented on the module.
 *
 * @param segment - Segment spec with window, skips and expectations.
 * @param measurement - Silence measurement of the segment's source.
 * @param rate - Timeline frame rate.
 * @param handles - Onset/offset handles in seconds, applied before
 *   the final frame floor/ceil.
 * @returns The planned segment with its final (measured or pinned) edges.
 * @throws {CutwrightError} CR-E3201 when no speech sits in the window or
 *   a final edge falls outside its expected range or point frames;
 *   CR-E3003 for an invalid window, skip, handle, expect range,
 *   expectFrames span or pin;
 *   CR-E1001 for an invalid rate or duration (from the time helpers).
 */
export function planSegmentEdges(
  segment: CutPlanSegmentInput,
  measurement: CutSourceMeasurement,
  rate: Rate,
  handles: PlanHandles,
): PlannedSegment {
  const skipBeforeFrames = segment.skipBeforeFrames ?? 0;
  const skipAfterFrames = segment.skipAfterFrames ?? 0;
  assertFrameCount(skipBeforeFrames, 'skipBeforeFrames', segment.id);
  assertFrameCount(skipAfterFrames, 'skipAfterFrames', segment.id);
  assertHandleSeconds(handles.handleInSeconds, 'handleInSeconds', segment.id);
  assertHandleSeconds(handles.handleOutSeconds, 'handleOutSeconds', segment.id);
  assertExpectRange(segment.expect?.in, 'expect.in', segment.id);
  assertExpectRange(segment.expect?.out, 'expect.out', segment.id);
  // Direct planner callers can hand in any frame pair, so the point
  // span gets the same whole/non-negative/start-before-end proof as
  // every other frame input instead of a misleading CR-E3201 later.
  if (segment.expectFrames !== undefined) {
    assertFrameCount(segment.expectFrames.startFrame, 'expectFrames.startFrame', segment.id);
    assertFrameCount(segment.expectFrames.endFrame, 'expectFrames.endFrame', segment.id);
    if (segment.expectFrames.startFrame >= segment.expectFrames.endFrame) {
      throw cutPlanFailure(
        'CR-E3003',
        `Segment "${segment.id}" has an invalid expectFrames span: start ${String(segment.expectFrames.startFrame)} frames is not before end ${String(segment.expectFrames.endFrame)} frames.`,
        'Set expectFrames.startFrame below expectFrames.endFrame.',
        {
          segment: segment.id,
          field: 'expectFrames',
          startFrame: segment.expectFrames.startFrame,
          endFrame: segment.expectFrames.endFrame,
        },
      );
    }
  }
  const pinnedInFrame = segment.pinFrames?.inFrame;
  const pinnedOutFrame = segment.pinFrames?.outFrame;
  if (pinnedInFrame !== undefined) {
    assertFrameCount(pinnedInFrame, 'pinFrames.inFrame', segment.id);
  }
  if (pinnedOutFrame !== undefined) {
    assertFrameCount(pinnedOutFrame, 'pinFrames.outFrame', segment.id);
  }

  // The search window is the declared segment span moved by the skips,
  // clamped to the file: handles may reach back before the window, but
  // no edge may leave the file (task P3.01 caps out at the file end).
  const durationCapFrame = Number(secondsToFrame(measurement.durationSeconds, rate, 'floor'));
  const declaredStartFrame = segment.startFrame ?? 0;
  const declaredEndFrame = segment.endFrame ?? durationCapFrame;
  assertFrameCount(declaredStartFrame, 'startFrame', segment.id);
  assertFrameCount(declaredEndFrame, 'endFrame', segment.id);
  const windowStartFrame = declaredStartFrame + skipBeforeFrames;
  const windowEndFrame = Math.min(declaredEndFrame - skipAfterFrames, durationCapFrame);
  if (windowEndFrame <= windowStartFrame) {
    throw cutPlanFailure(
      'CR-E3003',
      `Segment "${segment.id}" has an empty search window: frames ${String(windowStartFrame)} to ${String(windowEndFrame)} after skips.`,
      'Widen the segment span or reduce its skip frames so the window keeps at least one frame.',
      { segment: segment.id, windowStartFrame, windowEndFrame },
    );
  }
  const windowStartSeconds = frameToSeconds(toFrame(windowStartFrame), rate);
  const windowEndSeconds = frameToSeconds(toFrame(windowEndFrame), rate);

  // Pins must stay inside the file, and this is checked before speech
  // selection so an out-of-file pin on a silent window reports the
  // spec error CR-E3003, not a no-speech CR-E3201. A pin that leaves
  // the file is never capped silently.
  if (
    (pinnedInFrame !== undefined && pinnedInFrame > durationCapFrame) ||
    (pinnedOutFrame !== undefined && pinnedOutFrame > durationCapFrame)
  ) {
    throw cutPlanFailure(
      'CR-E3003',
      `Segment "${segment.id}" pins an edge outside the file: in ${String(pinnedInFrame)} / out ${String(pinnedOutFrame)} frames against a ${String(durationCapFrame)}-frame file.`,
      'Pin edges inside the measured file duration.',
      { segment: segment.id, pinnedInFrame, pinnedOutFrame, durationCapFrame },
    );
  }

  // Speech selection: with a skip, only spans that start (head) or end
  // (tail) inside the window count, because speech already sounding at
  // the skip point is the count-in or tail material being skipped. A
  // pinned side selects no span at all: a clip at -40 dB has no onset
  // after its skip (a tail blip would otherwise pose as one), so
  // without the pin this stops as no-speech (the recorded ruling in
  // PLAN.md) instead of inventing an edge. The stricter skip checks
  // above read the original spans; the edges and reported
  // onset/offset then come from the spans intersected with the
  // window (finding 4), so a span sounding through the whole window
  // plans the window, never speech outside it.
  const hasPinnedIn = pinnedInFrame !== undefined;
  const hasPinnedOut = pinnedOutFrame !== undefined;
  const speechSpans = speechSpansFromSilences(measurement.silences, measurement.durationSeconds);
  const firstSpan = hasPinnedIn
    ? undefined
    : speechSpans.find(
        (span) =>
          span.endSeconds > windowStartSeconds &&
          (skipBeforeFrames === 0 || span.startSeconds >= windowStartSeconds),
      );
  const lastSpan = hasPinnedOut
    ? undefined
    : [...speechSpans]
        .reverse()
        .find(
          (span) =>
            span.startSeconds < windowEndSeconds &&
            (skipAfterFrames === 0 || span.endSeconds <= windowEndSeconds),
        );
  const firstOnsetSeconds =
    firstSpan === undefined ? null : Math.max(firstSpan.startSeconds, windowStartSeconds);
  const lastOffsetSeconds =
    lastSpan === undefined ? null : Math.min(lastSpan.endSeconds, windowEndSeconds);
  if (
    (!hasPinnedIn && firstSpan === undefined) ||
    (!hasPinnedOut && lastSpan === undefined) ||
    (!hasPinnedIn &&
      !hasPinnedOut &&
      firstOnsetSeconds !== null &&
      lastOffsetSeconds !== null &&
      firstOnsetSeconds >= lastOffsetSeconds)
  ) {
    throw expectedEdgeFailure(
      segment,
      measurement,
      'no-speech',
      `Segment "${segment.id}" has no speech onset and offset inside its window (frames ${String(windowStartFrame)} to ${String(windowEndFrame)}).`,
      { windowStartFrame, windowEndFrame, skipBeforeFrames, skipAfterFrames },
    );
  }

  // Edge arithmetic: the second handles move the clipped onset/offset
  // first, then the final floor/ceil quantizes once (finding 3), and
  // the out edge caps at the file end. The window fallbacks are
  // unreachable (the stop above guarantees a span for every unpinned
  // side); they only satisfy the types.
  const inFrame =
    pinnedInFrame ??
    (firstOnsetSeconds === null
      ? windowStartFrame
      : Number(
          secondsToFrame(Math.max(0, firstOnsetSeconds - handles.handleInSeconds), rate, 'floor'),
        ));
  const outFrame =
    pinnedOutFrame ??
    (lastOffsetSeconds === null
      ? windowEndFrame
      : Math.min(
          durationCapFrame,
          Number(secondsToFrame(lastOffsetSeconds + handles.handleOutSeconds, rate, 'ceil')),
        ));
  if ((hasPinnedIn || hasPinnedOut) && inFrame >= outFrame) {
    throw cutPlanFailure(
      'CR-E3003',
      `Segment "${segment.id}" planned edges cross: in ${String(inFrame)} frames is not before out ${String(outFrame)} frames.`,
      'Pin the in edge before the out edge.',
      { segment: segment.id, inFrame, outFrame },
    );
  }

  // Proofing: seconds ranges admit any frame inside the converted
  // bounds; the compiler's point span must match exactly, because it
  // records a hand-made edge being proofed against (architecture 3.3).
  if (segment.expectFrames !== undefined) {
    const expected = segment.expectFrames;
    if (inFrame !== expected.startFrame || outFrame !== expected.endFrame) {
      throw expectedEdgeFailure(
        segment,
        measurement,
        'expect-out-of-range',
        `Segment "${segment.id}" measured in ${String(inFrame)} / out ${String(outFrame)} frames, outside its expected ${String(expected.startFrame)} to ${String(expected.endFrame)} frames.`,
        { inFrame, outFrame, expectedFrames: { ...expected } },
      );
    }
  }
  const expectInRange = segment.expect?.in;
  const expectOutRange = segment.expect?.out;
  const rangeViolations: string[] = [];
  if (expectInRange !== undefined) {
    const [minimumSeconds, maximumSeconds] = expectInRange;
    const minimumFrame = Number(secondsToFrame(minimumSeconds, rate, 'ceil'));
    const maximumFrame = Number(secondsToFrame(maximumSeconds, rate, 'floor'));
    if (inFrame < minimumFrame || inFrame > maximumFrame) {
      rangeViolations.push(
        `in ${String(inFrame)} frames is outside [${String(minimumSeconds)}, ${String(maximumSeconds)}] seconds`,
      );
    }
  }
  if (expectOutRange !== undefined) {
    const [minimumSeconds, maximumSeconds] = expectOutRange;
    const minimumFrame = Number(secondsToFrame(minimumSeconds, rate, 'ceil'));
    const maximumFrame = Number(secondsToFrame(maximumSeconds, rate, 'floor'));
    if (outFrame < minimumFrame || outFrame > maximumFrame) {
      rangeViolations.push(
        `out ${String(outFrame)} frames is outside [${String(minimumSeconds)}, ${String(maximumSeconds)}] seconds`,
      );
    }
  }
  if (rangeViolations.length > 0) {
    throw expectedEdgeFailure(
      segment,
      measurement,
      'expect-out-of-range',
      `Segment "${segment.id}" measured outside its expected range: ${rangeViolations.join('; ')}.`,
      {
        inFrame,
        outFrame,
        expectedRangesSeconds: {
          ...(expectInRange !== undefined ? { in: [...expectInRange] } : {}),
          ...(expectOutRange !== undefined ? { out: [...expectOutRange] } : {}),
        },
      },
    );
  }

  return {
    id: segment.id,
    source: segment.source,
    sourcePath: measurement.sourcePath,
    inFrame,
    outFrame,
    inSeconds: frameToSeconds(toFrame(inFrame), rate),
    outSeconds: frameToSeconds(toFrame(outFrame), rate),
    inPinned: hasPinnedIn,
    outPinned: hasPinnedOut,
    // A pinned side selected no span, so its onset/offset is null:
    // the pin time itself must never read as measured speech.
    firstOnsetSeconds,
    lastOffsetSeconds,
    windowStartFrame,
    windowEndFrame,
    skipBeforeFrames,
    skipAfterFrames,
  };
}

/**
 * Plans every segment against its own source measurement, in segment
 * order. Measurements are keyed by the resolved source path the node
 * measured; a segment without a measurement is a caller wiring bug
 * reported as CR-E3003 naming the segment and path.
 *
 * @param segments - Segments to plan, in timeline order.
 * @param measurementsBySourcePath - Measurement per source file path.
 * @param rate - Timeline frame rate.
 * @param handles - Onset/offset handles in frames.
 * @returns The planned segments in input order.
 * @throws {CutwrightError} Whatever {@link planSegmentEdges} throws, plus
 *   CR-E3003 when a segment's source file was never measured.
 */
export function planCutEdges(
  segments: readonly CutPlanSegmentInput[],
  measurementsBySourcePath: ReadonlyMap<string, CutSourceMeasurement>,
  rate: Rate,
  handles: PlanHandles,
): PlannedSegment[] {
  return segments.map((segment) => {
    const sourcePath = segment.sourcePath ?? segment.source;
    const measurement = measurementsBySourcePath.get(sourcePath);
    if (measurement === undefined) {
      throw cutPlanFailure(
        'CR-E3003',
        `Segment "${segment.id}" has no silence measurement for source file ${sourcePath}.`,
        'Measure the segment source file before planning its cut edges.',
        { segment: segment.id, sourcePath },
      );
    }
    return planSegmentEdges(segment, measurement, rate, handles);
  });
}

/**
 * Builds the timeline document for planned segments: one Video track
 * and one Audio track, each holding one clip per segment in order,
 * named by segment id and ranged at the planned source frames.
 *
 * @param segments - Planned segments in timeline order.
 * @param rate - Timeline frame rate.
 * @returns The timeline document the node writes as `timeline.json`.
 * @throws {CutwrightError} CR-E1001 when a segment frame is not a whole
 *   non-negative count (from `toFrame`/`frameRange` validation).
 */
export function buildCutTimeline(segments: readonly PlannedSegment[], rate: Rate): Timeline {
  const clips = segments.map((segment) =>
    createClip(segment.id, frameRange(toFrame(segment.inFrame), toFrame(segment.outFrame)), {
      sourcePath: segment.sourcePath,
    }),
  );
  return createTimeline('cut-plan', rate, [
    createTrack('Video', clips),
    createTrack('Audio', clips, { kind: 'Audio' }),
  ]);
}

/**
 * One segment row of `cut-report.json`: measured edges with their
 * onset/offset evidence and the RMS edge proof.
 */
export interface CutReportSegment {
  /** Segment id. */
  id: string;
  /** Footage source id. */
  source: string;
  /** Measurable source file path. */
  sourcePath: string;
  /** Measured in frame. */
  inFrame: number;
  /** Measured out frame. */
  outFrame: number;
  /** Measured in time in seconds, rounded to microseconds. */
  inSeconds: number;
  /** Measured out time in seconds, rounded to microseconds. */
  outSeconds: number;
  /** Whether the in edge came from an operator pin, not a measurement. */
  inPinned: boolean;
  /** Whether the out edge came from an operator pin, not a measurement. */
  outPinned: boolean;
  /** First speech onset in seconds (microseconds), or null when pinned. */
  firstOnsetSeconds: number | null;
  /** Last speech offset in seconds (microseconds), or null when pinned. */
  lastOffsetSeconds: number | null;
  /** RMS edge proof for this segment. */
  edgeProof: {
    /** Proof window length in seconds. */
    windowSeconds: number;
    /** RMS level in dB of the first window, or null when silent. */
    firstRmsDb: number | null;
    /** RMS level in dB of the last window, or null when silent. */
    lastRmsDb: number | null;
  };
}

/**
 * The `cut-report.json` document: versioned, with the timeline rate,
 * one row per segment in timeline order, and the per-source silence
 * measurements behind the plan. Seconds are rounded to microseconds
 * so the document is byte-stable for identical inputs (C3).
 */
export interface CutReport {
  /** Document version. */
  version: 1;
  /** Timeline frame rate the frames are counted at. */
  rate: Rate;
  /** Segment rows in timeline order. */
  segments: CutReportSegment[];
  /** Per-source measurements in first-use order. */
  sources: {
    /** Measurable source file path. */
    sourcePath: string;
    /** Probed file duration in seconds. */
    durationSeconds: number;
    /** Silence threshold in dB used. */
    noiseDb: number;
    /** Minimum silence duration in seconds used. */
    silenceMinSeconds: number;
    /** Highpass cutoff in Hz used. */
    highpassHz: number;
    /** Silence spans in seconds. */
    silences: SilenceSpan[];
    /** `silencedetect` lines from `silence_` onward (log prefix stripped for determinism). */
    silenceLines: string[];
  }[];
}
