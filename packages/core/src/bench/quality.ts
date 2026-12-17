import type { EngineQualitySpec } from '../engines.js';
import { isPlainRecord } from '../plain-record.js';

/**
 * Quality scoring for `cutwright bench` (task P8.02): which side of a
 * threshold passes for each registry metric, and the transcript
 * scorers a bench runner feeds with the words it produced. A metric
 * with no measured value never passes, so an engine the bench could
 * not score is never chosen from bench evidence (task P8.01).
 */

/**
 * Metrics where a smaller value is better. Every other registry
 * metric is a score where larger is better (ratios, IoU, SNR gain);
 * the direction is named here once so runners and aggregation agree.
 */
const LOWER_IS_BETTER_METRICS: ReadonlySet<string> = new Set([
  'word_error_rate',
  'head_centre_error_px',
  'depth_absrel_max',
]);

/**
 * One transcript word as bench scorers read it: its text and start
 * time in seconds inside the fixture slice.
 */
export interface TranscriptWord {
  /** Word text as the engine wrote it. */
  text: string;
  /** Word start time in seconds from the slice start. */
  start: number;
}

/**
 * Tests whether a quality metric is lower-is-better for its threshold.
 *
 * @param metric - Quality metric name from an engine quality spec.
 * @returns True when smaller measured values pass.
 */
export function metricIsLowerBetter(metric: string): boolean {
  return LOWER_IS_BETTER_METRICS.has(metric);
}

/**
 * Judges one measured quality value against its engine threshold: a
 * lower-is-better metric passes at or below the threshold, a
 * higher-is-better metric at or above it, and a missing or
 * non-finite value never passes.
 *
 * @param quality - Quality spec of the engine that was benched.
 * @param qualityValue - Measured metric value, when the run scored one.
 * @returns True when the value meets the threshold.
 */
export function qualityPasses(
  quality: EngineQualitySpec,
  qualityValue: number | undefined,
): boolean {
  if (qualityValue === undefined || !Number.isFinite(qualityValue)) {
    return false;
  }
  return metricIsLowerBetter(quality.metric)
    ? qualityValue <= quality.threshold
    : qualityValue >= quality.threshold;
}

/**
 * Computes the word error rate between a reference word sequence and
 * a candidate one: edit distance over words (substitutions,
 * insertions and deletions) divided by the reference length.
 *
 * @param referenceWords - Reference words in spoken order.
 * @param candidateWords - Candidate words in spoken order.
 * @returns The error rate, 0 for identical sequences.
 */
export function wordErrorRate(
  referenceWords: readonly string[],
  candidateWords: readonly string[],
): number {
  if (referenceWords.length === 0) {
    return candidateWords.length === 0 ? 0 : 1;
  }
  // Classic two-row dynamic program over word tokens; fixture slices
  // hold tens to hundreds of words, so the quadratic table is small.
  let previousRow = Array.from({ length: candidateWords.length + 1 }, (_value, index) => index);
  for (let referenceIndex = 1; referenceIndex <= referenceWords.length; referenceIndex += 1) {
    const currentRow = [referenceIndex];
    for (let candidateIndex = 1; candidateIndex <= candidateWords.length; candidateIndex += 1) {
      const substitutionCost =
        referenceWords[referenceIndex - 1] === candidateWords[candidateIndex - 1] ? 0 : 1;
      currentRow[candidateIndex] = Math.min(
        (previousRow[candidateIndex] ?? 0) + 1,
        (currentRow[candidateIndex - 1] ?? 0) + 1,
        (previousRow[candidateIndex - 1] ?? 0) + substitutionCost,
      );
    }
    previousRow = currentRow;
  }
  return (previousRow[candidateWords.length] ?? 0) / referenceWords.length;
}

/**
 * Computes the share of reference words whose candidate counterpart
 * carries the same text and starts within tolerance of the reference
 * start time, matched by position in the spoken sequence.
 *
 * @param referenceWords - Reference words with start times.
 * @param candidateWords - Candidate words with start times.
 * @param toleranceSeconds - Largest start-time distance that still counts as on time.
 * @returns The on-time share of the reference words, between 0 and 1.
 */
export function wordsWithinRatio(
  referenceWords: readonly TranscriptWord[],
  candidateWords: readonly TranscriptWord[],
  toleranceSeconds: number,
): number {
  if (referenceWords.length === 0) {
    return candidateWords.length === 0 ? 1 : 0;
  }
  let onTimeCount = 0;
  for (let wordIndex = 0; wordIndex < referenceWords.length; wordIndex += 1) {
    const referenceWord = referenceWords[wordIndex];
    const candidateWord = candidateWords[wordIndex];
    if (referenceWord === undefined || candidateWord === undefined) {
      continue;
    }
    if (
      candidateWord.text === referenceWord.text &&
      Math.abs(candidateWord.start - referenceWord.start) <= toleranceSeconds
    ) {
      onTimeCount += 1;
    }
  }
  return onTimeCount / referenceWords.length;
}

/**
 * Reads one word record of a transcript JSON value, or returns
 * undefined when the record carries no usable text and start time.
 *
 * @param value - One parsed JSON value from a words array.
 * @returns The transcript word, or undefined.
 */
function transcriptWordFrom(value: unknown): TranscriptWord | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  if (typeof value.text !== 'string' || value.text.trim() === '') {
    return undefined;
  }
  const start = typeof value.start === 'number' && Number.isFinite(value.start) ? value.start : 0;
  return { text: value.text, start };
}

/**
 * Extracts the spoken words of a transcript JSON document: the flat
 * `words` array when present, else every segment's `words` in order.
 * This is the boundary parse for bench scoring; unusable entries are
 * dropped instead of failing the bench.
 *
 * @param data - Parsed transcript JSON value.
 * @returns The words in spoken order, possibly empty.
 */
export function extractTranscriptWords(data: unknown): TranscriptWord[] {
  if (!isPlainRecord(data)) {
    return [];
  }
  if (Array.isArray(data.words)) {
    return data.words.flatMap((value) => {
      const word = transcriptWordFrom(value);
      return word === undefined ? [] : [word];
    });
  }
  if (!Array.isArray(data.segments)) {
    return [];
  }
  const words: TranscriptWord[] = [];
  for (const segment of data.segments) {
    if (!isPlainRecord(segment) || !Array.isArray(segment.words)) {
      continue;
    }
    for (const value of segment.words) {
      const word = transcriptWordFrom(value);
      if (word !== undefined) {
        words.push(word);
      }
    }
  }
  return words;
}
