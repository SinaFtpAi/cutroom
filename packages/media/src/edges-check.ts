import { invalidFilterArgumentError } from './filters/errors.js';
import { speechSpansFromSilences } from './silence.js';
import type { SilenceSpan } from './silence.js';

import { EDGE_EPSILON_SECONDS } from './edges-types.js';
import type {
  EdgeCheckSegment,
  EdgeSourceMeasurement,
  EdgeViolation,
  EdgeViolationReason,
  EdgeWord,
} from './edges-types.js';
import {
  assertSeconds,
  kitDecayWindow,
  kitOnsetWindow,
  levelAtDb,
  levelQuietDb,
  resolveLevelWindowSeconds,
  sortedWords,
  spanContaining,
} from './edges-shared.js';

function edgeViolation(
  segment: EdgeCheckSegment,
  side: 'in' | 'out',
  reason: EdgeViolationReason,
  edgeSeconds: number,
  wordText?: string,
): EdgeViolation {
  return {
    segmentId: segment.id,
    sourcePath: segment.sourcePath,
    side,
    reason,
    edgeSeconds,
    ...(wordText === undefined ? {} : { wordText }),
  };
}

/**
 * One aligned word with its measured bounds: the aligner interval
 * trimmed by the kit onset and decay walks, or the aligner bound
 * itself where a walk found no quiet window before the
 * neighbouring word (back-to-back takes).
 */
export interface EffectiveWordInterval {
  /** The aligned word this interval measures. */
  word: EdgeWord;
  /** Measured word start in source seconds. */
  startSeconds: number;
  /** Measured word end (decay point) in source seconds. */
  endSeconds: number;
}

/**
 * The resolved level measurement of one source file: its
 * loud-window runs and every word's measured interval.
 */
export interface LevelMeasurement {
  /** Whole-file window levels in dB. */
  levelsDb: readonly (number | null)[];
  /** Level window length in seconds. */
  windowSeconds: number;
  /** The kit quiet line in dB. */
  quietDb: number;
  /** Contiguous loud-window runs in file order. */
  loudRuns: SilenceSpan[];
  /** Measured interval per aligned word, in start order. */
  effectiveWords: EffectiveWordInterval[];
}

/**
 * Resolves the level measurement of one source, when it carries
 * level windows: loud runs are the contiguous windows over the
 * quiet line, and each word's measured interval comes from the
 * same onset and decay walks the planner uses, bounded by the
 * neighbouring aligner words. A word whose decay was measured
 * ends at the decay point even when the aligner stretches past
 * it; a word with no quiet window before its neighbour keeps its
 * aligner end, so the kit guard edges in a 40 ms gap still pass.
 *
 * @param measurement - Duration and level windows of one source file.
 * @param orderedWords - Aligned words in start order.
 * @returns The resolved level measurement, or undefined in span mode.
 * @throws {CutwrightError} `CR-E3003` for an invalid level window.
 */
