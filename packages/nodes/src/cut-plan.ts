import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CutroomError,
  createClip,
  createTimeline,
  createTrack,
  finding,
  frameRange,
  frameToSeconds,
  secondsToFrame,
  toFrame,
  validateTimeline,
} from '@cutroom/core';
import type { Asset, Finding, Frame, NodeContext, NodeKind, Rate, Timeline } from '@cutroom/core';
import { measureRmsDb, measureSilences, probeMedia, speechSpansFromSilences } from '@cutroom/media';
import type { SilenceSpan } from '@cutroom/media';
import { z } from 'zod';

import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `cut-plan` node kind (task P3.01): phrase edges measured from
 * silence on the raw microphone audio. For every segment it finds the
 * first speech onset and last speech offset inside the segment window,
 * intersects the speech spans with that window, then places `in` at
 * onset minus `handleInSeconds` floored to the frame grid and `out` at
 * offset plus `handleOutSeconds` ceiled (capped at the file end), and
 * writes `timeline.json` plus `cut-report.json` carrying the RMS of
 * the first and last 0.10 s of every segment as edge proof. Handles
 * travel in seconds and are subtracted before the final floor/ceil
 * (finding 3): pre-quantizing them to frames first would move edges
 * by a frame whenever the handle is not a whole frame count.
 *
 * Skip semantics: `skipBeforeFrames` discards speech already sounding
 * at the skip point (a spoken count-in merged into the phrase at the
 * preset noise floor has no later onset, so the plan stops instead of
 * inventing one — PLAN.md section 2, the PAIX7174 stop); the next
 * measured onset after the skip point is the phrase onset. With no
 * skip, a speech span covering the window start is the phrase (its
 * true onset may sit a frame before the declared segment start).
 * `skipAfterFrames` mirrors this for tail blips.
 *
 * Proofing: `expect` seconds ranges (task P3.01) and the compiler's
 * `expectFrames` point span (architecture section 3.3) both gate the
 * measured edges. A miss throws `CR-E3201` with the silence lines
 * in the finding data before any output is written, so the main model
 * decides the edge instead of the node choosing a new rule silently.
 *
 * Manual pins: the settled Siavash story edges cannot all reproduce at
 * the preset single noise floor (PLAN.md: PAIX7174 at -40 dB has no
 * onset after its 1.30 s skip, so the run stops; PXHH0466 at -40 dB
 * measures speech to the file end, not the settled 3.92 s out). The
 * operator's settled decision is recorded per segment as
 * `pinFrames`: a pinned edge replaces the measured edge for that side
 * and is still gated by `expect`/`expectFrames`, so a pin encodes a
 * decided edge instead of silently changing the measurement rule.
 * The plan and the report carry `inPinned`/`outPinned` and a null
 * onset/offset on a pinned side, so a decided edge is never
 * presented as measured speech.
 *
 * Runs past 50 lines in `execute` on purpose, like `ingest` and
 * `proxy`: one dispatch must resolve sources, measure every distinct
 * source once, plan, proof RMS edges, validate the timeline and write
 * two artifacts atomically; splitting the orchestration further would
 * only move the bookkeeping between helpers that share the context.
 */

/**
 * Memory cap for one cut-plan run, in megabytes. The node decodes one
 * audio stream at a time for silence detection and per-edge RMS
 * windows and keeps no frames, so half a gigabyte covers ffmpeg with
 * headroom while staying far under the video nodes' caps.
 */
export const CUT_PLAN_MEMORY_MB = 512;

/**
 * Edge-proof window in seconds: PLAN.md section 2 records cut proof as
 * the RMS level of the first and last 0.10 s of every segment.
 */
export const EDGE_PROOF_WINDOW_SECONDS = 0.1;

/**
 * Finding code thrown when a measured edge falls outside its expected
 * range (or no speech sits in the segment window). Registered in the
 * core registry (P3.01) with its generated docs page.
 */
export const EXPECTED_EDGE_CODE = 'CR-E3201' as const;

