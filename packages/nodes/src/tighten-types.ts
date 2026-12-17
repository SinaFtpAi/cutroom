import type { Rate } from '@cutwright/core';
import { EDGE_LEAD_SECONDS, EDGE_OUT_GUARD_SECONDS } from '@cutwright/media';
import { z } from 'zod';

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
export const TIGHTEN_NODE_VERSION = '1' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
export const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/** One `[min, max]` frame pair bounding a preset gap range. */
export const GapRangeSchema = z
  .strictObject({
    minFrames: z.number().int().nonnegative(),
    maxFrames: z.number().int().nonnegative(),
  })
  .refine((range) => range.minFrames <= range.maxFrames, {
    error: 'Gap range minimum must not be above its maximum.',
    path: ['minFrames'],
  });

/** One declared camera shot of a segment blueprint, in source frames. */
export const TightenShotBlueprintSchema = z.strictObject({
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
export const TightenSegmentBlueprintSchema = z.strictObject({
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