export function levelMeasurementFor(
  measurement: Pick<
    EdgeSourceMeasurement,
    'durationSeconds' | 'levelWindowsDb' | 'levelWindowSeconds'
  >,
  orderedWords: readonly EdgeWord[],
): LevelMeasurement | undefined {
  const levelsDb = measurement.levelWindowsDb;
  if (levelsDb === undefined || levelsDb.length === 0) {
    return undefined;
  }
  const windowSeconds = resolveLevelWindowSeconds(levelsDb, measurement.levelWindowSeconds);
  const quietDb = levelQuietDb(levelsDb);
  const loudRuns: SilenceSpan[] = [];
  let runStartIndex: number | undefined;
  for (let index = 0; index < levelsDb.length; index += 1) {
    const isLoud = levelAtDb(levelsDb, index) > quietDb;
    if (isLoud && runStartIndex === undefined) {
      runStartIndex = index;
    } else if (!isLoud && runStartIndex !== undefined) {
      loudRuns.push({
        startSeconds: runStartIndex * windowSeconds,
        endSeconds: index * windowSeconds,
      });
      runStartIndex = undefined;
    }
  }
  if (runStartIndex !== undefined) {
    loudRuns.push({
      startSeconds: runStartIndex * windowSeconds,
      endSeconds: levelsDb.length * windowSeconds,
    });
  }
  const effectiveWords = orderedWords.map((candidate, wordIndex) => {
    const previousWordEndSeconds = orderedWords[wordIndex - 1]?.endSeconds ?? 0;
    const nextWordStartSeconds =
      orderedWords[wordIndex + 1]?.startSeconds ?? measurement.durationSeconds;
    const onsetWalk = kitOnsetWindow(
      levelsDb,
      quietDb,
      candidate.startSeconds,
      previousWordEndSeconds,
      windowSeconds,
    );
    const decayWalk = kitDecayWindow(
      levelsDb,
      quietDb,
      candidate.startSeconds,
      nextWordStartSeconds,
      windowSeconds,
    );
    const startSeconds = onsetWalk.resolved
      ? onsetWalk.index * windowSeconds
      : candidate.startSeconds;
    let endSeconds = decayWalk.resolved ? decayWalk.index * windowSeconds : candidate.endSeconds;
    // A word shorter than one window can resolve an onset after
    // its decay; keep the aligner end so the interval never inverts.
    if (endSeconds < startSeconds) {
      endSeconds = candidate.endSeconds;
    }
    return { word: candidate, startSeconds, endSeconds };
  });
  return { levelsDb, windowSeconds, quietDb, loudRuns, effectiveWords };
}

/**
 * An edge clips untimed audio when it lands in a loud run that
 * contains no part of a measured word. A continuous run can
 * carry across the guard gap between back-to-back words.
 *
 * @param level - Resolved level measurement of the source.
 * @param edgeSeconds - Edge time in source seconds.
 * @returns The loud run cut by the edge, when it is separate from any word.
 */
export function untimedRunAt(
  level: LevelMeasurement,
  edgeSeconds: number,
): SilenceSpan | undefined {
  // Rounded cut times and window boundaries can differ by one floating-point step.
  const edgeRun = spanContaining(level.loudRuns, edgeSeconds + edgeSeconds * Number.EPSILON);
  return edgeRun !== undefined &&
    !level.effectiveWords.some(
      (candidate) =>
        candidate.endSeconds > edgeRun.startSeconds && candidate.startSeconds < edgeRun.endSeconds,
    )
    ? edgeRun
    : undefined;
}

/**
 * Proves one segment against a resolved level measurement: an
 * edge inside a measured word interval cuts that word (a stretched
 * aligner end does not count, the decay point does), an edge in
 * a loud run separate from any word clips the run, and a whole
 * loud run kept before the first word or after the last word's
 * decay is a breath across the join.
 *
 * @param segment - Segment being proved (edges do not cross).
 * @param level - Resolved level measurement of its source.
 * @returns The segment's violations, in edge order (in before out).
 */
