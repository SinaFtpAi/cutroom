import { isLatinScriptToken, persianNumberWord } from './tokens.js';
import { effectiveTargetTokens } from './words.js';
import type { PreparedWord } from './words.js';
import { BURST_GAP_SECONDS, WINDOW_GAP_SECONDS, scoreWindowSpan } from './windows.js';
import type { WindowCandidate } from './windows.js';

/**
 * Candidate extension for take matching (task P4.01): extending an
 * accepted core window to the edges of its utterance. The window
 * search itself lives in `windows.ts`; the cluster rescue near a
 * line's strong candidates lives in `cluster-rescue.ts`.
 */

/** Coverage at or above which a candidate anchors a line cluster. */
export const STRONG_COVERAGE = 0.6;

/** Most Latin-driven extension steps allowed on one side of a core. */
const MAX_LATIN_STEPS_PER_SIDE = 1;

/**
 * Extends an accepted candidate to the edges of its utterance. The
 * best window can start after the take's first word (an ASR spelling
 * variant of the script word, or the spoken form of a Latin script
 * token) and can end before its last word the same way, so extension
 * walks outward while script tokens remain unmatched by counted
 * (Persian) words, stopping at the first word claimed by a candidate
 * core at least as strong as this one, at a gap the window search
 * itself would not span (`WINDOW_GAP_SECONDS`), or at a restart of
 * the line. A claimed word belongs to another take, including a
 * neighbouring line said in the same breath, and extending over it
 * would swallow that take; the claimed map is the union of every
 * line's core indexes with their strongest claiming cores, built in
 * `match.ts` before any extension runs. The stop applies when the
 * walk reaches the claiming core's near edge (its last word walking
 * backward, its first word walking forward): inside a claiming core
 * the same speech may serve both lines (reel 15's whole line 17 take
 * and its part 17a overlap), while weak spurious cores (windows over
 * a neighbouring line's speech that barely pass the floor) claim
 * their words too weakly to stop a stronger take. Cores of this
 * same line are the exception to that coverage gate: a variant take
 * of the same line paraphrases the script, so its core can score
 * below this take's while still being a separate attempt (reel 15
 * line 11's second take), and the burst on the other side of a long
 * pause holding such a core is that attempt's utterance, never this
 * take's continuation, however closely its opening word resembles
 * a still-unmatched script token. A take can pause between its
 * first word and the rest (reel 15 line 1B words sit 1.87 s apart
 * inside one take), which is exactly the edge the best window misses,
 * so extension may cross a pause longer than the burst gap, but only
 * onto a word related to a still-unmatched script token (the same
 * word, a prefix variant such as «سایت» for «سایتم», or a digit word
 * for its Persian number word): an unrelated word across a long pause
 * is the previous attempt's tail, not this take's edge. A restart
 * stop needs the span to open with the line's first counted token, so
 * a repeated clause inside a variant take (reel 15 line 5 opens with
 * «داخل», then says «داخل نسخه» again) does not stop extension. A
 * window that already says every counted script token never extends,
 * so a merged breath (reel 15 lines 3 and 4 said in one breath) keeps
 * its boundary word.
 *
 * Latin script tokens the Persian ASR transliterates can never match,
 * so once every counted token is said they may drive at most
 * {@link MAX_LATIN_STEPS_PER_SIDE} step on each side: the spoken form
 * of a leading or trailing Latin token is the single adjacent word.
 * Without that bound a line containing a Latin token would keep
 * extending over neighbouring speech on both sides.
 *
 * @param candidate - The accepted core window.
 * @param targetParts - Script target tokens of the line.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @param claimedWordCores - Strongest claiming core per word index, over all lines' cores.
 * @param sameLineCores - This line's own cores, whose near edges and bursts stop extension regardless of their coverage.
 * @returns The extended candidate, rescored over its emitted span.
 */
