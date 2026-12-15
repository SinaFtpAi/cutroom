import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding, frameToSeconds, secondsToFrame, toFrame } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import {
  EDGE_FLOOR_PERCENTILE,
  EDGE_LEAD_SECONDS,
  EDGE_LEVEL_WINDOW_SECONDS,
  EDGE_OUT_GUARD_SECONDS,
  EDGE_QUIET_ABOVE_FLOOR_DB,
  JOIN_FADE_SECONDS,
  buildJoinFadeFilter,
  measureLevelWindowsDb,
  measureSilences,
  probeMedia,
  run,
  speechSpansFromSilences,
} from '@cutroom/media';
import { z } from 'zod';

import { readMeasuredTimeline, timelineVideoSpans } from './audio-chain.js';
import { resolveSourceDurationSeconds } from './cut-plan.js';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `tighten` node kind (task P4.04, feature F-32): the silence-cut
 * pass over an assembled cut reel, ported from the Studio series kit
 * `build.py audio` step. Every segment is shrunk to its real speech
 * frames measured on the assembled audio, the preset gaps are laid
 * between the speech pieces (the act range inside segments and
 * between acts, the chapter range before a segment a marker in
 * `edit.yaml` opens), and a setup segment may run faster through
 * `atempo`. Word membership follows the shrunk speech times the cut
 * used, never the original ASR midpoints (playbook 2026-10-21), so
 * the word count in equals the word count out for every word inside
 * a segment. Any cut that lands inside an ASR word span is checked
 * at 20 ms level resolution for a loud burst no measured speech
 * claims, and is flagged `CR-W3302` instead of passing silently
 * (the 2026-10-21 sound-burst lesson).
 *
 * Outputs follow the kit step: `voice.wav` (32-bit float PCM, the
 * tightened voice track), `words.json` (the same words on reel
 * times), and `timeline.json` (segments with `f0`, `f1`, `src_in`
 * and mapped shots in output frames) for the camera and base work
 * downstream. The node trims audio only, exactly like the kit step:
 * the picture is rebuilt from the timeline by the base node, so no
 * video stream is decoded here and the kind declares no 4K decoder.
 *
 * The pure planner ({@link planTightenedReel}) owns every frame
 * decision; `execute` only measures, plans, renders the planned
 * pieces and writes the documents, so the gap and word-count
 * properties are pinned without ffmpeg.
 */

/**
 * Memory cap for one tighten run, in megabytes: one audio decode at a
 * time for silence and level measurement plus per-piece trims. The
 * compiler's planned `tighten` entry declares the same 512 MB.
 */
export const TIGHTEN_MEMORY_MB = 512;

/** Finding code for an unclaimed burst at a cut inside a word span (`CR-W3302`, task P4.04). */
export const UNCLAIMED_BURST_CODE = 'CR-W3302' as const;

/** Sample rate of the tightened voice track, shared by every piece intermediate. */
export const TIGHTEN_SAMPLE_RATE_HZ = 48_000;

/** Version of this node kind; bumped when its output can change. */
const TIGHTEN_NODE_VERSION = '1' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/** One `[min, max]` frame pair bounding a preset gap range. */
const GapRangeSchema = z
  .strictObject({
    minFrames: z.number().int().nonnegative(),
    maxFrames: z.number().int().nonnegative(),
  })
  .refine((range) => range.minFrames <= range.maxFrames, {
    error: 'Gap range minimum must not be above its maximum.',
    path: ['minFrames'],
  });

/** One declared camera shot of a segment blueprint, in source frames. */
const TightenShotBlueprintSchema = z.strictObject({
  startFrame: z.number().int().nonnegative(),
  layout: z.enum(['F', 'S', 'P']).optional(),
  zoom: z.number().positive().optional(),
});

/**
 * One segment blueprint entry the compiler (or a direct caller) adds
 * to the measured timeline clips: the setup flag and its tempo, an
 * explicit chapter break before the segment, and its declared shots
 * in source frames. Edges stay with the measured timeline; the
 * blueprint only carries what measurement cannot know.
 */
const TightenSegmentBlueprintSchema = z.strictObject({
  id: z.string().min(1),
  setup: z.boolean().optional(),
  atempo: z.number().positive().optional(),
  chapterBreakBefore: z.boolean().optional(),
  shots: z.array(TightenShotBlueprintSchema).optional(),
});

/**
 * Params of the `tighten` node kind. The gap defaults spell the
 * preset ranges at the preset 30 fps (0.12 to 0.18 s inside acts and
 * 0.3 to 0.4 s at chapter breaks, nearest-frame rounded exactly as
 * the compiler rounds them); the compiler's current v0 tighten
 * params (`gapFrames` plus `joinFadeFrames`) parse unchanged, with
 * the fade frames converted back to seconds at the run rate. The
 * chosen gap at every join is the range minimum: the tightest value
 * the preset allows, so the output gap is in range by construction
 * even after tempo rounding top-ups. `markers` carry the edit's
 * chapter markers in source seconds: a segment whose source span
 * contains a marker opens a chapter.
 */
export const TightenParamsSchema = z.strictObject({
  rate: RateSchema.optional(),
  gapFrames: GapRangeSchema.default({ minFrames: 4, maxFrames: 5 }),
  chapterGapFrames: GapRangeSchema.default({ minFrames: 9, maxFrames: 12 }),
  setupAtempo: z.number().positive().default(1),
  joinFadeSeconds: z.number().nonnegative().optional(),
  joinFadeFrames: z.number().int().nonnegative().optional(),
  silenceDb: z.number().default(-40),
  silenceMinSeconds: z.number().nonnegative().default(0.12),
  edgeLeadSeconds: z.number().nonnegative().default(EDGE_LEAD_SECONDS),
  edgeTailSeconds: z.number().nonnegative().default(EDGE_OUT_GUARD_SECONDS),
  segments: z.array(TightenSegmentBlueprintSchema).default([]),
  markers: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        atSeconds: z.number().nonnegative(),
      }),
    )
    .default([]),
});

/**
 * Parsed params of the `tighten` node kind.
 */
export type TightenParams = z.infer<typeof TightenParamsSchema>;

/**
 * Parsed one blueprint segment of the `tighten` params.
 */
export type TightenSegmentBlueprint = z.infer<typeof TightenSegmentBlueprintSchema>;

/**
 * One `[min, max]` gap range in frames, as the pure planner takes it.
 */
export interface TightenGapRange {
  /** Smallest allowed gap in frames; also the chosen gap at every join. */
  minFrames: number;
  /** Largest allowed gap in frames; the planner refuses a realised gap past it. */
  maxFrames: number;
}

/**
 * One word mapped onto reel seconds, as the pure planner takes it:
 * the executor maps each source word through its timeline clip once,
 * then membership is decided on these reel times.
 */
export interface TightenWordInput {
  /** Spoken word text. */
  text: string;
  /** Word start on the assembled reel timeline in seconds. */
  startSeconds: number;
  /** Word end on the assembled reel timeline in seconds. */
  endSeconds: number;
  /** Word start in its source file in seconds, carried into the output. */
  srcSeconds: number;
}

/**
 * One measured speech span on the assembled reel, in seconds.
 */
export interface TightenSpeechSpan {
  /** Speech start in seconds. */
  startSeconds: number;
  /** Speech end in seconds. */
  endSeconds: number;
}

/**
 * One segment of the pure planner: its span on the assembled reel in
 * frames, its source span (for `src_in` and shot mapping), and the
 * blueprint extras measurement cannot know.
 */
export interface TightenSegmentInput {
  /** Segment id, such as `L01`. */
  id: string;
  /** First frame of the segment on the assembled reel timeline. */
  reelStartFrame: number;
  /** End frame of the segment on the assembled reel (exclusive). */
  reelEndFrame: number;
  /** Source start frame of the segment, for shot mapping. */
  srcStartFrame: number;
  /** Segment start in source seconds, written as `src_in`. */
  srcInSeconds: number;
  /** Segment end in source seconds, written as `src_out`. */
  srcOutSeconds: number;
  /** Whether this is a setup segment (atempo candidate). */
  setup?: boolean | undefined;
  /** Tempo factor for this segment; wins over the setup default. */
  atempo?: number | undefined;
  /** True when a chapter break precedes this segment. */
  chapterBreakBefore?: boolean | undefined;
  /** Declared shots in source frames, mapped onto output frames. */
  shots?:
    | readonly { startFrame: number; layout?: string | undefined; zoom?: number | undefined }[]
    | undefined;
}

/**
 * Options of {@link planTightenedReel}.
 */
