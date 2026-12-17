import type { SilenceSpan } from './silence.js';

export const EDGE_SILENCE_CODE = 'CR-E3301' as const;

/** Level window of the kit edge trace, in seconds (`edges.py` WIN). */
export const EDGE_LEVEL_WINDOW_SECONDS = 0.02;

/** Silence kept before the first word onset, in seconds (kit LEAD). */
export const EDGE_LEAD_SECONDS = 0.06;

/** Guard kept after the previous spoken word at the in edge (kit `lo + 0.02`). */
export const EDGE_IN_GUARD_SECONDS = 0.02;

/** Decay kept past the last offset, and guard before the next word (kit `+ 0.04` / `- 0.04`). */
export const EDGE_OUT_GUARD_SECONDS = 0.04;

/** Quiet hold that proves the last word decayed, in seconds (kit `TAIL_HOLD`). */
export const EDGE_TAIL_HOLD_SECONDS = 0.1;

/** Room-floor percentile of the whole-file levels (kit `percentile(lv, 8)`). */
export const EDGE_FLOOR_PERCENTILE = 8;

/** Quiet line offset above the room floor, in dB (kit `FLOOR_DB`). */
export const EDGE_QUIET_ABOVE_FLOOR_DB = 9;

/**
 * Sample rate of the mono decode behind {@link measureLevelWindowsDb}:
 * 48 kHz, the rate every cut-reel clip intermediate already carries,
 * so one 20 ms window is exactly 960 samples.
 */
export const EDGE_LEVEL_SAMPLE_RATE_HZ = 48_000;

/**
 * Level of an exactly silent window in dB for percentile purposes:
 * the kit adds a `1e-9` epsilon before the logarithm, which puts
 * digital silence at -180 dB.
 */
export const SILENT_LEVEL_DB = -180;

/** Join fade at every cut, in seconds: 8 ms removes the splice click without eating a word onset. */
export const JOIN_FADE_SECONDS = 0.008;

/** Boundary tolerance in seconds: frame-quantized edges land within a millisecond of a span edge. */
export const EDGE_EPSILON_SECONDS = 0.001;

/** Pick look-back for the previous word, in seconds (kit `end < s - 0.005`). */
export const PREVIOUS_WORD_LOOKBACK_SECONDS = 0.005;

/** Pick look-ahead for the next word, in seconds (kit `start >= e - 0.02`). */
export const NEXT_WORD_LOOKAHEAD_SECONDS = 0.02;

/**
 * One aligned word in source seconds, as the align node writes it.
 */
export interface EdgeWord {
  /** Spoken word text, carried into violations that name the word. */
  text: string;
  /** Word start in source seconds. */
  startSeconds: number;
  /** Word end in source seconds. */
  endSeconds: number;
}

/**
 * One picked range from the owner's choices: the segment span before
 * edge measurement. Skipped lines never reach the planner.
 */
export interface ChoiceRange {
  /** Segment id the choice belongs to, such as `L01`. */
  id: string;
  /** Picked range start in source seconds. */
  startSeconds: number;
  /** Picked range end in source seconds. */
  endSeconds: number;
}

/**
 * Options for {@link planChoiceEdges}.
 */
