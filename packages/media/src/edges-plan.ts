import { invalidFilterArgumentError } from './filters/errors.js';
import { speechSpansFromSilences } from './silence.js';
import type { SilenceSpan } from './silence.js';

import { levelMeasurementFor, untimedRunAt } from './edges-check.js';
import {
  EDGE_IN_GUARD_SECONDS,
  EDGE_LEAD_SECONDS,
  EDGE_OUT_GUARD_SECONDS,
  NEXT_WORD_LOOKAHEAD_SECONDS,
  PREVIOUS_WORD_LOOKBACK_SECONDS,
} from './edges-types.js';
import type {
  ChoiceRange,
  EdgeWord,
  PlannedChoiceEdge,
  PlanChoiceEdgesOptions,
} from './edges-types.js';
import {
  assertSeconds,
  kitDecayWindow,
  kitOnsetWindow,
  roundSeconds,
  sortedWords,
  spanContaining,
  spanOverlapping,
} from './edges-shared.js';

export function planChoiceEdges(
  choices: readonly ChoiceRange[],
  words: readonly EdgeWord[],
  silences: readonly SilenceSpan[],
  durationSeconds: number,
  options: PlanChoiceEdgesOptions = {},
): PlannedChoiceEdge[] {
  assertSeconds(durationSeconds, 'durationSeconds');
  const leadSeconds = options.leadSeconds ?? EDGE_LEAD_SECONDS;
  assertSeconds(leadSeconds, 'leadSeconds');
  const orderedWords = sortedWords(words);
  const level = levelMeasurementFor(
    {
      durationSeconds,
      levelWindowsDb: options.levelWindowsDb,
      levelWindowSeconds: options.levelWindowSeconds,
    },
    orderedWords,
  );
  const speechSpans = speechSpansFromSilences(silences, durationSeconds);
  return choices.map((choice) => {
    if (choice.id.trim() === '') {
      throw invalidFilterArgumentError(
        'A choice range needs a segment id.',
        'Pass the segment id of every picked range.',
      );
    }
    assertSeconds(choice.startSeconds, `choice ${choice.id} startSeconds`);
    assertSeconds(choice.endSeconds, `choice ${choice.id} endSeconds`);
    if (choice.endSeconds <= choice.startSeconds || choice.endSeconds > durationSeconds) {
      throw invalidFilterArgumentError(
        `Choice "${choice.id}" range ${String(choice.startSeconds)}-${String(choice.endSeconds)} s is outside its ${String(durationSeconds)} s file.`,
        'Pass picked ranges inside the measured file, with the end after the start.',
      );
    }
    // The kit guards: the previous word's end bounds the in edge
    // and the next word's start bounds the out edge, so a verdict
    // spoken right before or after the take stays outside.
    const previousWord = [...orderedWords]
      .reverse()
      .find(
        (candidate) => candidate.endSeconds < choice.startSeconds - PREVIOUS_WORD_LOOKBACK_SECONDS,
      );
    const previousWordEndSeconds = previousWord?.endSeconds ?? 0;
    const nextWord = orderedWords.find(
      (candidate) =>
        candidate.startSeconds >= choice.endSeconds - NEXT_WORD_LOOKAHEAD_SECONDS &&
        candidate.startSeconds > choice.startSeconds,
    );
    const nextWordStartSeconds = nextWord?.startSeconds ?? durationSeconds;
    const insideWords = orderedWords.filter(
      (candidate) =>
        candidate.startSeconds >= choice.startSeconds - NEXT_WORD_LOOKAHEAD_SECONDS &&
        candidate.startSeconds <= choice.endSeconds + NEXT_WORD_LOOKAHEAD_SECONDS,
    );
    const firstInsideWord = insideWords[0];
    const lastInsideWord = insideWords.at(-1);
    if (level !== undefined) {
      const { levelsDb, quietDb, windowSeconds } = level;
      // Kit level walks (`edges.py`): the onset walk starts at the
      // pick start and the decay walk at the last word start (or
      // 0.3 s before the pick end for an untimed take), each bound
      // by the neighbouring spoken words. The measured decay wins
      // over a stretched aligner word end, and back-to-back takes
      // keep their guard edges in the unresolved gap.
      const onsetWalk = kitOnsetWindow(
        levelsDb,
        quietDb,
        choice.startSeconds,
        previousWordEndSeconds,
        windowSeconds,
      );
      const decayFromSeconds = lastInsideWord?.startSeconds ?? Math.max(0, choice.endSeconds - 0.3);
      const decayWalk = kitDecayWindow(
        levelsDb,
        quietDb,
        decayFromSeconds,
        nextWordStartSeconds,
        windowSeconds,
      );
      const levelOnsetSeconds = roundSeconds(onsetWalk.index * windowSeconds);
      const levelOffsetSeconds = roundSeconds(decayWalk.index * windowSeconds);
      const guardedInSeconds = roundSeconds(
        Math.max(previousWordEndSeconds + EDGE_IN_GUARD_SECONDS, levelOnsetSeconds - leadSeconds),
      );
      const clippedRun =
        onsetWalk.resolved && firstInsideWord !== undefined
          ? untimedRunAt(level, guardedInSeconds)
          : undefined;
      // Use the quiet after a clipped breath only when it still precedes the onset.
      const quietInSeconds =
        clippedRun === undefined
          ? guardedInSeconds
          : Math.max(clippedRun.endSeconds, roundSeconds(clippedRun.endSeconds));
      return {
        id: choice.id,
        inSeconds: quietInSeconds < levelOnsetSeconds ? quietInSeconds : guardedInSeconds,
        outSeconds: roundSeconds(
          Math.min(
            levelOffsetSeconds + EDGE_OUT_GUARD_SECONDS,
            nextWordStartSeconds - EDGE_OUT_GUARD_SECONDS,
          ),
        ),
        onsetSeconds: levelOnsetSeconds,
        offsetSeconds: levelOffsetSeconds,
        previousWordEndSeconds,
        nextWordStartSeconds,
      };
    }
    // Span fallback: the measured speech span bounds win over the
    // aligner word bounds. Aligned words can stretch past the
    // measured decay (reel 15 words ending over a second after the
    // sound died), and trusting that end capped the out edge
    // inside the stretched word; the aligner bound is only the
    // fallback when no span holds the word.
    const onsetSeconds =
      firstInsideWord !== undefined
        ? (spanContaining(speechSpans, firstInsideWord.startSeconds)?.startSeconds ??
          firstInsideWord.startSeconds)
        : (spanOverlapping(speechSpans, choice.startSeconds, choice.endSeconds)?.startSeconds ??
          choice.startSeconds);
    const offsetSeconds =
      lastInsideWord !== undefined
        ? (spanContaining(speechSpans, lastInsideWord.startSeconds)?.endSeconds ??
          lastInsideWord.endSeconds)
        : (spanOverlapping(
            speechSpans,
            Math.max(choice.startSeconds, choice.endSeconds - 0.3),
            choice.endSeconds,
          )?.endSeconds ?? choice.endSeconds);
    return {
      id: choice.id,
      inSeconds: roundSeconds(
        Math.max(previousWordEndSeconds + EDGE_IN_GUARD_SECONDS, onsetSeconds - leadSeconds),
      ),
      outSeconds: roundSeconds(
        Math.min(
          offsetSeconds + EDGE_OUT_GUARD_SECONDS,
          nextWordStartSeconds - EDGE_OUT_GUARD_SECONDS,
        ),
      ),
      onsetSeconds,
      offsetSeconds,
      previousWordEndSeconds,
      nextWordStartSeconds,
    };
  });
}

/**
 * Builds one violation, attaching the word only when one caused it
 * (exact optional fields keep the finding data shape honest).
 *
 * @param segment - Segment being proved.
 * @param side - Edge that failed.
 * @param reason - What crossed the join.
 * @param edgeSeconds - Edge time in source seconds.
 * @param wordText - Spoken word across the join, when applicable.
 * @returns The violation.
 */