export interface TightenPlanInput {
  /** Timeline frame rate every frame count is read at. */
  rate: Rate;
  /** Segments in assembled-reel order; spans must not overlap. */
  segments: readonly TightenSegmentInput[];
  /** Aligned words already mapped onto reel seconds. */
  words: readonly TightenWordInput[];
  /** Measured speech spans on the assembled reel, in seconds. */
  speechSpans: readonly TightenSpeechSpan[];
  /** Gap range inside acts and inside segments. */
  gapFrames: TightenGapRange;
  /** Gap range before a chapter segment; defaults to {@link TightenPlanInput.gapFrames}. */
  chapterGapFrames?: TightenGapRange | undefined;
  /** Tempo for setup segments without their own factor; defaults to 1. */
  setupAtempo?: number | undefined;
  /** Seconds of real silence kept before the first speech; defaults to the kit lead. */
  edgeLeadSeconds?: number | undefined;
  /** Seconds of real silence kept after the last speech; defaults to the kit guard. */
  edgeTailSeconds?: number | undefined;
}

/**
 * One renderable action of a tightened plan, in output order: an
 * audio trim from the assembled reel, or a generated silence piece
 * topping a gap (or a tempo piece edge) up to its chosen length.
 */
export type TightenedAction =
  | {
      kind: 'audio';
      segmentId: string;
      inFrame: number;
      outFrame: number;
      /** Planned output length in frames; a tempo piece is cut to it exactly. */
      outFrames: number;
      tempo: number;
    }
  | { kind: 'silence'; segmentId: string; frames: number };

/**
 * One speech piece of a tightened plan, with its input span on the
 * assembled reel and its output span on the tightened timeline.
 */
export interface TightenedPiece {
  /** Segment the piece belongs to. */
  segmentId: string;
  /** First input frame on the assembled reel. */
  inFrame: number;
  /** End input frame on the assembled reel (exclusive). */
  outFrame: number;
  /** First speech frame inside the piece, on the assembled reel. */
  speechInFrame: number;
  /** End speech frame inside the piece (exclusive). */
  speechOutFrame: number;
  /** First output frame of the piece. */
  outStartFrame: number;
  /** End output frame of the piece (exclusive). */
  outEndFrame: number;
  /** Output frame where the real speech starts. */
  speechOutStartFrame: number;
  /** Output frame where the real speech ends (exclusive). */
  speechOutEndFrame: number;
  /** Tempo factor applied to this piece (1 outside setup segments). */
  tempo: number;
}

/**
 * One word of the tightened plan, on reel times.
 */
export interface TightenedWord {
  /** Spoken word text, unchanged from the input. */
  text: string;
  /** Tightened reel start time in seconds, rounded to microseconds. */
  startSeconds: number;
  /** Tightened reel end time in seconds, rounded to microseconds. */
  endSeconds: number;
  /** Segment the word belongs to by its shrunk speech times. */
  seg: string;
  /** Word start in its source file in seconds. */
  src: number;
}

/**
 * One mapped shot row of `timeline.json`, in output frames.
 */
export interface TightenedShotRow {
  /** First output frame of the shot. */
  f0: number;
  /** End output frame of the shot (exclusive). */
  f1: number;
  /** Declared layout (`F`, `S` or `P`), or null when none was declared. */
  layout: string | null;
  /** Declared zoom, or null when none was declared. */
  zoom: number | null;
}

/**
 * One segment row of `timeline.json` (task P4.04): the tightened
 * span in output frames with its source span, speech length, the
 * gap after it and its mapped shots.
 */
export interface TightenedSegmentRow {
  /** Segment id. */
  id: string;
  /** First output frame of the segment. */
  f0: number;
  /** End output frame (exclusive); the next segment starts here. */
  f1: number;
  /** Segment start in source seconds (`src_in`). */
  src_in: number;
  /** Segment end in source seconds (`src_out`). */
  src_out: number;
  /** Frames from the segment start to its last speech end. */
  speech_frames: number;
  /** Gap frames after this segment's last speech, or null at the end. */
  gap: number | null;
  /** Whether that gap is an act or chapter gap, or null at the end. */
  gap_kind: 'act' | 'chapter' | null;
  /** Tempo factor the segment ran at (1 unless sped up). */
  atempo: number;
  /** Whether the blueprint marked the segment as setup. */
  setup: boolean;
  /** Mapped shots tiling the segment span. */
  shots: TightenedShotRow[];
}

/**
 * One realised silence between consecutive speech pieces.
 */
export interface TightenedGap {
  /** Segment owning the speech before the gap. */
  fromSegmentId: string;
  /** Segment owning the speech after the gap. */
  toSegmentId: string;
  /** Realised gap in output frames. */
  frames: number;
  /** Internal gaps sit inside one segment; act and chapter gaps cross segments. */
  kind: 'internal' | 'act' | 'chapter';
}

/**
 * The result of {@link planTightenedReel}: the renderable actions,
 * the placed pieces, the retimed words and the timeline rows.
 */
export interface TightenPlan {
  /** Audio and silence actions in output order. */
  actions: TightenedAction[];
  /** Speech pieces placed on the output timeline. */
  pieces: TightenedPiece[];
  /** Retimed words in spoken order. */
  words: TightenedWord[];
  /** Segment rows of `timeline.json`, tiling the output. */
  segments: TightenedSegmentRow[];
  /** Realised gaps between consecutive speech pieces. */
  gaps: TightenedGap[];
  /** Total output frames. */
  frames: number;
  /** Total output duration in seconds, rounded to microseconds. */
  totalSeconds: number;
}

/**
 * Builds a registered error for one tighten failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function tightenFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Rounds a seconds value to microseconds so documents stay
 * byte-stable for identical inputs (constitution C3).
 *
 * @param seconds - Seconds to round.
 * @returns The rounded seconds.
 */
function roundSeconds(seconds: number): number {
  return Number(seconds.toFixed(6));
}

/**
 * Converts seconds to a whole frame count at the timeline rate.
 *
 * @param seconds - Seconds to convert.
 * @param rate - Timeline frame rate.
 * @param rounding - How a fractional frame rounds.
 * @returns The frame count as a plain number.
 */
function frameOfSeconds(
  seconds: number,
  rate: Rate,
  rounding: 'floor' | 'ceil' | 'nearest',
): number {
  return Number(secondsToFrame(seconds, rate, rounding));
}

/**
 * Validates one planner gap range from a direct caller.
 *
 * @param range - Range to check.
 * @param label - Range name for messages, such as `gapFrames`.
 * @throws {CutroomError} `CR-E3003` for a non-integer, negative or
 *   inverted range.
 */
function assertGapRange(range: TightenGapRange, label: string): void {
  if (
    !Number.isInteger(range.minFrames) ||
    !Number.isInteger(range.maxFrames) ||
    range.minFrames < 0 ||
    range.maxFrames < range.minFrames
  ) {
    throw tightenFailure(
      'CR-E3003',
      `Tighten ${label} range ${String(range.minFrames)} to ${String(range.maxFrames)} frames is invalid.`,
      `Set ${label} to a whole [min, max] frame pair with min at or below max.`,
      {
        field: label,
        minFrames: range.minFrames,
        maxFrames: range.maxFrames,
        reason: 'gap-range-invalid',
      },
    );
  }
}

/**
 * Resolves the tempo factor of one segment: its own factor wins,
 * then the setup default for setup segments, else 1.
 *
 * @param segment - Segment to resolve.
 * @param setupAtempo - Setup default factor from the params.
 * @returns The factor the segment's pieces run at.
 */
function segmentTempo(segment: TightenSegmentInput, setupAtempo: number): number {
  return segment.atempo ?? (segment.setup === true ? setupAtempo : 1);
}

/**
 * Maps an input-frame offset inside one piece onto output frames:
 * identity at tempo 1, and a proportional (nearest) scale under
 * atempo, so speech boundaries land on deterministic frames.
 *
 * @param offsetFrames - Offset from the piece input start.
 * @param pieceInFrames - Piece input length in frames.
 * @param pieceOutFrames - Piece output length in frames.
 * @returns The output offset in frames.
 */
function mapPieceOffset(
  offsetFrames: number,
  pieceInFrames: number,
  pieceOutFrames: number,
): number {
  if (pieceInFrames <= 0) {
    return 0;
  }
  return Math.round((offsetFrames * pieceOutFrames) / pieceInFrames);
}

