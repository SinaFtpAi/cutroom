import type { ScriptLine } from '@cutwright/schema';

import { discoverLineCandidates, extendCandidateSpan } from './discovery.js';
import type { WindowCandidate } from './discovery.js';
import { inputError } from './finding.js';
import { matchTargetTokens } from './tokens.js';
import { assignUntimedRanges } from './untimed-assign.js';
import { untimedRangesFromBursts } from './untimed.js';
import { prepareWords } from './words.js';
import { roundSeconds } from './types.js';
import type {
  BridgeScoreRow,
  MatchOptions,
  MatchResult,
  MatchedLine,
  MatchedTake,
  SpeechBurst,
  TimedWord,
} from './types.js';

/**
 * Script-to-takes matching (task P4.01): find, per script line, the
 * candidate takes in the aligned words, add the takes the transcriber
 * skipped (found from the audio level, marked "words not timed"), and
 * build the `edit/takes.yaml` document the take picker loads.
 *
 * Discovery is a draft step on purpose (the take-picker skill:
 * matching is edit judgment, then the owner picks by face and energy).
 * Windows over the aligned words are scored by word coverage, precision
 * and false-start repetition; the Python `score` operation then
 * re-scores the surviving timed ranges authoritatively (coverage, false
 * starts, lead and tail silence) through {@link applyBridgeScores}.
 * Untimed ranges cannot be scored that way and stay unscored for the
 * owner to hear.
 *
 * The work lives in focused modules behind this package's public
 * exports: `tokens.ts` (word forms), `words.ts` (prepared words and
 * measures), `discovery.ts` (window search), `untimed.ts` (audio-level
 * ranges), `untimed-assign.ts` (range assignment), `document.ts` (the
 * takes file) and `boundaries.ts` (script and transcript files). This
 * module orchestrates discovery and untimed assignment and applies
 * bridge scores.
 */

/** Default candidates kept per line. A hand-fixed takes file has at
 * most seven takes per line; twelve leaves headroom for variant takes,
 * a few spurious windows from neighbouring lines' speech, and the
 * untimed ranges discovery cannot score, without offering the picker
 * a page of near-duplicates. */
const DEFAULT_MAX_CANDIDATES_PER_LINE = 12;

/**
 * Default discovery coverage floor. A short line may never be said in
 * full (its best take says three of nine script words with the rest
 * said in another line), so the floor must sit below a third; the
 * cluster rescue still applies its own floor for variant takes.
 */
const DEFAULT_MIN_COVERAGE = 0.32;

/**
 * Matches script lines to aligned words and audio-level bursts.
 *
 * @param lines - Expanded script lines (see `expandScriptLines`).
 * @param words - Aligned words in any order.
 * @param bursts - Raw speech bursts from the audio level (untimed takes).
 * @param options - Candidate cap and coverage floor overrides.
 * @returns The matched lines and the bursts no line claimed.
 * @throws {CutwrightError} `CR-E3701` for invalid options or word times.
 */