/** Version of this node kind; bumped when its output can change. */
const CUT_PLAN_NODE_VERSION = '2' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/** One `[min, max]` pair of seconds bounding an expected edge. */
const ExpectRangeSchema = z.tuple([z.number().nonnegative(), z.number().nonnegative()]);

/**
 * Params of one segment of the `cut-plan` node. `startFrame` and
 * `endFrame` are the compiler's declared search window (the edit
 * segment span in frames); `sourcePath` is this node's resolution of
 * that window to a measurable file, falling back to the node's video
 * input in `execute`. `expect` carries the task's seconds ranges and
 * `expectFrames` the compiler's point span; both gate the result.
 * `setup`, `atempo` and `shots` are accepted from the compiler and
 * carried through untouched: tightening and punch own them later.
 * `pinFrames` records the operator's settled edge per side when the
 * single preset noise floor cannot reproduce it (see the module doc);
 * a pinned edge is still proofed against `expect`/`expectFrames`.
 */
export const CutPlanSegmentParamsSchema = z.strictObject({
  id: z.string().min(1),
  source: z.string().min(1).default('A'),
  sourcePath: z.string().min(1).optional(),
  startFrame: z.number().int().nonnegative().optional(),
  endFrame: z.number().int().nonnegative().optional(),
  skipBeforeFrames: z.number().int().nonnegative().default(0),
  skipAfterFrames: z.number().int().nonnegative().default(0),
  setup: z.boolean().optional(),
  atempo: z.number().positive().optional(),
  expectFrames: z
    .strictObject({
      startFrame: z.number().int().nonnegative(),
      endFrame: z.number().int().nonnegative(),
    })
    .optional(),
  pinFrames: z
    .strictObject({
      inFrame: z.number().int().nonnegative().optional(),
      outFrame: z.number().int().nonnegative().optional(),
    })
    .optional(),
  expect: z
    .strictObject({
      in: ExpectRangeSchema.optional(),
      out: ExpectRangeSchema.optional(),
    })
    .optional(),
  shots: z
    .array(
      z.strictObject({
        startFrame: z.number().int().nonnegative(),
        layout: z.enum(['F', 'S']).optional(),
        zoom: z.number().positive().optional(),
      }),
    )
    .optional(),
});

/**
 * Parsed segment params of the `cut-plan` node.
 */
export type CutPlanSegmentParams = z.infer<typeof CutPlanSegmentParamsSchema>;

/**
 * Cut settings of the `cut-plan` node. The handles and the minimum
 * silence travel in seconds, unchanged from the preset (finding 3):
 * handles are applied before the final frame floor/ceil and the
 * minimum is the `silencedetect` threshold itself, so quantizing
 * either to frames at compile time would change the measured edges.
 * The defaults spell the preset values 0.10 s / 0.20 s / 0.12 s for
 * direct callers. `gap`, `chapterGap`, `joinFadeFrames` and
 * `setupAtempo` are the compiler's full cut object: accepted here so
 * compiled params parse unchanged, and owned by the `tighten` node,
 * not by phrase-edge planning. `highpassHz` is fixed at 100 Hz by the
 * measurement chain (task P3.01), not a preset key, while `silenceDb`
 * and `silenceMinSeconds` come from the preset.
 */
export const CutPlanSettingsSchema = z.strictObject({
  gap: z
    .strictObject({
      minFrames: z.number().int().nonnegative(),
      maxFrames: z.number().int().nonnegative(),
    })
    .optional(),
  chapterGap: z
    .strictObject({
      minFrames: z.number().int().nonnegative(),
      maxFrames: z.number().int().nonnegative(),
    })
    .optional(),
  handleInSeconds: z.number().nonnegative().default(0.1),
  handleOutSeconds: z.number().nonnegative().default(0.2),
  silenceDb: z.number().default(-40),
  silenceMinSeconds: z.number().nonnegative().default(0.12),
  joinFadeFrames: z.number().int().nonnegative().optional(),
  setupAtempo: z.number().positive().optional(),
  highpassHz: z.number().nonnegative().default(100),
});