/**
 * Plans the tightening of one assembled reel (task P4.04). Pure: no
 * file or process access, so the gap, membership and tempo rules are
 * pinned by unit tests. Each segment keeps only its measured speech
 * pieces, expanded into the real silence around them by the shares
 * of the chosen gap (the range minimum) on each side; a silence
 * top-up piece makes the realised gap exact whenever real silence
 * runs short (segment edges, tempo pieces, which carry no expansion
 * so their gaps stay exact). Words join the segment their shrunk
 * speech (the ASR interval intersected with measured speech) falls
 * in; a word whose ASR span sits over pure silence keeps its ASR
 * interval clamped to its midpoint segment, so no word inside a
 * segment is ever dropped.
 *
 * @param input - Segments, reel-mapped words, speech spans and ranges.
 * @returns The renderable actions, placed pieces, retimed words and rows.
 * @throws {CutroomError} `CR-E3003` for an invalid range, segment
 *   span or tempo, overlapping segments, a segment without measured
 *   speech, or a realised gap the construction failed to keep in range.
 */
export function planTightenedReel(input: TightenPlanInput): TightenPlan {
  const { rate } = input;
  const gapRange = input.gapFrames;
  const chapterRange = input.chapterGapFrames ?? input.gapFrames;
  assertGapRange(gapRange, 'gapFrames');
  assertGapRange(chapterRange, 'chapterGapFrames');
  const setupAtempo = input.setupAtempo ?? 1;
  if (!Number.isFinite(setupAtempo) || setupAtempo <= 0) {
    throw tightenFailure(
      'CR-E3003',
      `Tighten setup tempo ${String(setupAtempo)} is not a positive factor.`,
      'Set setupAtempo to a positive tempo factor such as 1.25.',
      { field: 'setupAtempo', value: setupAtempo, reason: 'tempo-invalid' },
    );
  }
  const leadFrames = frameOfSeconds(input.edgeLeadSeconds ?? EDGE_LEAD_SECONDS, rate, 'nearest');
  const tailFrames = frameOfSeconds(
    input.edgeTailSeconds ?? EDGE_OUT_GUARD_SECONDS,
    rate,
    'nearest',
  );
  if (input.segments.length === 0) {
    throw tightenFailure(
      'CR-E3003',
      'Tighten has no segments to plan.',
      'Wire the measured timeline with at least one named segment, then run again.',
      { reason: 'segments-empty' },
    );
  }
  // Segment spans must be whole, ordered and non-overlapping: the
  // assembled reel is one straight timeline, so a surprise here is a
  // wiring bug the planner refuses instead of guessing around.
  let previousEndFrame = -1;
  for (const segment of input.segments) {
    if (
      !Number.isInteger(segment.reelStartFrame) ||
      !Number.isInteger(segment.reelEndFrame) ||
      segment.reelStartFrame < 0 ||
      segment.reelEndFrame <= segment.reelStartFrame ||
      segment.reelStartFrame < previousEndFrame
    ) {
      throw tightenFailure(
        'CR-E3003',
        `Segment "${segment.id}" has an invalid or overlapping reel span (frames ${String(segment.reelStartFrame)} to ${String(segment.reelEndFrame)}).`,
        'Pass segments in reel order with whole, non-overlapping frame spans.',
        {
          segment: segment.id,
          reelStartFrame: segment.reelStartFrame,
          reelEndFrame: segment.reelEndFrame,
          reason: 'segment-span-invalid',
        },
      );
    }
    previousEndFrame = segment.reelEndFrame;
    const tempo = segmentTempo(segment, setupAtempo);
    if (!Number.isFinite(tempo) || tempo <= 0) {
      throw tightenFailure(
        'CR-E3003',
        `Segment "${segment.id}" has an invalid tempo factor ${String(tempo)}.`,
        'Set the segment atempo to a positive tempo factor such as 1.25.',
        { segment: segment.id, value: tempo, reason: 'tempo-invalid' },
      );
    }
  }

  // Speech pieces per segment: the measured spans intersected with
  // the segment, frame-quantized outward (floor in, ceil out) so a
  // speech onset never falls outside its piece, then merged.
  interface SpeechPiece {
    segment: TightenSegmentInput;
    speechInFrame: number;
    speechOutFrame: number;
    tempo: number;
  }
  const speechPieces: SpeechPiece[] = [];
  for (const segment of input.segments) {
    const tempo = segmentTempo(segment, setupAtempo);
    const pieces: { start: number; end: number }[] = [];
    const segmentStartSeconds = frameToSeconds(toFrame(segment.reelStartFrame), rate);
    const segmentEndSeconds = frameToSeconds(toFrame(segment.reelEndFrame), rate);
    for (const span of input.speechSpans) {
      if (span.endSeconds <= segmentStartSeconds || span.startSeconds >= segmentEndSeconds) {
        continue;
      }
      const startFrame = Math.max(
        segment.reelStartFrame,
        frameOfSeconds(span.startSeconds, rate, 'floor'),
      );
      const endFrame = Math.min(
        segment.reelEndFrame,
        frameOfSeconds(span.endSeconds, rate, 'ceil'),
      );
      if (endFrame > startFrame) {
        pieces.push({ start: startFrame, end: endFrame });
      }
    }
    pieces.sort((first, second) => first.start - second.start);
    const merged: { start: number; end: number }[] = [];
    for (const piece of pieces) {
      const last = merged.at(-1);
      if (last !== undefined && piece.start <= last.end) {
        last.end = Math.max(last.end, piece.end);
      } else {
        merged.push({ ...piece });
      }
    }
    if (merged.length === 0) {
      throw tightenFailure(
        'CR-E3003',
        `Segment "${segment.id}" holds no measured speech on the assembled reel, so it cannot be tightened around any word.`,
        'Check the segment span against the measured silences, or trim the silent segment out of the edit.',
        { segment: segment.id, reason: 'segment-no-speech' },
      );
    }
    for (const piece of merged) {
      speechPieces.push({
        segment,
        speechInFrame: piece.start,
        speechOutFrame: piece.end,
        tempo,
      });
    }
  }

  // Chosen gaps: the range minimum at every join. The first segment
  // keeps the edge lead before its speech; the last keeps the edge
  // tail after it. Shares split each inter-piece gap in half (the
  // earlier piece keeps the smaller half) so the real silence around
  // speech is preserved whenever enough of it exists.
  const gapKinds: TightenedGap['kind'][] = [];
  const chosenGaps: number[] = [];
  const leftShares: number[] = [];
  const rightShares: number[] = [];
  for (let index = 0; index < speechPieces.length; index += 1) {
    const piece = speechPieces[index];
    if (piece === undefined) {
      continue;
    }
    if (index === 0) {
      leftShares.push(leadFrames);
      rightShares.push(0);
      continue;
    }
    const previous = speechPieces[index - 1];
    const isChapter =
      previous !== undefined &&
      previous.segment.id !== piece.segment.id &&
      piece.segment.chapterBreakBefore === true;
    const kind: TightenedGap['kind'] =
      previous?.segment.id === piece.segment.id ? 'internal' : isChapter ? 'chapter' : 'act';
    const chosen = isChapter ? chapterRange.minFrames : gapRange.minFrames;
    gapKinds.push(kind);
    chosenGaps.push(chosen);
    const previousRightShare = Math.floor(chosen / 2);
    rightShares[index - 1] = previousRightShare;
    leftShares.push(chosen - previousRightShare);
  }
  const lastIndex = speechPieces.length - 1;
  if (lastIndex >= 0) {
    rightShares[lastIndex] = tailFrames;
  }

  // Sequential placement: expand each non-tempo piece into its real
  // silence shares, then top up with generated silence so the gap
  // before its speech is exactly the chosen length. Tempo pieces
  // carry no expansion (their shares would scale unevenly), so their
  // gaps are pure top-up and stay exact.
  const actions: TightenedAction[] = [];
  const pieces: TightenedPiece[] = [];
  const gaps: TightenedGap[] = [];
  let cursorFrames = 0;
  let previousSpeechEndOut = 0;
  for (let index = 0; index < speechPieces.length; index += 1) {
    const piece = speechPieces[index];
    if (piece === undefined) {
      continue;
    }
    const previousPiece = index > 0 ? speechPieces[index - 1] : undefined;
    const nextPiece = speechPieces[index + 1];
    const leftShare = leftShares[index] ?? 0;
    const rightShare = rightShares[index] ?? 0;
    let inFrame = piece.speechInFrame;
    let outFrame = piece.speechOutFrame;
    if (piece.tempo === 1) {
      const leftFloor = previousPiece?.speechOutFrame ?? piece.segment.reelStartFrame;
      inFrame = Math.max(piece.segment.reelStartFrame, leftFloor, piece.speechInFrame - leftShare);
      const rightCeil = nextPiece?.speechInFrame ?? piece.segment.reelEndFrame;
      outFrame = Math.min(piece.segment.reelEndFrame, rightCeil, piece.speechOutFrame + rightShare);
    }
    const inFrames = outFrame - inFrame;
    const outFrames =
      piece.tempo === 1 ? inFrames : Math.max(1, Math.floor(inFrames / piece.tempo));
    const speechInOffset = piece.speechInFrame - inFrame;
    const speechOutOffset = piece.speechOutFrame - inFrame;
    const speechStartOutBeforeTopUp =
      cursorFrames + mapPieceOffset(speechInOffset, inFrames, outFrames);
    let topUpFrames = 0;
    if (index === 0) {
      // Head lead: whatever real silence the first expansion could
      // not keep (speech hard against the reel head) is topped up.
      const realisedLead = speechStartOutBeforeTopUp - cursorFrames;
      topUpFrames = Math.max(0, leadFrames - realisedLead);
    } else {
      const chosenGap = chosenGaps[index - 1] ?? gapRange.minFrames;
      const realisedGap = speechStartOutBeforeTopUp - previousSpeechEndOut;
      topUpFrames = chosenGap - realisedGap;
      if (topUpFrames < 0) {
        throw tightenFailure(
          'CR-E3003',
          `Tightened gap before segment "${piece.segment.id}" speech would exceed the chosen ${String(chosenGap)} frames.`,
          'Report this internal gap overflow with the segment spans so the shares can be rebalanced.',
          { segment: piece.segment.id, chosenGap, realisedGap, reason: 'gap-overflow' },
        );
      }
    }
    if (topUpFrames > 0) {
      actions.push({ kind: 'silence', segmentId: piece.segment.id, frames: topUpFrames });
      cursorFrames += topUpFrames;
    }
    const outStartFrame = cursorFrames;
    const speechOutStartFrame = outStartFrame + mapPieceOffset(speechInOffset, inFrames, outFrames);
    const speechOutEndFrame = outStartFrame + mapPieceOffset(speechOutOffset, inFrames, outFrames);
    if (index > 0 && previousPiece !== undefined) {
      const gap: TightenedGap = {
        fromSegmentId: previousPiece.segment.id,
        toSegmentId: piece.segment.id,
        frames: speechOutStartFrame - previousSpeechEndOut,
        kind: gapKinds[index - 1] ?? 'act',
      };
      const range = gap.kind === 'chapter' ? chapterRange : gapRange;
      if (gap.frames < range.minFrames || gap.frames > range.maxFrames) {
        throw tightenFailure(
          'CR-E3003',
          `Tightened ${gap.kind} gap of ${String(gap.frames)} frames before segment "${piece.segment.id}" falls outside its preset range ${String(range.minFrames)} to ${String(range.maxFrames)} frames.`,
          'Adjust the preset gap range or the segment spans so the realised gap can sit inside it.',
          { segment: piece.segment.id, gap, reason: 'gap-out-of-range' },
        );
      }
      gaps.push(gap);
    }
    actions.push({
      kind: 'audio',
      segmentId: piece.segment.id,
      inFrame,
      outFrame,
      outFrames,
      tempo: piece.tempo,
    });
    cursorFrames = outStartFrame + outFrames;
    previousSpeechEndOut = speechOutEndFrame;
    pieces.push({
      segmentId: piece.segment.id,
      inFrame,
      outFrame,
      speechInFrame: piece.speechInFrame,
      speechOutFrame: piece.speechOutFrame,
      outStartFrame,
      outEndFrame: outStartFrame + outFrames,
      speechOutStartFrame,
      speechOutEndFrame,
      tempo: piece.tempo,
    });
  }
  // Tail: a tempo piece kept no real tail silence, so the guard is
  // generated; a tempo-1 piece already carries its real share (a
  // short share at the reel end is topped up the same way).
  const lastPiece = pieces.at(-1);
  if (lastPiece !== undefined) {
    const realisedTail = lastPiece.outEndFrame - lastPiece.speechOutEndFrame;
    const tailTopUp = tailFrames - realisedTail;
    if (tailTopUp > 0) {
      actions.push({ kind: 'silence', segmentId: lastPiece.segmentId, frames: tailTopUp });
      cursorFrames += tailTopUp;
    }
  }
  const totalFrames = cursorFrames;

  // Frame mapping for points that fall outside every kept piece
  // (fallback words over removed silence, declared shots): piecewise
  // through the owning piece, clamped at the neighbouring speech
  // edges so the mapping never runs backwards.
  const mapOutputFrame = (frame: number, segmentId: string): number => {
    const segmentPieces = pieces.filter((piece) => piece.segmentId === segmentId);
    const first = segmentPieces[0];
    if (first === undefined) {
      return segmentPieces.length === 0 ? frame : 0;
    }
    for (const piece of segmentPieces) {
      if (frame >= piece.inFrame && frame < piece.outFrame) {
        return (
          piece.outStartFrame +
          mapPieceOffset(
            frame - piece.inFrame,
            piece.outFrame - piece.inFrame,
            piece.outEndFrame - piece.outStartFrame,
          )
        );
      }
    }
    if (frame < first.inFrame) {
      const mapped =
        first.outStartFrame +
        mapPieceOffset(
          frame - first.inFrame,
          first.outFrame - first.inFrame,
          first.outEndFrame - first.outStartFrame,
        );
      return Math.max(first.outStartFrame, Math.min(mapped, first.speechOutStartFrame));
    }
    for (let index = 1; index < segmentPieces.length; index += 1) {
      const piece = segmentPieces[index];
      const previous = segmentPieces[index - 1];
      if (piece === undefined || previous === undefined) {
        continue;
      }
      if (frame >= previous.outFrame && frame < piece.inFrame) {
        const mapped =
          previous.outStartFrame +
          mapPieceOffset(
            frame - previous.inFrame,
            previous.outFrame - previous.inFrame,
            previous.outEndFrame - previous.outStartFrame,
          );
        return Math.max(previous.speechOutEndFrame, Math.min(mapped, piece.speechOutStartFrame));
      }
    }
    const last = segmentPieces.at(-1);
    if (last !== undefined && frame >= last.outFrame) {
      const mapped =
        last.outStartFrame +
        mapPieceOffset(
          frame - last.inFrame,
          last.outFrame - last.inFrame,
          last.outEndFrame - last.outStartFrame,
        );
      // Clamp to the last piece end as the before-first branch clamps
      // to its speech start and the between-pieces branch clamps on
      // both sides: a fallback word over the trailing silence must
      // never extrapolate past the segment (and total) output end.
      return Math.min(last.outEndFrame, Math.max(mapped, last.speechOutEndFrame));
    }
    return first.speechOutStartFrame;
  };

  const segmentAtSeconds = (seconds: number): TightenSegmentInput | undefined => {
    for (const segment of input.segments) {
      const startSeconds = frameToSeconds(toFrame(segment.reelStartFrame), rate);
      const endSeconds = frameToSeconds(toFrame(segment.reelEndFrame), rate);
      if (seconds >= startSeconds && seconds < endSeconds) {
        return segment;
      }
    }
    return undefined;
  };

  // Words: membership by shrunk times. A word whose ASR span holds
  // measured speech joins the segment holding its first shrunk
  // frame; a word over pure silence falls back to its midpoint
  // segment with the ASR interval clamped inside it. Either way a
  // word inside a segment survives exactly once.
  interface PlacedWord extends TightenedWord {
    order: number;
  }
  const placedWords: PlacedWord[] = [];
  input.words.forEach((word, order) => {
    if (
      !Number.isFinite(word.startSeconds) ||
      !Number.isFinite(word.endSeconds) ||
      word.startSeconds < 0 ||
      word.endSeconds < word.startSeconds
    ) {
      throw tightenFailure(
        'CR-E3003',
        `Word "${word.text}" has invalid reel times ${String(word.startSeconds)} to ${String(word.endSeconds)} seconds.`,
        'Pass aligned words with a start at or after zero and an end at or after the start.',
        { word: word.text, reason: 'word-times-invalid' },
      );
    }
    const shrunk: { start: number; end: number }[] = [];
    for (const span of input.speechSpans) {
      const start = Math.max(word.startSeconds, span.startSeconds);
      const end = Math.min(word.endSeconds, span.endSeconds);
      if (end > start) {
        shrunk.push({ start, end });
      }
    }
    let host: TightenSegmentInput | undefined;
    let startSeconds: number;
    let endSeconds: number;
    if (shrunk.length > 0) {
      const firstShrunk = shrunk[0];
      startSeconds = firstShrunk?.start ?? word.startSeconds;
      endSeconds = shrunk.at(-1)?.end ?? word.endSeconds;
      host = segmentAtSeconds(startSeconds);
    } else {
      host = segmentAtSeconds((word.startSeconds + word.endSeconds) / 2);
      if (host !== undefined) {
        const segmentStartSeconds = frameToSeconds(toFrame(host.reelStartFrame), rate);
        const segmentEndSeconds = frameToSeconds(toFrame(host.reelEndFrame), rate);
        startSeconds = Math.max(word.startSeconds, segmentStartSeconds);
        endSeconds = Math.min(word.endSeconds, segmentEndSeconds);
      } else {
        startSeconds = word.startSeconds;
        endSeconds = word.endSeconds;
      }
    }
    if (host === undefined) {
      // Outside every segment span: the word was trimmed away with
      // its source material, so it is not part of the reel at all.
      return;
    }
    const startFrame = frameOfSeconds(startSeconds, rate, 'floor');
    const endFrame = Math.max(startFrame, frameOfSeconds(endSeconds, rate, 'ceil'));
    const outStartFrame = mapOutputFrame(startFrame, host.id);
    const outEndFrame = Math.max(outStartFrame, mapOutputFrame(endFrame, host.id));
    placedWords.push({
      text: word.text,
      startSeconds: roundSeconds(frameToSeconds(toFrame(outStartFrame), rate)),
      endSeconds: roundSeconds(frameToSeconds(toFrame(outEndFrame), rate)),
      seg: host.id,
      src: roundSeconds(word.srcSeconds),
      order,
    });
  });
  placedWords.sort((first, second) =>
    first.startSeconds === second.startSeconds
      ? first.order - second.order
      : first.startSeconds - second.startSeconds,
  );
  const wordsOut: TightenedWord[] = placedWords.map((word) => ({
    text: word.text,
    startSeconds: word.startSeconds,
    endSeconds: word.endSeconds,
    seg: word.seg,
    src: word.src,
  }));

  // Segment rows: spans tile the output from the first action of
  // each segment (its lead top-up included) to the next segment.
  const firstActionFrameBySegment = new Map<string, number>();
  {
    let actionCursor = 0;
    for (const action of actions) {
      if (!firstActionFrameBySegment.has(action.segmentId)) {
        firstActionFrameBySegment.set(action.segmentId, actionCursor);
      }
      actionCursor +=
        action.kind === 'silence'
          ? action.frames
          : action.tempo === 1
            ? action.outFrame - action.inFrame
            : Math.max(1, Math.floor((action.outFrame - action.inFrame) / action.tempo));
    }
  }
  const segmentRows: TightenedSegmentRow[] = input.segments.map((segment, segmentIndex) => {
    const nextSegment = input.segments[segmentIndex + 1];
    const f0 = firstActionFrameBySegment.get(segment.id) ?? 0;
    const f1 =
      nextSegment === undefined
        ? totalFrames
        : (firstActionFrameBySegment.get(nextSegment.id) ?? totalFrames);
    const segmentPieces = pieces.filter((piece) => piece.segmentId === segment.id);
    const lastSpeechEnd = segmentPieces.at(-1)?.speechOutEndFrame ?? f0;
    const nextFirstSpeech =
      nextSegment === undefined
        ? undefined
        : pieces.find((piece) => piece.segmentId === nextSegment.id)?.speechOutStartFrame;
    const gap =
      nextSegment === undefined || nextFirstSpeech === undefined
        ? null
        : nextFirstSpeech - lastSpeechEnd;
    const declaredShots = [...(segment.shots ?? [])].sort(
      (first, second) => first.startFrame - second.startFrame,
    );
    const mappedShots: TightenedShotRow[] = [];
    for (const shot of declaredShots) {
      const reelFrame = segment.reelStartFrame + (shot.startFrame - segment.srcStartFrame);
      if (reelFrame < segment.reelStartFrame || reelFrame > segment.reelEndFrame) {
        continue;
      }
      const shotF0 = Math.max(f0, Math.min(mapOutputFrame(reelFrame, segment.id), f1));
      mappedShots.push({
        f0: shotF0,
        f1,
        layout: shot.layout ?? null,
        zoom: shot.zoom ?? null,
      });
    }
    const tiledShots: TightenedShotRow[] = [];
    for (const [shotIndex, shot] of mappedShots.entries()) {
      const nextShot = mappedShots[shotIndex + 1];
      const row = { ...shot, f1: nextShot === undefined ? f1 : Math.max(shot.f0, nextShot.f0) };
      if (row.f1 > row.f0 || (tiledShots.length === 0 && row.f1 >= row.f0)) {
        if (tiledShots.length === 0 || row.f0 > (tiledShots.at(-1)?.f0 ?? -1)) {
          tiledShots.push(row);
        }
      }
    }
    if (tiledShots.length === 0) {
      tiledShots.push({ f0, f1, layout: null, zoom: null });
    } else {
      const firstShot = tiledShots[0];
      if (firstShot !== undefined && firstShot.f0 > f0) {
        tiledShots[0] = { ...firstShot, f0 };
      }
    }
    return {
      id: segment.id,
      f0,
      f1,
      src_in: roundSeconds(segment.srcInSeconds),
      src_out: roundSeconds(segment.srcOutSeconds),
      speech_frames: Math.max(0, lastSpeechEnd - f0),
      gap,
      gap_kind:
        nextSegment === undefined
          ? null
          : nextSegment.chapterBreakBefore === true
            ? 'chapter'
            : 'act',
      atempo: segmentTempo(segment, setupAtempo),
      setup: segment.setup === true,
      shots: tiledShots,
    };
  });

  return {
    actions,
    pieces,
    words: wordsOut,
    segments: segmentRows,
    gaps,
    frames: totalFrames,
    totalSeconds: roundSeconds(frameToSeconds(toFrame(totalFrames), rate)),
  };
}