export function checkLevelSegment(
  segment: EdgeCheckSegment,
  level: LevelMeasurement,
): EdgeViolation[] {
  const violations: EdgeViolation[] = [];
  const overlapping = level.effectiveWords.filter(
    (candidate) =>
      candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS &&
      candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
  );
  const firstInterval = overlapping[0];
  const lastInterval = overlapping.at(-1);
  const inWord = level.effectiveWords.find(
    (candidate) =>
      candidate.startSeconds < segment.inSeconds - EDGE_EPSILON_SECONDS &&
      candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS,
  );
  if (inWord !== undefined) {
    violations.push(
      edgeViolation(segment, 'in', 'word-across-join', segment.inSeconds, inWord.word.text),
    );
  } else if (untimedRunAt(level, segment.inSeconds) !== undefined) {
    violations.push(edgeViolation(segment, 'in', 'clipped-onset', segment.inSeconds));
  } else if (firstInterval !== undefined) {
    const targetRun = level.loudRuns.find(
      (run) =>
        run.endSeconds > firstInterval.startSeconds && run.startSeconds < firstInterval.endSeconds,
    );
    const burst =
      targetRun === undefined
        ? undefined
        : level.loudRuns.find(
            (run) =>
              run !== targetRun &&
              run.startSeconds >= segment.inSeconds - EDGE_EPSILON_SECONDS &&
              run.endSeconds <= targetRun.startSeconds + EDGE_EPSILON_SECONDS,
          );
    if (burst !== undefined) {
      violations.push(edgeViolation(segment, 'in', 'burst-across-join', segment.inSeconds));
    }
  }
  const outWord = level.effectiveWords.find(
    (candidate) =>
      candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS &&
      candidate.endSeconds > segment.outSeconds + EDGE_EPSILON_SECONDS,
  );
  if (outWord !== undefined) {
    violations.push(
      edgeViolation(segment, 'out', 'word-across-join', segment.outSeconds, outWord.word.text),
    );
  } else if (untimedRunAt(level, segment.outSeconds) !== undefined) {
    violations.push(edgeViolation(segment, 'out', 'clipped-tail', segment.outSeconds));
  } else if (lastInterval !== undefined) {
    const burst = level.loudRuns.find(
      (run) =>
        run.startSeconds >= lastInterval.endSeconds - EDGE_EPSILON_SECONDS &&
        run.endSeconds <= segment.outSeconds + EDGE_EPSILON_SECONDS &&
        run.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
    );
    if (burst !== undefined) {
      violations.push(edgeViolation(segment, 'out', 'burst-across-join', segment.outSeconds));
    }
  }
  return violations;
}

/**
 * Proves segment edges against measured silence on the raw mic: an
 * edge inside speech clips an onset or a tail, a word crossing the
 * edge puts a verdict or stray word across the join, and a separate
 * speech burst between the edge and the nearest picked word is a
 * breath or click crossing the join. Edges the planner placed in
 * real silence pass; edges clamped by a neighbouring word fail
 * here instead of joining mid-word. Measurements carrying level
 * windows are proved on the measured word intervals (see
 * {@link checkLevelSegment}); measurements without them keep the
 * `silencedetect` span proof, where a word interval only counts
 * across an edge that also sits inside measured speech, so a
 * stretched aligner end over measured silence still passes.
 *
 * @param segments - Segment edge pairs to prove.
 * @param measurementsBySourcePath - Measurement per source file path.
 * @returns Every violation found, in segment order (in before out).
 * @throws {CutwrightError} `CR-E3003` when a segment has no
 *   measurement or invalid times, or a word or duration is invalid.
 */