/**
 * Parsed cut settings of the `cut-plan` node.
 */
export type CutPlanSettings = z.infer<typeof CutPlanSettingsSchema>;

/**
 * Params of the `cut-plan` node kind: the timeline rate (falling back
 * to the node context rate when omitted), every segment to place, and
 * the cut settings. This matches the compiler's v0 `cut-plan` params
 * plus the per-segment `sourcePath` resolution and `expect` ranges.
 */
export const CutPlanParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  // Per-source content hashes run wiring stamps from the hashed
  // source files (fix round, finding 7): the node measures every
  // segment's file, so its cache key must see every source's bytes,
  // not only the first source's wired video input.
  sourceHashes: z.record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  segments: z.array(CutPlanSegmentParamsSchema).min(1),
  cut: CutPlanSettingsSchema.default({
    handleInSeconds: 0.1,
    handleOutSeconds: 0.2,
    silenceDb: -40,
    silenceMinSeconds: 0.12,
    highpassHz: 100,
  }),
});

/**
 * Parsed params of the `cut-plan` node kind.
 */
export type CutPlanParams = z.infer<typeof CutPlanParamsSchema>;

/**
 * The loose segment shape the pure planner accepts: parsed node params
 * satisfy it, and direct callers (tests, P3.08 wiring) may omit the
 * compiler-only fields. Missing skips read as zero frames.
 */
export interface CutPlanSegmentInput {
  /** Segment id, such as `L01`. */
  id: string;
  /** Footage source id the segment cuts from, such as `A`. */
  source: string;
  /** Measurable source file path, when already resolved. */
  sourcePath?: string | undefined;
  /** Declared search-window start frame; defaults to the file head. */
  startFrame?: number | undefined;
  /** Declared search-window end frame; defaults to the file end. */
  endFrame?: number | undefined;
  /** Frames skipped at the window head (count-in); defaults to 0. */
  skipBeforeFrames?: number | undefined;
  /** Frames skipped at the window tail (tail blips); defaults to 0. */
  skipAfterFrames?: number | undefined;
  /** Expected point span in frames, from the compiler. */
  expectFrames?: { startFrame: number; endFrame: number } | undefined;
  /** Expected edge ranges in source seconds, as `[min, max]` pairs. */
  expect?:
    | {
        in?: readonly [number, number] | undefined;
        out?: readonly [number, number] | undefined;
      }
    | undefined;
  /**
   * Operator-settled edges in frames, per side. A side present here
   * replaces the measured edge on that side; the other side is still
   * measured. Used where the single preset noise floor cannot
   * reproduce the settled edge (PAIX7174 in, PXHH0466 out).
   */
  pinFrames?: { inFrame?: number | undefined; outFrame?: number | undefined } | undefined;
}

/**
 * The onset/offset handles of one plan, in seconds: subtracted from
 * the onset and added to the offset before the final frame
 * floor/ceil, so a fractional-frame handle lands exactly (finding 3).
 */
export interface PlanHandles {
  /** Seconds kept before the first onset. */
  handleInSeconds: number;
  /** Seconds kept after the last offset. */
  handleOutSeconds: number;
}

/**
 * One source file's measurement, as the planner consumes it: the file
 * duration, its silence spans and the raw detector lines behind them.
 */
export interface CutSourceMeasurement {
  /** Path of the measured source file. */
  sourcePath: string;
  /** File duration in seconds, from the probe. */
  durationSeconds: number;
  /** Silence spans in seconds, in file order. */
  silences: readonly SilenceSpan[];
  /** `silencedetect` lines from `silence_` onward, carried into findings and the report. */
  silenceLines: readonly string[];
}

/**
 * One planned segment: measured edges in frames (and their seconds at
 * the timeline rate), the onsets and offsets they came from, and the
 * search window that produced them.
 */