/**
 * One cut boundary to burst-check: a piece edge on the assembled
 * reel, in seconds.
 */
export interface TightenCutBoundary {
  /** Segment owning the piece. */
  segmentId: string;
  /** Which piece edge the cut is. */
  side: 'in' | 'out';
  /** Edge time on the assembled reel in seconds. */
  seconds: number;
}

/**
 * One unclaimed burst found by {@link findUnclaimedBursts}.
 */
export interface TightenedBurst {
  /** Segment owning the cut. */
  segmentId: string;
  /** Which piece edge the cut is. */
  side: 'in' | 'out';
  /** Edge time in seconds. */
  seconds: number;
  /** Loudest unclaimed window level around the cut, in dB. */
  levelDb: number;
  /** ASR word whose span holds the cut. */
  wordText: string;
}

/**
 * Options for {@link findUnclaimedBursts}.
 */
export interface FindUnclaimedBurstsOptions {
  /** Piece edges on the assembled reel to check. */
  boundaries: readonly TightenCutBoundary[];
  /** ASR words on reel seconds. */
  words: readonly { text: string; startSeconds: number; endSeconds: number }[];
  /** Measured speech spans on the reel, in seconds. */
  speechSpans: readonly TightenSpeechSpan[];
  /** Whole-reel 20 ms RMS levels in dB (null for a silent window). */
  levelWindowsDb: readonly (number | null)[];
  /** Length of one level window in seconds; defaults to the kit window. */
  levelWindowSeconds?: number | undefined;
}