export interface PlanChoiceEdgesOptions {
  /** Silence kept before the first onset in seconds; defaults to {@link EDGE_LEAD_SECONDS}. */
  leadSeconds?: number;
  /**
   * Whole-file 20 ms RMS levels in dB (null for a silent window), as
   * {@link measureLevelWindowsDb} returns them. When present and
   * non-empty the planner walks the kit level algorithm; without
   * them it falls back to the `silencedetect` speech spans.
   */
  levelWindowsDb?: readonly (number | null)[] | undefined;
  /** Length of one level window in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  levelWindowSeconds?: number | undefined;
}

/**
 * One choice with its measured edges: the edges sit in the silence
 * before the first onset and after the last offset unless a guard
 * (previous or next word) clamped them, which the checker then
 * flags instead of quietly joining mid-word.
 */
export interface PlannedChoiceEdge {
  /** Segment id of the choice. */
  id: string;
  /** Planned in edge in source seconds. */
  inSeconds: number;
  /** Planned out edge in source seconds. */
  outSeconds: number;
  /** First onset the in edge came from, in source seconds. */
  onsetSeconds: number;
  /** Last offset the out edge came from, in source seconds. */
  offsetSeconds: number;
  /** End of the last word before the pick, or 0 when there is none. */
  previousWordEndSeconds: number;
  /** Start of the first word after the pick, or the file duration. */
  nextWordStartSeconds: number;
}

/**
 * Why an edge failed the measured-silence proof.
 */
export type EdgeViolationReason =
  'clipped-onset' | 'clipped-tail' | 'word-across-join' | 'burst-across-join' | 'edges-cross';

/**
 * One edge that does not sit in measured silence: the segment and
 * side, what crossed the join, and the word when a spoken word is
 * the cause (a verdict after the take is the kit's named case).
 */
export interface EdgeViolation {
  /** Segment id whose edge failed. */
  segmentId: string;
  /** Source file the segment cuts from. */
  sourcePath: string;
  /** Which edge failed. */
  side: 'in' | 'out';
  /** What crossed the join. */
  reason: EdgeViolationReason;
  /** Edge time in source seconds. */
  edgeSeconds: number;
  /** Spoken word across the join, when a word is the cause. */
  wordText?: string;
}

/**
 * One segment edge pair to prove, in source seconds.
 */
export interface EdgeCheckSegment {
  /** Segment id, such as `L01`. */
  id: string;
  /** Source file the segment cuts from; keys the measurement map. */
  sourcePath: string;
  /** Segment in edge in source seconds. */
  inSeconds: number;
  /** Segment out edge in source seconds. */
  outSeconds: number;
}

/**
 * The measurement of one source file the edge proof consumes: its
 * silence spans, its aligned words and its duration in seconds.
 */
export interface EdgeSourceMeasurement {
  /** Silence spans in seconds, in file order. */
  silences: readonly SilenceSpan[];
  /** Aligned words in source seconds, any order. */
  words: readonly EdgeWord[];
  /** File duration in seconds. */
  durationSeconds: number;
  /**
   * Whole-file RMS level windows in dB (null for a silent window),
   * `levelWindowsDb[i]` covering `[i * window, (i + 1) * window)`.
   * When present and non-empty the planner and checker measure
   * edges on these windows (the kit algorithm) instead of the
   * coarse `silencedetect` spans; measure with
   * {@link measureLevelWindowsDb}.
   */
  levelWindowsDb?: readonly (number | null)[] | undefined;
  /** Length of one level window in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  levelWindowSeconds?: number | undefined;
}

/**
 * Options for {@link measureEdgeTrace}.
 */
export interface MeasureEdgeTraceOptions {
  /** Trace window in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  windowSeconds?: number;
  /** Memory cap in megabytes; defaults to the silence measurement cap. */
  memoryMb?: number;
  /** Cancellation signal forwarded to the RMS measurements. */
  signal?: AbortSignal;
}

/**
 * Options for {@link buildLevelWindowsMeasureArgs}.
 */
export interface BuildLevelWindowsMeasureArgsOptions {
  /** Media file to measure, exactly as passed to ffmpeg. */
  inputPath: string;
  /** Raw PCM output file of the decode; the caller owns and removes it. */
  outputPath: string;
  /** Decode sample rate in hertz; defaults to {@link EDGE_LEVEL_SAMPLE_RATE_HZ}. */
  sampleRateHz?: number;
}

/**
 * Options for {@link measureLevelWindowsDb}: the shared spawn
 * controls of the silence measurement, plus the window length.
 */
export interface MeasureLevelWindowsOptions {
  /** Window length in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  windowSeconds?: number;
  /** Memory cap in megabytes; defaults to the silence measurement cap. */
  memoryMb?: number;
  /** Cancellation signal forwarded to the capped decode. */
  signal?: AbortSignal;
}

/**
 * Rounds seconds to microseconds so planned edges and filter times
 * are byte-stable for identical inputs (constitution C3).
 *
 * @param seconds - Seconds to round.
 * @returns The rounded seconds.
 */
