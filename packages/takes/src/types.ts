/**
 * Shared shapes of script-to-takes matching (task P4.01): the aligned
 * words and speech bursts matching reads, the candidate takes it
 * produces, and the bridge score rows it consumes afterwards.
 */

/**
 * One aligned word with its source times in seconds, as the align node
 * writes them.
 */
export interface TimedWord {
  /** The spoken word, without surrounding spaces. */
  text: string;
  /** Where the word starts, in source seconds. */
  start: number;
  /** Where the word ends, in source seconds. */
  end: number;
}

/**
 * One run of speech measured from the audio level (the complement of
 * silencedetect silences), in source seconds. Bursts with no aligned
 * words inside are takes the transcriber skipped.
 */
export interface SpeechBurst {
  /** Where the speech starts, in source seconds. */
  start: number;
  /** Where the speech ends, in source seconds. */
  end: number;
}

/**
 * Options for {@link matchScriptToWords} (in `match.ts`).
 */
export interface MatchOptions {
  /** Most candidates kept per line (1 to 99, the takepick clip-name limit). */
  maxCandidatesPerLine?: number;
  /** Lowest discovery coverage a window must reach (above 0, at most 1). */
  minCoverage?: number;
}

/**
 * One candidate take of a line, timed or found from the audio level.
 */
export interface MatchedTake {
  /** Take start in source seconds (first word start, or burst start). */
  start: number;
  /** Take end in source seconds (last word end, or burst end). */
  end: number;
  /** True when the transcriber has no words for this range. */
  wordsNotTimed: boolean;
  /** Discovery score from the window search (0 for untimed takes). */
  discoveryScore: number;
  /** Bridge score from the Python `score` operation, when applied. */
  score?: number;
  /** Word coverage; discovery coverage until the bridge scores replace it. */
  coverage?: number;
  /** Lead/tail silence score from the bridge, when applied. */
  silenceScore?: number;
  /** Repeated leading words (false starts) from the bridge, when applied. */
  repeatedPrefixWords?: number;
  /** Short reasons from the bridge score, in reading order. */
  reasons: readonly string[];
}

/**
 * One script line with its candidate takes, in start order.
 */
export interface MatchedLine {
  /** Script line id, such as `17a`. */
  id: string;
  /** The line as written in the script. */
  script: string;
  /** Whether the line may be left out of the reel. */
  optional: boolean;
  /** Candidate takes, earliest first. May be empty when nothing matched. */
  takes: MatchedTake[];
}

/**
 * The result of matching a script to aligned words and audio bursts.
 */
export interface MatchResult {
  /** Matched lines, in script order. */
  lines: MatchedLine[];
  /** Untimed ranges no line cluster claimed; for the run log. */
  unassignedBursts: SpeechBurst[];
}

/**
 * One row of the Python `score` operation output (`scores.json`), as
 * validated at the bridge boundary.
 */
export interface BridgeScoreRow {
  /** Script line id the take belongs to. */
  lineId: string;
  /** 1-based number of the take within its line's timed takes. */
  takeNumber: number;
  /** Take start in source seconds, as sent to the score operation. */
  start: number;
  /** Take end in source seconds, as sent to the score operation. */
  end: number;
  /** Combined score from 0 to 1. */
  score: number;
  /** Share of the line's words the take says, from 0 to 1. */
  coverage: number;
  /** Lead/tail silence score from 0 to 1. */
  silenceScore: number;
  /** Repeated leading words (false starts), or 0. */
  repeatedPrefixWords: number;
  /** Short reasons explaining the score. */
  reasons: readonly string[];
}

/**
 * Rounds a seconds value to the millisecond precision the hand files
 * and the takepick manifest use.
 *
 * @param seconds - Time in seconds.
 * @returns The rounded time.
 */
export function roundSeconds(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}