export interface PlannedSegment {
  /** Segment id. */
  id: string;
  /** Footage source id. */
  source: string;
  /** Measurable source file path. */
  sourcePath: string;
  /** Final in frame: onset minus handle floored, or the pinned in frame. */
  inFrame: number;
  /** Final out frame: offset plus handle ceiled capped at file end, or the pinned out frame. */
  outFrame: number;
  /** Final in time in seconds at the timeline rate. */
  inSeconds: number;
  /** Final out time in seconds at the timeline rate. */
  outSeconds: number;
  /** Whether the in edge came from an operator pin, not a measurement. */
  inPinned: boolean;
  /** Whether the out edge came from an operator pin, not a measurement. */
  outPinned: boolean;
  /**
   * First qualifying speech onset in seconds, or null when the in
   * edge is pinned (no span is selected for a pinned side, so there
   * is no measured onset to report).
   */
  firstOnsetSeconds: number | null;
  /**
   * Last qualifying speech offset in seconds, or null when the out
   * edge is pinned.
   */
  lastOffsetSeconds: number | null;
  /** Search-window start frame after skips. */
  windowStartFrame: number;
  /** Search-window end frame after skips. */
  windowEndFrame: number;
  /** Skip applied at the window head, in frames. */
  skipBeforeFrames: number;
  /** Skip applied at the window tail, in frames. */
  skipAfterFrames: number;
}

/**
 * Builds the CR-E3201 finding from the core registry entry, exactly
 * like `finding()`: the registry supplies severity, title, hint and
 * the docs path, and per-occurrence overrides replace them.
 *
 * @param overrides - Per-occurrence message, location and data.
 * @returns The finding for this occurrence.
 */
export function cutPlanFinding(overrides: Partial<Omit<Finding, 'code'>> = {}): Finding {
  return finding(EXPECTED_EDGE_CODE, overrides);
}

/**
 * Builds a registered error for one cut-plan failure that is not an
 * expected-range stop.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function cutPlanFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Asserts one planner frame count is a whole, non-negative number.
 *
 * @param value - Frame count to check.
 * @param label - Argument name for the message.
 * @param segmentId - Segment the value belongs to.
 * @throws {CutroomError} CR-E3003 when the value is not usable.
 */
function assertFrameCount(value: number, label: string, segmentId: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw cutPlanFailure(
      'CR-E3003',
      `Segment "${segmentId}" has an invalid ${label}: ${String(value)} frames.`,
      `Pass ${label} as a whole frame number at or above zero.`,
      { segment: segmentId, field: label, value },
    );
  }
}

/**
 * Asserts one planner handle is a finite, non-negative number of
 * seconds (handles travel in seconds, finding 3).
 *
 * @param value - Handle in seconds to check.
 * @param label - Argument name for the message.
 * @param segmentId - Segment the value belongs to.
 * @throws {CutroomError} CR-E3003 when the value is not usable.
 */
function assertHandleSeconds(value: number, label: string, segmentId: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw cutPlanFailure(
      'CR-E3003',
      `Segment "${segmentId}" has an invalid ${label}: ${String(value)} seconds.`,
      `Pass ${label} as a finite number of seconds at or above zero.`,
      { segment: segmentId, field: label, value },
    );
  }
}

/**
 * Validates one expected seconds range before it gates anything.
 *
 * @param range - `[min, max]` seconds, when the segment declares one.
 * @param label - Range name for messages, such as `expect.in`.
 * @param segmentId - Segment the range belongs to.
 * @throws {CutroomError} CR-E3003 when a bound is negative, not finite,
 *   or the range is inverted.
 */
function assertExpectRange(
  range: readonly [number, number] | undefined,
  label: string,
  segmentId: string,
): void {
  if (range === undefined) {
    return;
  }
  const [minimumSeconds, maximumSeconds] = range;
  if (
    !Number.isFinite(minimumSeconds) ||
    !Number.isFinite(maximumSeconds) ||
    minimumSeconds < 0 ||
    maximumSeconds < minimumSeconds
  ) {
    throw cutPlanFailure(
      'CR-E3003',
      `Segment "${segmentId}" has an invalid ${label} range: [${String(minimumSeconds)}, ${String(maximumSeconds)}] seconds.`,
      `Set ${label} to a [min, max] pair of seconds with min at or below max.`,
      { segment: segmentId, field: label, range: [minimumSeconds, maximumSeconds] },
    );
  }
}