export function extendCandidateSpan(
  candidate: WindowCandidate,
  targetParts: readonly string[],
  preparedWords: readonly PreparedWord[],
  claimedWordCores: ReadonlyMap<number, WindowCandidate>,
  sameLineCores: readonly WindowCandidate[] = [],
): WindowCandidate {
  const remaining = new Map<string, number>();
  for (const part of targetParts) {
    remaining.set(part, (remaining.get(part) ?? 0) + 1);
  }
  for (let index = candidate.startWord; index <= candidate.endWord; index += 1) {
    const prepared = preparedWords[index];
    if (prepared !== undefined) {
      for (const token of prepared.expandedTokens) {
        const left = remaining.get(token) ?? 0;
        if (left > 0) {
          remaining.set(token, left - 1);
        }
      }
    }
  }
  const effective = effectiveTargetTokens(targetParts);
  const hasEffectiveRemaining = (): boolean =>
    effective.some((part) => (remaining.get(part) ?? 0) > 0);
  const hasLatinRemaining = (): boolean =>
    targetParts.some((part) => isLatinScriptToken(part) && (remaining.get(part) ?? 0) > 0);
  const consume = (tokens: readonly string[]): void => {
    for (const token of tokens) {
      const left = remaining.get(token) ?? 0;
      if (left > 0) {
        remaining.set(token, left - 1);
      }
    }
  };
  let { startWord, endWord } = candidate;
  const boundaryTokens = (): { first: string | undefined; last: string | undefined } => ({
    first: preparedWords[startWord]?.expandedTokens[0],
    last: preparedWords[endWord]?.expandedTokens[0],
  });
  const firstCountedToken = effective[0];
  // This line's other cores, by word index: their edges stop the walk
  // outright, and a burst holding any of their words is a separate
  // attempt of this line, so a long pause into such a burst is never
  // crossed (see the docstring). A core with this candidate's exact
  // span is a duplicate of the same speech, not a neighbour.
  const sameLineCoreWords = new Set<number>();
  const sameLineCoreStarts = new Set<number>();
  const sameLineCoreEnds = new Set<number>();
  for (const otherCore of sameLineCores) {
    if (otherCore === candidate) {
      continue;
    }
    if (otherCore.startWord === candidate.startWord && otherCore.endWord === candidate.endWord) {
      continue;
    }
    sameLineCoreStarts.add(otherCore.startWord);
    sameLineCoreEnds.add(otherCore.endWord);
    for (let index = otherCore.startWord; index <= otherCore.endWord; index += 1) {
      sameLineCoreWords.add(index);
    }
  }
  // Whether the burst starting at the adjacent word (walking outward
  // until the next burst-sized gap) holds a word of another core of
  // this line.
  const adjacentBurstHasSameLineCore = (adjacentWord: number, direction: 1 | -1): boolean => {
    let index = adjacentWord;
    while (index >= 0 && index < preparedWords.length) {
      if (sameLineCoreWords.has(index)) {
        return true;
      }
      const nextIndex = index + direction;
      const currentWord = preparedWords[index]?.word;
      const nextWord = preparedWords[nextIndex]?.word;
      if (currentWord === undefined || nextWord === undefined) {
        break;
      }
      const gapSeconds =
        direction === 1 ? nextWord.start - currentWord.end : currentWord.start - nextWord.end;
      if (gapSeconds >= BURST_GAP_SECONDS) {
        break;
      }
      index = nextIndex;
    }
    return false;
  };
  // A restart replays the line from its first counted word: the span
  // opens with that word and the next word outward repeats it. (The
  // span's last word repeating proves nothing: common endings such as
  // «میشه» close both a false start and the take itself on reel 15.)
  const isRestart = (tokens: readonly string[]): boolean => {
    const { first } = boundaryTokens();
    return (
      first !== undefined && first === firstCountedToken && tokens.some((token) => token === first)
    );
  };
  // Whether a word could still be one of this line's unmatched words:
  // the same token, a prefix variant either way, or a digit token whose
  // Persian number word is still unmatched (and the reverse).
  const isRelatedToRemaining = (tokens: readonly string[]): boolean =>
    tokens.some((token) => {
      for (const [remainingToken, count] of remaining) {
        if (count <= 0) {
          continue;
        }
        if (token === remainingToken) {
          return true;
        }
        const shorter = token.length < remainingToken.length ? token : remainingToken;
        const longer = token.length < remainingToken.length ? remainingToken : token;
        if (shorter.length >= 2 && longer.startsWith(shorter)) {
          return true;
        }
        if (
          persianNumberWord(token) === remainingToken ||
          persianNumberWord(remainingToken) === token
        ) {
          return true;
        }
      }
      return false;
    });
  // Backward: a step counts against the Latin budget only when no
  // counted token remains, so counted tokens drive extension freely
  // and Latin tokens add at most one extra word on this side.
  let latinStepsBackward = 0;
  while (startWord > 0) {
    if (sameLineCoreEnds.has(startWord - 1)) {
      break;
    }
    const claimingBackward = claimedWordCores.get(startWord - 1);
    if (
      claimingBackward?.endWord === startWord - 1 &&
      claimingBackward.coverage >= candidate.coverage
    ) {
      break;
    }
    const effectiveRemaining = hasEffectiveRemaining();
    if (
      !effectiveRemaining &&
      (latinStepsBackward >= MAX_LATIN_STEPS_PER_SIDE || !hasLatinRemaining())
    ) {
      break;
    }
    const current = preparedWords[startWord];
    const previous = preparedWords[startWord - 1];
    if (current === undefined || previous === undefined) {
      break;
    }
    const backwardGapSeconds = current.word.start - previous.word.end;
    if (backwardGapSeconds > WINDOW_GAP_SECONDS) {
      break;
    }
    if (
      backwardGapSeconds >= BURST_GAP_SECONDS &&
      adjacentBurstHasSameLineCore(startWord - 1, -1)
    ) {
      break;
    }
    if (backwardGapSeconds >= BURST_GAP_SECONDS && !isRelatedToRemaining(previous.expandedTokens)) {
      break;
    }
    if (isRestart(previous.expandedTokens)) {
      break;
    }
    if (!effectiveRemaining) {
      latinStepsBackward += 1;
    }
    startWord -= 1;
    consume(previous.expandedTokens);
  }
  let latinStepsForward = 0;
  while (endWord < preparedWords.length - 1) {
    if (sameLineCoreStarts.has(endWord + 1)) {
      break;
    }
    const claimingForward = claimedWordCores.get(endWord + 1);
    if (
      claimingForward?.startWord === endWord + 1 &&
      claimingForward.coverage >= candidate.coverage
    ) {
      break;
    }
    const effectiveRemaining = hasEffectiveRemaining();
    if (
      !effectiveRemaining &&
      (latinStepsForward >= MAX_LATIN_STEPS_PER_SIDE || !hasLatinRemaining())
    ) {
      break;
    }
    const current = preparedWords[endWord];
    const next = preparedWords[endWord + 1];
    if (current === undefined || next === undefined) {
      break;
    }
    const forwardGapSeconds = next.word.start - current.word.end;
    if (forwardGapSeconds > WINDOW_GAP_SECONDS) {
      break;
    }
    if (forwardGapSeconds >= BURST_GAP_SECONDS && adjacentBurstHasSameLineCore(endWord + 1, 1)) {
      break;
    }
    if (forwardGapSeconds >= BURST_GAP_SECONDS && !isRelatedToRemaining(next.expandedTokens)) {
      break;
    }
    if (isRestart(next.expandedTokens)) {
      break;
    }
    if (!effectiveRemaining) {
      latinStepsForward += 1;
    }
    endWord += 1;
    consume(next.expandedTokens);
  }
  if (startWord === candidate.startWord && endWord === candidate.endWord) {
    return candidate;
  }
  // Coverage and score describe the emitted range, not the core: the
  // boundary words extension just added are said words of this take.
  return scoreWindowSpan(targetParts, preparedWords, startWord, endWord);
}