export function checkEdgeSilence(
  segments: readonly EdgeCheckSegment[],
  measurementsBySourcePath: ReadonlyMap<string, EdgeSourceMeasurement>,
): EdgeViolation[] {
  const violations: EdgeViolation[] = [];
  for (const segment of segments) {
    assertSeconds(segment.inSeconds, `segment ${segment.id} inSeconds`);
    assertSeconds(segment.outSeconds, `segment ${segment.id} outSeconds`);
    const measurement = measurementsBySourcePath.get(segment.sourcePath);
    if (measurement === undefined) {
      throw invalidFilterArgumentError(
        `Segment "${segment.id}" has no edge measurement for source file ${segment.sourcePath}.`,
        'Measure the segment source file before proving its cut edges.',
      );
    }
    assertSeconds(measurement.durationSeconds, `segment ${segment.id} durationSeconds`);
    if (segment.inSeconds >= segment.outSeconds) {
      violations.push(edgeViolation(segment, 'in', 'edges-cross', segment.inSeconds));
      continue;
    }
    const orderedWords = sortedWords(measurement.words);
    const level = levelMeasurementFor(measurement, orderedWords);
    if (level !== undefined) {
      violations.push(...checkLevelSegment(segment, level));
      continue;
    }
    const speechSpans = speechSpansFromSilences(measurement.silences, measurement.durationSeconds);
    const overlappingWords = orderedWords.filter(
      (candidate) =>
        candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS &&
        candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
    );
    const firstWord = overlappingWords[0];
    const lastWord = overlappingWords.at(-1);
    const targetSpan =
      (firstWord === undefined ? undefined : spanContaining(speechSpans, firstWord.startSeconds)) ??
      speechSpans.find(
        (span) => span.endSeconds > segment.inSeconds && span.startSeconds < segment.outSeconds,
      );
    const inWord = orderedWords.find(
      (candidate) =>
        candidate.startSeconds < segment.inSeconds - EDGE_EPSILON_SECONDS &&
        candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS,
    );
    // A word only crosses the join when measured speech also
    // crosses it: an aligner interval stretched over measured
    // silence (the word already decayed) must not flag the edge.
    const inSpeech = speechSpans.some(
      (span) =>
        segment.inSeconds >= span.startSeconds - EDGE_EPSILON_SECONDS &&
        segment.inSeconds < span.endSeconds - EDGE_EPSILON_SECONDS,
    );
    if (inWord !== undefined && inSpeech) {
      violations.push(
        edgeViolation(segment, 'in', 'word-across-join', segment.inSeconds, inWord.text),
      );
    } else if (inWord === undefined && inSpeech) {
      violations.push(edgeViolation(segment, 'in', 'clipped-onset', segment.inSeconds));
    } else {
      const burstLimit = targetSpan?.startSeconds ?? firstWord?.startSeconds ?? segment.outSeconds;
      const burst = speechSpans.find(
        (span) =>
          span !== targetSpan &&
          span.startSeconds >= segment.inSeconds + EDGE_EPSILON_SECONDS &&
          span.endSeconds <= burstLimit + EDGE_EPSILON_SECONDS,
      );
      if (burst !== undefined) {
        violations.push(edgeViolation(segment, 'in', 'burst-across-join', segment.inSeconds));
      }
    }
    const outWord = orderedWords.find(
      (candidate) =>
        candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS &&
        candidate.endSeconds > segment.outSeconds + EDGE_EPSILON_SECONDS,
    );
    const outSpeech = speechSpans.some(
      (span) =>
        segment.outSeconds > span.startSeconds + EDGE_EPSILON_SECONDS &&
        segment.outSeconds < span.endSeconds - EDGE_EPSILON_SECONDS,
    );
    if (outWord !== undefined && outSpeech) {
      violations.push(
        edgeViolation(segment, 'out', 'word-across-join', segment.outSeconds, outWord.text),
      );
    } else if (outWord === undefined && outSpeech) {
      violations.push(edgeViolation(segment, 'out', 'clipped-tail', segment.outSeconds));
    } else {
      // The out burst is measured from the span holding the last
      // picked word, never from the first word's span: a take with
      // several sentences has several spans, and they are the take
      // itself, not a breath across the join. An untimed take has no
      // last word to anchor that measurement, so its spans cannot
      // read as a burst: the check runs only when one exists.
      const lastSpan =
        lastWord === undefined ? undefined : spanContaining(speechSpans, lastWord.startSeconds);
      const burstStartSeconds = lastSpan?.endSeconds ?? lastWord?.endSeconds;
      if (burstStartSeconds !== undefined) {
        const burst = speechSpans.find(
          (span) =>
            span !== targetSpan &&
            span.startSeconds >= burstStartSeconds - EDGE_EPSILON_SECONDS &&
            span.endSeconds <= segment.outSeconds + EDGE_EPSILON_SECONDS &&
            span.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
        );
        if (burst !== undefined) {
          violations.push(edgeViolation(segment, 'out', 'burst-across-join', segment.outSeconds));
        }
      }
    }
  }
  return violations;
}

/**
 * Builds the join fade chain for one audio clip: a fade in at the
 * head and a fade out ending at the clip tail, each the join fade
 * (8 ms by default) clamped to half the clip so a very short clip
 * never fades past its middle. Times round to microseconds so the
 * filter spelling is byte-stable.
 *
 * @param clipDurationSeconds - Clip duration in seconds.
 * @param fadeSeconds - Fade length in seconds; defaults to {@link JOIN_FADE_SECONDS}, 0 builds no fade.
 * @returns Filter text such as `afade=t=in:d=0.008,afade=t=out:st=1.992:d=0.008`, or '' for no fade.
 * @throws {CutwrightError} `CR-E3003` for a non-positive duration or a negative fade.
 */