/**
 * Builds the CR-E3201 stop for one segment whose measured edges fall
 * outside their expectation (or that has no speech in its window).
 * The silence lines ride in `data` so the operator sees the exact
 * detector evidence the decision needs, per PLAN.md section 2.
 *
 * @param segment - Segment being planned.
 * @param measurement - Measurement of its source file.
 * @param reason - Machine-readable stop reason.
 * @param detail - One sentence naming measured vs expected edges.
 * @param extra - Measured/expected frame detail for the data.
 * @returns The error to throw.
 */
function expectedEdgeFailure(
  segment: CutPlanSegmentInput,
  measurement: CutSourceMeasurement,
  reason: string,
  detail: string,
  extra: Record<string, unknown>,
): CutroomError {
  return new CutroomError(
    cutPlanFinding({
      message: detail,
      location: { file: measurement.sourcePath, node: segment.id },
      data: {
        segment: segment.id,
        source: segment.source,
        sourcePath: measurement.sourcePath,
        reason,
        silenceLines: [...measurement.silenceLines],
        ...extra,
      },
    }),
  );
}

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
 * @throws {CutroomError} CR-E3201 when no speech sits in the window or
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
  // pinned side selects no span at all: PAIX7174 at -40 dB has no onset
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
 * @throws {CutroomError} Whatever {@link planSegmentEdges} throws, plus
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
 * @throws {CutroomError} CR-E1001 when a segment frame is not a whole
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

/**
 * Rounds a seconds value to microseconds for report documents, so
 * float spellings stay byte-stable across runs.
 *
 * @param seconds - Seconds to round.
 * @returns The rounded seconds.
 */
function roundSeconds(seconds: number): number {
  return Number(seconds.toFixed(6));
}

/**
 * Lists the distinct declared `sourcePath`s of cut-plan params, in
 * first-use order: the param-referenced files the executor hashes
 * into the cache key (finding 1), so replacing a measured source at
 * the same path invalidates a stale plan. Pure and defensive (the
 * executor passes unparsed plan params): non-string, empty and
 * duplicate entries drop out. A segment resolved through the wired
 * video input declares no `sourcePath` and is already covered by
 * that input asset's hash.
 *
 * @param params - Unparsed node params, as the executor holds them.
 * @returns The distinct source paths to hash, in first-use order.
 */
export function cutPlanParamFilePaths(params: unknown): string[] {
  if (typeof params !== 'object' || params === null) {
    return [];
  }
  const segments = (params as { segments?: unknown }).segments;
  if (!Array.isArray(segments)) {
    return [];
  }
  const paths: string[] = [];
  for (const segment of segments) {
    if (typeof segment !== 'object' || segment === null) {
      continue;
    }
    const sourcePath = (segment as { sourcePath?: unknown }).sourcePath;
    if (typeof sourcePath === 'string' && sourcePath !== '' && !paths.includes(sourcePath)) {
      paths.push(sourcePath);
    }
  }
  return paths;
}

/**
 * Resolves the measurable file of every segment: its declared
 * `sourcePath` wins, then the node's single video input (the ingest
 * params-over-input precedent), else a CR-E2001 wiring error.
 *
 * @param segments - Parsed segment params.
 * @param videoInputPath - Video input asset path, when wired.
 * @returns Segments with a resolved source path each.
 * @throws {CutroomError} CR-E2001 naming the first unresolved segment.
 */
