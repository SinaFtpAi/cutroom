import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import type { SilenceSpan } from '@cutroom/media';
import { z } from 'zod';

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
export const CUT_PLAN_NODE_VERSION = '2' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
export const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/** One `[min, max]` pair of seconds bounding an expected edge. */
export const ExpectRangeSchema = z.tuple([z.number().nonnegative(), z.number().nonnegative()]);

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
export function cutPlanFailure(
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
export function assertFrameCount(value: number, label: string, segmentId: string): void {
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
export function assertHandleSeconds(value: number, label: string, segmentId: string): void {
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
export function assertExpectRange(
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
export function expectedEdgeFailure(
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