/**
 * Room-floor percentile of level windows, kit resolution: the 8th
 * percentile with digital silence at -180 dB (the kit adds a 1e-9
 * epsilon before the log). The percentile helper itself stays local
 * because `edges.ts` does not export its floor.
 *
 * @param levelsDb - Window levels in dB, null for silence.
 * @returns The floor level in dB, or null when no window measures.
 */
function levelFloorDb(levelsDb: readonly (number | null)[]): number | null {
  if (levelsDb.length === 0) {
    return null;
  }
  const sorted = levelsDb.map((level) => level ?? -180).sort((first, second) => first - second);
  const index = Math.max(
    0,
    Math.min(sorted.length - 1, Math.ceil((EDGE_FLOOR_PERCENTILE / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? null;
}

/**
 * Finds unclaimed bursts around tighten cuts (task P4.04): a loud
 * 20 ms window (above the room floor plus the kit quiet offset)
 * whose span overlaps no measured speech, sitting within one window
 * of a piece edge that falls strictly inside an ASR word span
 * (1 ms tolerance). One burst is reported per cut, named by its
 * loudest unclaimed window, so a breath or click the aligner never
 * claimed is warned about instead of being kept or cut silently.
 *
 * @param options - Boundaries, words, speech spans and level windows.
 * @returns The bursts, in boundary order.
 */
export function findUnclaimedBursts(options: FindUnclaimedBurstsOptions): TightenedBurst[] {
  const windowSeconds = options.levelWindowSeconds ?? EDGE_LEVEL_WINDOW_SECONDS;
  const floorDb = levelFloorDb(options.levelWindowsDb);
  if (floorDb === null || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    return [];
  }
  const quietLineDb = floorDb + EDGE_QUIET_ABOVE_FLOOR_DB;
  const bursts: TightenedBurst[] = [];
  for (const boundary of options.boundaries) {
    const word = options.words.find(
      (candidate) =>
        boundary.seconds > candidate.startSeconds + 0.001 &&
        boundary.seconds < candidate.endSeconds - 0.001,
    );
    if (word === undefined) {
      continue;
    }
    const firstIndex = Math.max(0, Math.floor((boundary.seconds - windowSeconds) / windowSeconds));
    const lastIndex = Math.min(
      options.levelWindowsDb.length - 1,
      Math.floor((boundary.seconds + windowSeconds) / windowSeconds),
    );
    let loudestDb: number | null = null;
    for (let windowIndex = firstIndex; windowIndex <= lastIndex; windowIndex += 1) {
      const levelDb = options.levelWindowsDb[windowIndex] ?? null;
      if (levelDb === null || levelDb <= quietLineDb) {
        continue;
      }
      const windowStart = windowIndex * windowSeconds;
      const windowEnd = windowStart + windowSeconds;
      const claimed = options.speechSpans.some(
        (span) => span.startSeconds < windowEnd && span.endSeconds > windowStart,
      );
      if (!claimed && (loudestDb === null || levelDb > loudestDb)) {
        loudestDb = levelDb;
      }
    }
    if (loudestDb !== null) {
      bursts.push({
        segmentId: boundary.segmentId,
        side: boundary.side,
        seconds: roundSeconds(boundary.seconds),
        levelDb: loudestDb,
        wordText: word.text,
      });
    }
  }
  return bursts;
}

/**
 * Builds the ffmpeg `atempo` filter chain for one tempo factor:
 * empty at 1, else factors of at most 2 (older ffmpeg builds accept
 * only 0.5 to 2.0 per filter) multiplied back to the factor.
 *
 * @param tempo - Tempo factor to spell (above 1 speeds up).
 * @returns The comma-joined filter text, or empty at tempo 1.
 * @throws {CutroomError} `CR-E3003` for a non-positive or non-finite factor.
 */
export function buildTightenAtempoChain(tempo: number): string {
  if (!Number.isFinite(tempo) || tempo <= 0) {
    throw tightenFailure(
      'CR-E3003',
      `Tighten piece tempo factor ${String(tempo)} is not usable.`,
      'Set the tempo factor to a positive number such as 1.25.',
      { field: 'atempo', value: tempo, reason: 'tempo-invalid' },
    );
  }
  if (tempo === 1) {
    return '';
  }
  const factors: number[] = [];
  let remaining = tempo;
  while (remaining > 2) {
    factors.push(2);
    remaining /= 2;
  }
  while (remaining < 0.5) {
    factors.push(0.5);
    remaining /= 0.5;
  }
  factors.push(remaining);
  return factors.map((factor) => `atempo=${String(Number(factor.toFixed(6)))}`).join(',');
}

/**
 * Options for {@link buildTightenPieceArgs}.
 */
export interface BuildTightenPieceArgsOptions {
  /** Assembled reel file to trim from. */
  inputPath: string;
  /** Output WAV intermediate path. */
  outputPath: string;
  /** First frame of the piece on the assembled reel. */
  inFrame: number;
  /** End frame of the piece (exclusive). */
  outFrame: number;
  /**
   * Planned output length in timeline frames. A tempo piece is padded
   * or trimmed to exactly this many samples after `atempo`, because
   * the planner floors the shrunk length and `atempo` rounds its own
   * output, so either would drift the voice against the timeline.
   */
  outFrames: number;
  /** Tempo factor for this piece; 1 keeps the original speed. */
  tempo: number;
  /** Join fade at both piece ends in seconds; 0 fades nothing. */
  fadeSeconds: number;
  /** Timeline rate the piece frames are counted at. */
  rate: Rate;
}

/**
 * Builds the ffmpeg arguments trimming one tightened piece as a WAV
 * intermediate: resampled to the shared 48 kHz mono first, then
 * trimmed on exact sample boundaries derived from the frame span,
 * tempo shifted and cut to the planned output length to the sample,
 * and join-faded, so the concat later splices whole
 * samples (the cut-reel audio form). Pure string building, so the
 * graph shape is testable without spawning ffmpeg.
 *
 * @param options - Input, output, frame span, tempo, fade and rate.
 * @returns The ffmpeg argument list.
 */
export function buildTightenPieceArgs(options: BuildTightenPieceArgsOptions): string[] {
  const startSample = Math.round(
    (options.inFrame * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
  );
  const endSample = Math.round(
    (options.outFrame * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
  );
  const tempoChain = buildTightenAtempoChain(options.tempo);
  // A tempo-1 piece is a straight sample trim, so its length is the
  // trimmed span. A tempo piece is forced to its planned sample count
  // (apad fills a short atempo tail with silence, atrim drops a long
  // one), so every later piece keeps its planned timeline position.
  const outputSamples =
    tempoChain === ''
      ? endSample - startSample
      : Math.round(
          (options.outFrames * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
        );
  const lengthFilter =
    tempoChain === '' ? [] : [tempoChain, `apad,atrim=end_sample=${String(outputSamples)}`];
  const fadeFilter = buildJoinFadeFilter(
    outputSamples / TIGHTEN_SAMPLE_RATE_HZ,
    options.fadeSeconds,
  );
  const audioFilter = [
    `aresample=${String(TIGHTEN_SAMPLE_RATE_HZ)}`,
    `atrim=start_sample=${String(startSample)}:end_sample=${String(endSample)}`,
    'asetpts=N/SR/TB',
    ...lengthFilter,
    ...(fadeFilter === '' ? [] : [fadeFilter]),
  ].join(',');
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe',
    '-threads',
    '2',
    '-i',
    options.inputPath,
    '-vn',
    '-af',
    audioFilter,
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(TIGHTEN_SAMPLE_RATE_HZ),
    '-ac',
    '1',
    options.outputPath,
  ];
}

/**
 * Options for {@link buildTightenSilenceArgs}.
 */
export interface BuildTightenSilenceArgsOptions {
  /** Output WAV intermediate path. */
  outputPath: string;
  /** Silence length in output frames. */
  frames: number;
  /** Timeline rate the frames are counted at. */
  rate: Rate;
}

/**
 * Builds the ffmpeg arguments generating one generated-silence WAV
 * intermediate of an exact frame count (digital silence at the
 * shared 48 kHz mono form, trimmed on the sample boundary), for
 * gap top-ups where real room tone ran short. Pure string building.
 *
 * @param options - Output path, frame count and rate.
 * @returns The ffmpeg argument list.
 */
export function buildTightenSilenceArgs(options: BuildTightenSilenceArgsOptions): string[] {
  const samples = Math.round(
    (options.frames * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
  );
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `anullsrc=channel_layout=mono:sample_rate=${String(TIGHTEN_SAMPLE_RATE_HZ)}`,
    '-af',
    `atrim=end_sample=${String(samples)},asetpts=N/SR/TB`,
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(TIGHTEN_SAMPLE_RATE_HZ),
    '-ac',
    '1',
    options.outputPath,
  ];
}

/** One aligned word of a source `words.json`, as the align node writes it. */
const TightenWordSchema = z
  .object({
    text: z.string().min(1),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
  })
  .refine((word) => word.end >= word.start, {
    error: 'Aligned word end must not be before its start.',
    path: ['end'],
  });

/** The aligned-words document shape the executor reads (sorted by start). */
const TightenWordsDocumentSchema = z.object({ words: z.array(TightenWordSchema) }).refine(
  (document) =>
    document.words.every((word, index) => {
      const previousWord = document.words[index - 1];
      return previousWord === undefined || word.start >= previousWord.start;
    }),
  { error: 'Aligned words must be sorted by start time.', path: ['words'] },
);

/**
 * Creates the `tighten` node kind.
 *
 * @returns The tighten node kind.
 */
export function createTightenNode(): NodeKind<
  TightenParams,
  { voice: 'audio'; words: 'words'; timeline: 'timeline' }
> {
  return {
    kind: 'tighten',
    version: TIGHTEN_NODE_VERSION,
    params: TightenParamsSchema,
    inputs: { video: 'video', timeline: 'timeline', words: 'words' },
    outputs: { voice: 'audio', words: 'words', timeline: 'timeline' },
    // One audio decode at a time for measurement and piece trims; no
    // picture is decoded, so no 4K decoder is declared (C9).
    resources: { heavy: true, memoryMb: TIGHTEN_MEMORY_MB },
    deterministic: true,
    async execute(
      ctx: NodeContext<TightenParams>,
    ): Promise<Record<'voice' | 'words' | 'timeline', Asset>> {
      // Input wiring is checked before any probing, cheapest refusal
      // first (constitution C4): words, then timeline, then video.
      const wordsInput = ctx.inputs.words;
      if (wordsInput === undefined) {
        throw tightenFailure(
          'CR-E2001',
          'The tighten node has no words input.',
          'Connect the aligned words asset to the words input of the tighten node.',
          { reason: 'missing-input', input: 'words' },
        );
      }
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw tightenFailure(
          'CR-E2001',
          'The tighten node has no timeline input.',
          'Connect the measured cut-plan timeline asset to the timeline input of the tighten node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const videoInput = ctx.inputs.video;
      if (videoInput === undefined) {
        throw tightenFailure(
          'CR-E2001',
          'The tighten node has no video input.',
          'Connect the assembled cut-reel video asset to the video input of the tighten node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;

      const probe = await probeMedia(videoInput.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.audio === null) {
        throw tightenFailure(
          'CR-E3002',
          `Media file has no audio stream to tighten: ${videoInput.path}.`,
          'Check that the assembled reel is a complete media file with sound, or re-export it and try again.',
          { path: videoInput.path, reason: 'no-audio-stream' },
        );
      }
      if (
        probe.video !== null &&
        probe.frameRate !== null &&
        probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den
      ) {
        throw tightenFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${videoInput.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the assembled reel at the timeline frame rate, or set the timeline rate to the reel frame rate.',
          {
            path: videoInput.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }
      // The probed duration in seconds is the speech-span horizon;
      // frame-count fallback converts at the source rate, never the
      // timeline rate (the cut-plan precedent).
      const durationSeconds = resolveSourceDurationSeconds(probe, videoInput.path);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        throw tightenFailure(
          'CR-E3002',
          `Media file has no usable duration to tighten against: ${videoInput.path}.`,
          'Check that the assembled reel is a complete media file, or re-export it and try again.',
          { path: videoInput.path, reason: 'no-duration' },
        );
      }

      // Measured timeline clips are authoritative for the assembled
      // spans; they must tile the reel from frame 0 with named
      // sources, or the planner would tighten guessed edges.
      const timeline = await readMeasuredTimeline(timelineInput.path);
      if (timeline.rate.num * rate.den !== rate.num * timeline.rate.den) {
        throw tightenFailure(
          'CR-E3003',
          `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
          { reason: 'timeline-rate-mismatch', timelineRate: timeline.rate, expectedRate: rate },
        );
      }
      const spans = timelineVideoSpans(timeline);
      interface ClipFacts {
        id: string;
        reelStartFrame: number;
        reelEndFrame: number;
        srcStartFrame: number;
        srcEndFrame: number;
        sourcePath: string;
      }
      const clips: ClipFacts[] = [];
      let expectedStartFrame = 0;
      for (const span of spans) {
        if (
          span.name === undefined ||
          span.name === '' ||
          span.sourceStartFrame === undefined ||
          span.sourceEndFrame === undefined ||
          span.sourcePath === undefined ||
          span.timelineStartFrame !== expectedStartFrame ||
          span.timelineEndFrame <= span.timelineStartFrame
        ) {
          throw tightenFailure(
            'CR-E3003',
            `Measured timeline carries an unusable segment at frames ${String(span.timelineStartFrame)} to ${String(span.timelineEndFrame)} for tightening.`,
            'Wire the cut-plan timeline asset, which carries one named, tiling segment per edit segment.',
            {
              timelineStartFrame: span.timelineStartFrame,
              timelineEndFrame: span.timelineEndFrame,
              reason: 'timeline-clip-invalid',
            },
          );
        }
        clips.push({
          id: span.name,
          reelStartFrame: span.timelineStartFrame,
          reelEndFrame: span.timelineEndFrame,
          srcStartFrame: span.sourceStartFrame,
          srcEndFrame: span.sourceEndFrame,
          sourcePath: span.sourcePath,
        });
        expectedStartFrame = span.timelineEndFrame;
      }
      if (clips.length === 0) {
        throw tightenFailure(
          'CR-E3003',
          'The measured timeline carries no segments to tighten.',
          'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
          { reason: 'timeline-no-clips' },
        );
      }
      // One wired words asset covers one source file (the cut-reel
      // and captions precedent): a multi-source timeline refuses
      // instead of mapping another source's words onto this reel.
      const sourcePaths = [...new Set(clips.map((clip) => clip.sourcePath))];
      if (sourcePaths.length > 1) {
        throw tightenFailure(
          'CR-E3003',
          `The tighten node cannot map one aligned words file onto a timeline cutting from ${String(sourcePaths.length)} source files (${sourcePaths.join(', ')}).`,
          'Tighten one source at a time with that source\u2019s own words file so every word lands on its own reel time.',
          { sources: sourcePaths, reason: 'tighten-multiple-sources' },
        );
      }

      // Blueprint lookup by segment id; an unknown id refuses here
      // instead of being silently dropped at planning time.
      const blueprintById = new Map<string, TightenSegmentBlueprint>();
      for (const blueprint of ctx.params.segments) {
        if (blueprintById.has(blueprint.id)) {
          throw tightenFailure(
            'CR-E3003',
            `Tighten segment blueprint repeats segment "${blueprint.id}".`,
            'Pass one blueprint entry per segment id.',
            { segment: blueprint.id, reason: 'segment-blueprint-duplicate' },
          );
        }
        blueprintById.set(blueprint.id, blueprint);
      }
      const clipIds = new Set(clips.map((clip) => clip.id));
      for (const blueprintId of blueprintById.keys()) {
        if (!clipIds.has(blueprintId)) {
          throw tightenFailure(
            'CR-E3003',
            `Tighten segment blueprint names segment "${blueprintId}", which the measured timeline has no segment for.`,
            'Declare blueprint entries only for segments in the measured timeline.',
            { segment: blueprintId, reason: 'segment-blueprint-unknown' },
          );
        }
      }

      // Source words file boundary, then one mapping pass: each word
      // joins the clip its midpoint falls in (source seconds), and
      // its reel interval is that clip's offset applied once.
      let wordsDocument: z.infer<typeof TightenWordsDocumentSchema>;
      try {
        wordsDocument = TightenWordsDocumentSchema.parse(
          JSON.parse(await readFile(wordsInput.path, 'utf8')) as unknown,
        );
      } catch (error) {
        throw new CutroomError(
          finding('CR-E3003', {
            message: `Could not read the aligned words file as a words document: ${wordsInput.path}.`,
            hint: 'Wire the words.json asset the align node wrote (a flat word list with text, start and end seconds), then run again.',
            data: { path: wordsInput.path, reason: 'words-unreadable' },
          }),
          { cause: error },
        );
      }
      const reelWords: TightenWordInput[] = [];
      for (const word of wordsDocument.words) {
        const midpointSeconds = (word.start + word.end) / 2;
        const clip = clips.find((candidate) => {
          const srcStartSeconds = frameToSeconds(toFrame(candidate.srcStartFrame), rate);
          const srcEndSeconds = frameToSeconds(toFrame(candidate.srcEndFrame), rate);
          return midpointSeconds >= srcStartSeconds && midpointSeconds < srcEndSeconds;
        });
        if (clip === undefined) {
          continue;
        }
        const clipReelStartSeconds = frameToSeconds(toFrame(clip.reelStartFrame), rate);
        const clipSrcStartSeconds = frameToSeconds(toFrame(clip.srcStartFrame), rate);
        reelWords.push({
          text: word.text,
          startSeconds: clipReelStartSeconds + (word.start - clipSrcStartSeconds),
          endSeconds: clipReelStartSeconds + (word.end - clipSrcStartSeconds),
          srcSeconds: word.start,
        });
      }

      const silenceReport = await measureSilences(videoInput.path, {
        noiseDb: ctx.params.silenceDb,
        minDurationSeconds: ctx.params.silenceMinSeconds,
        signal: ctx.signal,
      });
      const speechSpans = speechSpansFromSilences(silenceReport.spans, durationSeconds);
      const levelWindowsDb = await measureLevelWindowsDb(videoInput.path, {
        signal: ctx.signal,
      });

      const fadeSeconds =
        ctx.params.joinFadeSeconds ??
        (ctx.params.joinFadeFrames === undefined
          ? JOIN_FADE_SECONDS
          : frameToSeconds(toFrame(ctx.params.joinFadeFrames), rate));

      const segmentInputs: TightenSegmentInput[] = clips.map((clip) => {
        const blueprint = blueprintById.get(clip.id);
        const srcInSeconds = frameToSeconds(toFrame(clip.srcStartFrame), rate);
        const srcOutSeconds = frameToSeconds(toFrame(clip.srcEndFrame), rate);
        const markerOpensChapter = ctx.params.markers.some(
          (marker) => marker.atSeconds >= srcInSeconds && marker.atSeconds < srcOutSeconds,
        );
        return {
          id: clip.id,
          reelStartFrame: clip.reelStartFrame,
          reelEndFrame: clip.reelEndFrame,
          srcStartFrame: clip.srcStartFrame,
          srcInSeconds,
          srcOutSeconds,
          ...(blueprint?.setup === undefined ? {} : { setup: blueprint.setup }),
          ...(blueprint?.atempo === undefined ? {} : { atempo: blueprint.atempo }),
          chapterBreakBefore: blueprint?.chapterBreakBefore === true || markerOpensChapter,
          ...(blueprint?.shots === undefined ? {} : { shots: blueprint.shots }),
        };
      });

      const plan = planTightenedReel({
        rate,
        segments: segmentInputs,
        words: reelWords,
        speechSpans,
        gapFrames: ctx.params.gapFrames,
        chapterGapFrames: ctx.params.chapterGapFrames,
        setupAtempo: ctx.params.setupAtempo,
        edgeLeadSeconds: ctx.params.edgeLeadSeconds,
        edgeTailSeconds: ctx.params.edgeTailSeconds,
      });

      // Burst proof over every realised cut: a loud window inside an
      // ASR span but outside measured speech warns CR-W3302 with the
      // word and level, while the tightening itself still proceeds.
      const boundaries: TightenCutBoundary[] = plan.pieces.flatMap((piece) => [
        {
          segmentId: piece.segmentId,
          side: 'in' as const,
          seconds: frameToSeconds(toFrame(piece.inFrame), rate),
        },
        {
          segmentId: piece.segmentId,
          side: 'out' as const,
          seconds: frameToSeconds(toFrame(piece.outFrame), rate),
        },
      ]);
      for (const burst of findUnclaimedBursts({
        boundaries,
        words: reelWords,
        speechSpans,
        levelWindowsDb,
      })) {
        ctx.findings.add(
          finding(UNCLAIMED_BURST_CODE, {
            message: `Segment "${burst.segmentId}" ${burst.side} cut at ${String(burst.seconds)} s sits inside the word "${burst.wordText}" with an unclaimed burst at ${String(Math.round(burst.levelDb))} dB around it.`,
            hint: 'Listen at the flagged cut: keep the burst as part of the word, or move the segment edge so the burst stays outside the kept speech.',
            location: { file: videoInput.path, seconds: burst.seconds, node: burst.segmentId },
            data: {
              segment: burst.segmentId,
              side: burst.side,
              seconds: burst.seconds,
              levelDb: burst.levelDb,
              wordText: burst.wordText,
              reason: 'unclaimed-burst',
            },
          }),
        );
      }

      // Render the planned actions one decode at a time into WAV
      // intermediates, join by stream copy, then encode the voice
      // track once as 32-bit float (the kit `voice.wav` form).
      const voicePath = join(ctx.tmpDir, 'voice.wav');
      const wordsPath = join(ctx.tmpDir, 'words.json');
      const timelinePath = join(ctx.tmpDir, 'timeline.json');
      const tempVoicePath = tempSiblingPath(voicePath);
      const tempWordsPath = tempSiblingPath(wordsPath);
      const tempTimelinePath = tempSiblingPath(timelinePath);
      const cleanupTemps = async (): Promise<void> => {
        await rm(tempVoicePath, { force: true }).catch(() => undefined);
        await rm(tempWordsPath, { force: true }).catch(() => undefined);
        await rm(tempTimelinePath, { force: true }).catch(() => undefined);
        await rm(voicePath, { force: true }).catch(() => undefined);
        await rm(wordsPath, { force: true }).catch(() => undefined);
        await rm(timelinePath, { force: true }).catch(() => undefined);
      };
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const piecePaths: string[] = [];
        for (const [actionIndex, action] of plan.actions.entries()) {
          const piecePath = join(ctx.tmpDir, `piece-${String(actionIndex).padStart(4, '0')}.wav`);
          if (action.kind === 'silence') {
            await run(
              'ffmpeg',
              buildTightenSilenceArgs({ outputPath: piecePath, frames: action.frames, rate }),
              { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
            );
          } else {
            await run(
              'ffmpeg',
              buildTightenPieceArgs({
                inputPath: videoInput.path,
                outputPath: piecePath,
                inFrame: action.inFrame,
                outFrame: action.outFrame,
                outFrames: action.outFrames,
                tempo: action.tempo,
                fadeSeconds,
                rate,
              }),
              { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
            );
          }
          piecePaths.push(piecePath);
        }
        const listPath = join(ctx.tmpDir, 'concat-list.txt');
        const listText = piecePaths
          .map((piecePath) => `file '${piecePath.replaceAll("'", "'\\''")}'`)
          .join('\n');
        await writeFile(listPath, `${listText}\n`, 'utf8');
        const joinedPath = join(ctx.tmpDir, 'joined.wav');
        await run(
          'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            listPath,
            '-c:a',
            'pcm_s16le',
            '-ar',
            String(TIGHTEN_SAMPLE_RATE_HZ),
            '-ac',
            '1',
            joinedPath,
          ],
          { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
        );
        await run(
          'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-i',
            joinedPath,
            '-c:a',
            'pcm_f32le',
            '-ar',
            String(TIGHTEN_SAMPLE_RATE_HZ),
            '-ac',
            '1',
            tempVoicePath,
          ],
          { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
        );
        // Documents are complete at temp siblings first and only
        // then renamed under ctx.tmpDir, like the other media nodes.
        const wordsFile = {
          words: plan.words.map((word) => ({
            text: word.text,
            start: word.startSeconds,
            end: word.endSeconds,
            seg: word.seg,
            src: word.src,
          })),
        };
        const timelineFile = {
          version: 1,
          rate: { num: rate.num, den: rate.den },
          frames: plan.frames,
          totalSeconds: plan.totalSeconds,
          segments: plan.segments,
        };
        await writeFile(tempWordsPath, `${JSON.stringify(wordsFile, null, 2)}\n`, 'utf8');
        await writeFile(tempTimelinePath, `${JSON.stringify(timelineFile, null, 2)}\n`, 'utf8');
        await rename(tempVoicePath, voicePath);
        await rename(tempWordsPath, wordsPath);
        await rename(tempTimelinePath, timelinePath);
      } catch (error) {
        await cleanupTemps();
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the tighten output files: ${voicePath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: voicePath },
            data: { outputPath: voicePath, wordsPath, timelinePath },
          }),
          { cause: error },
        );
      }

      const producedBy: Asset['producedBy'] = {
        node: 'tighten',
        kind: 'tighten',
        kindVersion: TIGHTEN_NODE_VERSION,
        inputs: [videoInput.key, timelineInput.key, wordsInput.key],
      };
      const stamp = async (path: string, type: Asset['type']): Promise<Asset> => {
        let hash: { sha256: string; bytes: number };
        try {
          hash = await hashFileSha256(path);
        } catch (error) {
          throw new CutroomError(
            finding('CR-E4303', {
              message: `Could not read the finished tighten output: ${path}.`,
              hint: 'Check that the output directory exists, is writable and has enough free space.',
              location: { file: path },
              data: { outputPath: path },
            }),
            { cause: error },
          );
        }
        return {
          key: hash.sha256,
          type,
          path,
          sha256: hash.sha256,
          bytes: hash.bytes,
          producedBy,
        };
      };
      const voice = await stamp(voicePath, 'audio');
      const words = await stamp(wordsPath, 'words');
      const timelineAsset = await stamp(timelinePath, 'timeline');
      ctx.log.info(
        `Tightened ${String(plan.segments.length)} segment(s) into ${String(plan.frames)} frames with ${String(plan.words.length)} words.`,
      );
      return { voice, words, timeline: timelineAsset };
    },
  };
}

/**
 * The `tighten` node kind: the shared instance planners and
 * executors register.
 */
export const tightenNode: NodeKind<
  TightenParams,
  { voice: 'audio'; words: 'words'; timeline: 'timeline' }
> = createTightenNode();