function resolveSegmentPaths(
  segments: readonly CutPlanSegmentParams[],
  videoInputPath: string | undefined,
): (CutPlanSegmentParams & { sourcePath: string })[] {
  return segments.map((segment) => {
    const sourcePath = segment.sourcePath ?? videoInputPath;
    if (sourcePath === undefined) {
      throw cutPlanFailure(
        'CR-E2001',
        `Segment "${segment.id}" has no source file to measure silence on.`,
        'Declare sourcePath for the segment, or connect a video asset to the video input of the cut-plan node.',
        { segment: segment.id, source: segment.source, reason: 'missing-source' },
      );
    }
    return { ...segment, sourcePath };
  });
}

/**
 * Resolves a probed file duration in seconds for planning. The probed
 * seconds win when present; otherwise `durationFrames` is counted at
 * the source video rate (`probe.frameRate`), never at the timeline
 * rate: converting source-rate frames at the timeline rate would
 * scale the duration by the rate ratio and could invent tail speech
 * past the real file end.
 *
 * @param probe - Probed duration fields of one source file.
 * @param sourcePath - File the probe came from, for the error data.
 * @returns The file duration in seconds (the caller checks it is
 *   finite and positive).
 * @throws {CutroomError} CR-E3002 when seconds are unknown and no
 *   source frame rate exists to convert the frame count with.
 */
export function resolveSourceDurationSeconds(
  probe: {
    durationSeconds: number | null | undefined;
    durationFrames: Frame;
    frameRate: Rate | null | undefined;
  },
  sourcePath: string,
): number {
  if (probe.durationSeconds !== null && probe.durationSeconds !== undefined) {
    return probe.durationSeconds;
  }
  if (probe.frameRate !== null && probe.frameRate !== undefined) {
    return frameToSeconds(probe.durationFrames, probe.frameRate);
  }
  throw cutPlanFailure(
    'CR-E3002',
    `Media file has no usable duration to plan cuts against: ${sourcePath}.`,
    'Check that the file is a complete media file, or re-export it and try again.',
    { path: sourcePath, reason: 'no-duration' },
  );
}

/**
 * Measures one distinct source file: probes its duration and audio
 * presence, then runs the silence measurement with the preset noise
 * floor and minimum duration (converted back to seconds at the
 * timeline rate) behind the fixed 100 Hz highpass.
 *
 * @param sourcePath - File to measure.
 * @param params - Node params carrying rate and cut settings.
 * @param ctx - Node context for signal and findings.
 * @returns The planner measurement plus its report source row.
 * @throws {CutroomError} CR-E3002 when the file has no audio stream or
 *   no usable duration; whatever probing or measuring throws.
 */
async function measureSource(
  sourcePath: string,
  params: CutPlanParams,
  ctx: NodeContext<CutPlanParams>,
): Promise<{ measurement: CutSourceMeasurement; report: CutReport['sources'][number] }> {
  const probe = await probeMedia(sourcePath, { signal: ctx.signal });
  for (const item of probe.findings) {
    ctx.findings.add(item);
  }
  if (probe.audio === null) {
    throw cutPlanFailure(
      'CR-E3002',
      `Media file has no audio stream to measure silence on: ${sourcePath}.`,
      'Check that the file is a complete camera media file with sound, or re-export it and try again.',
      { path: sourcePath, reason: 'no-audio-stream' },
    );
  }
  const durationSeconds = resolveSourceDurationSeconds(probe, sourcePath);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw cutPlanFailure(
      'CR-E3002',
      `Media file has no usable duration to plan cuts against: ${sourcePath}.`,
      'Check that the file is a complete media file, or re-export it and try again.',
      { path: sourcePath, reason: 'no-duration' },
    );
  }
  // The preset minimum reaches `silencedetect` unchanged (finding 3):
  // quantizing 0.12 s to whole frames and back would thin or thicken
  // the detected silences at rates where it is not a whole frame count.
  const silenceMinSeconds = params.cut.silenceMinSeconds;
  const silenceReport = await measureSilences(sourcePath, {
    noiseDb: params.cut.silenceDb,
    minDurationSeconds: silenceMinSeconds,
    highpassHz: params.cut.highpassHz,
    signal: ctx.signal,
  });
  return {
    measurement: {
      sourcePath,
      durationSeconds,
      silences: silenceReport.spans,
      silenceLines: silenceReport.lines,
    },
    report: {
      sourcePath,
      durationSeconds: roundSeconds(durationSeconds),
      noiseDb: silenceReport.noiseDb,
      silenceMinSeconds: roundSeconds(silenceReport.minDurationSeconds),
      highpassHz: silenceReport.highpassHz,
      silences: silenceReport.spans,
      silenceLines: silenceReport.lines,
    },
  };
}