export function matchScriptToWords(
  lines: readonly ScriptLine[],
  words: readonly TimedWord[],
  bursts: readonly SpeechBurst[],
  options: MatchOptions = {},
): MatchResult {
  const maxCandidates = options.maxCandidatesPerLine ?? DEFAULT_MAX_CANDIDATES_PER_LINE;
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 99) {
    throw inputError(
      `maxCandidatesPerLine must be a whole number from 1 to 99; got ${String(maxCandidates)}.`,
      { maxCandidatesPerLine: maxCandidates },
    );
  }
  const minCoverage = options.minCoverage ?? DEFAULT_MIN_COVERAGE;
  if (!Number.isFinite(minCoverage) || minCoverage <= 0 || minCoverage > 1) {
    throw inputError(`minCoverage must be above 0 and at most 1; got ${String(minCoverage)}.`, {
      minCoverage,
    });
  }
  const preparedWords = prepareWords(words);
  // Phase one: core windows per line, no extension yet; phase two
  // extends each core to its utterance edges (see
  // `extendCandidateSpan` in `discovery.ts`).
  const coresPerLine: WindowCandidate[][] = lines.map((line) =>
    discoverLineCandidates(matchTargetTokens(line.text), preparedWords, maxCandidates, minCoverage),
  );
  // Every core word is claimed before any extension runs, so extending
  // one take stops at the first word of another take (or of a
  // neighbouring line said in the same breath) instead of swallowing it.
  // The claim carries the claiming core itself: discovery also accepts
  // weak spurious windows from neighbouring lines' speech (a line-3
  // window over line 2's words), and a word claimed only by such a
  // window must not block a stronger take's extension; see
  // `extension.ts` for how the claiming core's edges are used.
  const claimedWordCores = new Map<number, WindowCandidate>();
  for (const cores of coresPerLine) {
    for (const core of cores) {
      for (let index = core.startWord; index <= core.endWord; index += 1) {
        const claimed = claimedWordCores.get(index);
        if (claimed === undefined || core.coverage > claimed.coverage) {
          claimedWordCores.set(index, core);
        }
      }
    }
  }
  // Phase two: extend each core to its utterance edges over unclaimed
  // words, then drop duplicates two cores converge to. Each core also
  // carries its own line's cores, so a weaker variant attempt of the
  // same line (a paraphrase scores low for its own script) still
  // stops a neighbouring take's extension at its edge and its burst.
  const matchedLines: MatchedLine[] = lines.map((line, lineIndex) => {
    const targetParts = matchTargetTokens(line.text);
    const takes: MatchedTake[] = [];
    const seenSpans = new Set<string>();
    for (const core of coresPerLine[lineIndex] ?? []) {
      const extended = extendCandidateSpan(
        core,
        targetParts,
        preparedWords,
        claimedWordCores,
        coresPerLine[lineIndex] ?? [],
      );
      const spanKey = `${String(extended.startWord)}-${String(extended.endWord)}`;
      if (seenSpans.has(spanKey)) {
        continue;
      }
      seenSpans.add(spanKey);
      const firstWord = preparedWords[extended.startWord];
      const lastWord = preparedWords[extended.endWord];
      if (firstWord === undefined || lastWord === undefined) {
        continue;
      }
      takes.push({
        start: firstWord.word.start,
        end: lastWord.word.end,
        wordsNotTimed: false,
        discoveryScore: roundSeconds(extended.score),
        coverage: roundSeconds(extended.coverage),
        reasons: [],
      });
    }
    takes.sort((first, second) => first.start - second.start || first.end - second.end);
    return {
      id: line.id,
      script: line.text,
      optional: line.optional ?? false,
      takes,
    };
  });

  const untimedRanges = untimedRangesFromBursts(bursts, preparedWords);
  const unassignedBursts = assignUntimedRanges(matchedLines, untimedRanges, maxCandidates);
  for (const line of matchedLines) {
    line.takes.sort((first, second) => first.start - second.start || first.end - second.end);
  }
  return { lines: matchedLines, unassignedBursts };
}

/**
 * Applies bridge score rows to matched lines. Rows address timed takes
 * by line id and 1-based take number in stored order; a missing row or
 * a range that disagrees with the candidate sent for scoring is a
 * contract break and throws, rather than scoring the wrong take.
 *
 * @param lines - Matched lines with timed candidates in stored order.
 * @param scores - Score rows from the Python `score` operation.
 * @returns New lines with score fields on their timed takes.
 * @throws {CutwrightError} `CR-E3701` for a missing, extra or mismatched row.
 */
export function applyBridgeScores(
  lines: readonly MatchedLine[],
  scores: readonly BridgeScoreRow[],
): MatchedLine[] {
  const rowsByKey = new Map<string, BridgeScoreRow>();
  for (const row of scores) {
    const key = `${row.lineId}#${String(row.takeNumber)}`;
    if (rowsByKey.has(key)) {
      throw inputError(
        `The score operation returned two rows for line ${row.lineId} take ${String(row.takeNumber)}.`,
        {
          lineId: row.lineId,
          takeNumber: row.takeNumber,
        },
      );
    }
    rowsByKey.set(key, row);
  }
  const usedKeys = new Set<string>();
  const scoredLines = lines.map((line) => {
    let timedNumber = 0;
    const takes = line.takes.map((take) => {
      if (take.wordsNotTimed) {
        return take;
      }
      timedNumber += 1;
      const key = `${line.id}#${String(timedNumber)}`;
      const row = rowsByKey.get(key);
      if (row === undefined) {
        throw inputError(
          `The score operation returned no row for line ${line.id} take ${String(timedNumber)}.`,
          { lineId: line.id, takeNumber: timedNumber },
        );
      }
      usedKeys.add(key);
      if (Math.abs(row.start - take.start) > 0.001 || Math.abs(row.end - take.end) > 0.001) {
        throw inputError(
          `Score row for line ${line.id} take ${String(timedNumber)} does not match the candidate range it was sent.`,
          { lineId: line.id, takeNumber: timedNumber, start: take.start, end: take.end },
        );
      }
      return {
        ...take,
        score: row.score,
        coverage: row.coverage,
        silenceScore: row.silenceScore,
        repeatedPrefixWords: row.repeatedPrefixWords,
        reasons: [...row.reasons],
      };
    });
    return { ...line, takes };
  });
  if (usedKeys.size !== rowsByKey.size) {
    throw inputError('The score operation returned a row for a take that was not sent.', {
      rows: scores.length,
      used: usedKeys.size,
    });
  }
  return scoredLines;
}