/**
 * Measures the RMS edge proof of one planned segment: the first and
 * last {@link EDGE_PROOF_WINDOW_SECONDS} on the raw audio, clamped to
 * the segment when it is shorter than one window. A silent window
 * reports null (the proof that the handle carries no clipped word),
 * never an invented number.
 *
 * @param segment - Planned segment to proof.
 * @param signal - Cancellation signal for the measurements.
 * @returns The report row for this segment.
 */
async function proofSegmentEdges(
  segment: PlannedSegment,
  signal: AbortSignal,
): Promise<CutReportSegment> {
  const windowSeconds = EDGE_PROOF_WINDOW_SECONDS;
  const firstWindowEnd = Math.min(segment.inSeconds + windowSeconds, segment.outSeconds);
  const lastWindowStart = Math.max(segment.outSeconds - windowSeconds, segment.inSeconds);
  const firstRmsDb = await measureRmsDb(segment.sourcePath, {
    startSeconds: segment.inSeconds,
    endSeconds: firstWindowEnd,
    signal,
  });
  const lastRmsDb = await measureRmsDb(segment.sourcePath, {
    startSeconds: lastWindowStart,
    endSeconds: segment.outSeconds,
    signal,
  });
  return {
    id: segment.id,
    source: segment.source,
    sourcePath: segment.sourcePath,
    inFrame: segment.inFrame,
    outFrame: segment.outFrame,
    inSeconds: roundSeconds(segment.inSeconds),
    outSeconds: roundSeconds(segment.outSeconds),
    inPinned: segment.inPinned,
    outPinned: segment.outPinned,
    firstOnsetSeconds:
      segment.firstOnsetSeconds === null ? null : roundSeconds(segment.firstOnsetSeconds),
    lastOffsetSeconds:
      segment.lastOffsetSeconds === null ? null : roundSeconds(segment.lastOffsetSeconds),
    edgeProof: { windowSeconds, firstRmsDb, lastRmsDb },
  };
}

/**
 * Creates the `cut-plan` node kind.
 *
 * @returns The cut-plan node kind.
 */
export function createCutPlanNode(): NodeKind<
  CutPlanParams,
  { timeline: 'timeline'; report: 'report' }
> {
  return {
    kind: 'cut-plan',
    version: CUT_PLAN_NODE_VERSION,
    params: CutPlanParamsSchema,
    // `gate` is the takes-gate ordering edge (fix round, finding 4):
    // the compiler wires the picks (or alignment) words asset here so
    // no cut work starts before the human gate passes. Direct callers
    // that wire no gate keep working: execute reads only `video`.
    inputs: { video: 'video', gate: 'words' },
    outputs: { timeline: 'timeline', report: 'report' },
    // Contract (fix round): the compiler declares cut-plan video plus
    // gate in, timeline+report out at 512 MB heavy and emits
    // per-segment sourcePath and expect ranges.
    // TODO(#P3.09|lane-b): emit pinFrames from the edit spec; fix when the schema gains a pin field.
    resources: { heavy: true, memoryMb: CUT_PLAN_MEMORY_MB },
    deterministic: true,
    paramFilePaths: cutPlanParamFilePaths,
    async execute(ctx: NodeContext<CutPlanParams>): Promise<Record<'timeline' | 'report', Asset>> {
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      const videoInput = ctx.inputs.video;
      const segments = resolveSegmentPaths(ctx.params.segments, videoInput?.path);

      // Measure each distinct source once, in first-use order, before
      // any planning: an expected-range stop must leave no output
      // behind, and duplicate segments on one file share one pass.
      const measurements = new Map<string, CutSourceMeasurement>();
      const reportSources: CutReport['sources'] = [];
      for (const segment of segments) {
        if (measurements.has(segment.sourcePath)) {
          continue;
        }
        const measured = await measureSource(segment.sourcePath, ctx.params, ctx);
        measurements.set(segment.sourcePath, measured.measurement);
        reportSources.push(measured.report);
      }

      // Planning throws CR-E3201 before anything is written, so a
      // proofing stop never leaves a half-planned run behind (C4).
      const planned = planCutEdges(segments, measurements, rate, {
        handleInSeconds: ctx.params.cut.handleInSeconds,
        handleOutSeconds: ctx.params.cut.handleOutSeconds,
      });
      const reportSegments: CutReportSegment[] = [];
      for (const segment of planned) {
        reportSegments.push(await proofSegmentEdges(segment, ctx.signal));
      }
      const report: CutReport = {
        version: 1,
        rate: { num: rate.num, den: rate.den },
        segments: reportSegments,
        sources: reportSources,
      };
      const timeline = buildCutTimeline(planned, rate);
      for (const item of validateTimeline(timeline)) {
        if (item.severity === 'error') {
          throw new CutroomError(item);
        }
      }

      // Both documents are complete at temp siblings first and only
      // then renamed under ctx.tmpDir, like the other media nodes.
      const timelinePath = join(ctx.tmpDir, 'timeline.json');
      const reportPath = join(ctx.tmpDir, 'cut-report.json');
      const tempTimelinePath = tempSiblingPath(timelinePath);
      const tempReportPath = tempSiblingPath(reportPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await writeFile(tempReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        await writeFile(tempTimelinePath, `${JSON.stringify(timeline, null, 2)}\n`, 'utf8');
        await rename(tempReportPath, reportPath);
        await rename(tempTimelinePath, timelinePath);
      } catch (error) {
        await rm(tempTimelinePath, { force: true }).catch(() => undefined);
        await rm(tempReportPath, { force: true }).catch(() => undefined);
        await rm(timelinePath, { force: true }).catch(() => undefined);
        await rm(reportPath, { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the cut-plan output files: ${reportPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: reportPath },
            data: { outputPath: timelinePath, reportPath },
          }),
          { cause: error },
        );
      }

      // Provenance inputs name the wired video and gate assets when
      // present; params-resolved files (now hashed into `sourceHashes`
      // by run wiring) are already inside the cache key.
      const gateInput = ctx.inputs.gate;
      const producedBy: Asset['producedBy'] = {
        node: 'cut-plan',
        kind: 'cut-plan',
        kindVersion: CUT_PLAN_NODE_VERSION,
        inputs: [
          ...(videoInput === undefined ? [] : [videoInput.key]),
          ...(gateInput === undefined ? [] : [gateInput.key]),
        ],
      };
      let timelineAsset: Asset;
      let reportAsset: Asset;
      try {
        const timelineHash = await hashFileSha256(timelinePath);
        timelineAsset = {
          key: timelineHash.sha256,
          type: 'timeline',
          path: timelinePath,
          sha256: timelineHash.sha256,
          bytes: timelineHash.bytes,
          producedBy,
        };
        const reportHash = await hashFileSha256(reportPath);
        reportAsset = {
          key: reportHash.sha256,
          type: 'report',
          path: reportPath,
          sha256: reportHash.sha256,
          bytes: reportHash.bytes,
          producedBy,
        };
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished cut-plan output: ${reportPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: reportPath },
            data: { outputPath: timelinePath, reportPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Planned ${String(planned.length)} cut segment(s) from ${String(measurements.size)} source file(s).`,
      );
      return { timeline: timelineAsset, report: reportAsset };
    },
  };
}

/**
 * The `cut-plan` node kind: the shared instance planners and
 * executors register.
 */
export const cutPlanNode: NodeKind<CutPlanParams, { timeline: 'timeline'; report: 'report' }> =
  createCutPlanNode();
