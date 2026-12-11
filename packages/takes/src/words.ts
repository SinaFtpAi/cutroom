import { inputError } from './finding.js';
import { VERB_PREFIXES, ZWNJ, isLatinScriptToken, rawMatchTokens } from './tokens.js';
import type { TimedWord } from './types.js';

/**
 * Aligned-word preparation for the discovery window search (task
 * P4.01): validation at the matching boundary, the token expansions
 * spoken variants need, and the coverage and false-start measures
 * windows are judged by.
 */

/**
 * One aligned word prepared for the window search: the matching tokens
 * its suspect alternatives expand to, its raw token count, and its raw
 * tokens in Ghost-key form (ZWNJ removed) for false-start detection.
 */
export interface PreparedWord {
  /** The word with its times. */
  word: TimedWord;
  /** Matching tokens including prefix-split alternatives. */
  expandedTokens: string[];
  /** Raw token count before alternatives (the precision denominator). */
  rawCount: number;
  /** Raw tokens with ZWNJ removed, for the false-start check. */
  rawJoinedTokens: string[];
}

/**
 * Prepares one word's matching tokens. A word written with ZWNJ
 * contributes its parts and its joined form; a word the ASR wrote with
 * the می/نمی prefix joined to the stem also contributes the split
 * parts, because the script writes the prefix across a ZWNJ.
 *
 * @param word - The aligned word to prepare.
 * @returns The prepared word.
 */
function prepareWord(word: TimedWord): PreparedWord {
  const trimmed = word.text.trim();
  const rawTokens = rawMatchTokens(trimmed);
  const expandedTokens: string[] = [];
  for (const token of rawTokens) {
    if (token.includes(ZWNJ)) {
      for (const part of token.split(ZWNJ)) {
        if (part.length > 0) {
          expandedTokens.push(part);
        }
      }
      expandedTokens.push(token.split(ZWNJ).join(''));
      continue;
    }
    expandedTokens.push(token);
    for (const prefix of VERB_PREFIXES) {
      if (token.startsWith(prefix) && token.length > prefix.length) {
        expandedTokens.push(prefix, token.slice(prefix.length));
        break;
      }
    }
  }
  return {
    word: { text: trimmed, start: word.start, end: word.end },
    expandedTokens,
    rawCount: rawTokens.length,
    rawJoinedTokens: rawTokens
      .map((token) => token.split(ZWNJ).join(''))
      .filter((token) => token.length > 0),
  };
}

/**
 * Validates and prepares the aligned words: blank words dropped, times
 * checked finite, nonnegative and positive-duration (the bridge score
 * operation refuses anything else), spoken order restored by start
 * time.
 *
 * @param words - Aligned words from the transcript boundary.
 * @returns The prepared words in spoken order.
 * @throws {CutroomError} `CR-E3701` for a word with impossible times.
 */
export function prepareWords(words: readonly TimedWord[]): PreparedWord[] {
  const cleaned: TimedWord[] = [];
  for (const word of words) {
    if (word.text.trim().length === 0) {
      continue;
    }
    if (
      !Number.isFinite(word.start) ||
      !Number.isFinite(word.end) ||
      word.start < 0 ||
      word.end <= word.start
    ) {
      throw inputError(`Aligned word "${word.text}" has impossible times.`, {
        start: word.start,
        end: word.end,
      });
    }
    cleaned.push(word);
  }
  cleaned.sort((first, second) => first.start - second.start || first.end - second.end);
  return cleaned.map(prepareWord);
}

/**
 * The target tokens discovery coverage counts: Latin script tokens
 * excluded when any Persian token exists (see `isLatinScriptToken`),
 * because the Persian ASR can never say them back in Latin script.
 *
 * @param targetParts - Script target tokens from `matchTargetTokens`.
 * @returns The tokens coverage is measured over.
 */
export function effectiveTargetTokens(targetParts: readonly string[]): string[] {
  const persianTarget = targetParts.filter((part) => !isLatinScriptToken(part));
  return persianTarget.length > 0 ? persianTarget : [...targetParts];
}

/**
 * Word coverage of a window: the share of the effective target tokens
 * the window says in script order, measured as the longest common
 * subsequence (LCS) between the target tokens and the window's
 * expanded tokens flattened in spoken order. A repeated script word
 * needs the take to say it twice, and a word said out of order cannot
 * match backwards; spelling alternatives (the split «می» of «میلی»)
 * are just extra tokens the subsequence may skip, so they cannot
 * consume a later script word the way a greedy scan would.
 *
 * Order matters for discovery: a window straddling two takes can say
 * the same words as a clean take with fewer unmatched words inside it
 * (reel 15 line 2B: the window from «سرور» of one take to «سایتم» of the
 * next), and unordered multiset coverage scores that spanning window
 * above both clean takes, whose suppression then loses them. Counting
 * only in-order matches drops the wrapping word, so the clean takes
 * win. The Python bridge score keeps its unordered Ghost coverage as
 * the authority for ordering picks; this measure only ranks discovery
 * windows.
 *
 * @param targetParts - Script target tokens from `matchTargetTokens`.
 * @param expandedWords - Per-word matching tokens of the window, in spoken order.
 * @returns The coverage share and how many target tokens matched in order.
 */
export function tokenCoverage(
  targetParts: readonly string[],
  expandedWords: readonly (readonly string[])[],
): { coverage: number; matched: number } {
  const effectiveTarget = effectiveTargetTokens(targetParts);
  if (effectiveTarget.length === 0) {
    return { coverage: 0, matched: 0 };
  }
  // LCS length with one rolling row, filled left to right: each cell
  // reads the previous row's value above it (`diag` keeps that row's
  // left neighbour before the cell is overwritten) and this row's left
  // neighbour just written.
  const row = new Uint16Array(effectiveTarget.length + 1);
  for (const wordTokens of expandedWords) {
    for (const token of wordTokens) {
      let diagonal = 0;
      for (let targetIndex = 1; targetIndex <= effectiveTarget.length; targetIndex += 1) {
        const above = row[targetIndex] ?? 0;
        row[targetIndex] =
          token === effectiveTarget[targetIndex - 1]
            ? diagonal + 1
            : Math.max(above, row[targetIndex - 1] ?? 0);
        diagonal = above;
      }
    }
  }
  const matched = row[effectiveTarget.length] ?? 0;
  return { coverage: matched / effectiveTarget.length, matched };
}

/**
 * How many leading tokens repeat as a false start (the Ghost rule): an
 * immediately repeated run of one to four tokens, or a one-token
 * fragment the next token completes.
 *
 * @param tokens - The window's raw tokens in Ghost-key form.
 * @returns The number of leading words to discount, or 0.
 */
export function repeatedPrefixLength(tokens: readonly string[]): number {
  const longestRun = Math.min(4, Math.floor(tokens.length / 2));
  for (let runLength = 1; runLength <= longestRun; runLength += 1) {
    let repeats = true;
    for (let index = 0; index < runLength; index += 1) {
      if (tokens[index] !== tokens[index + runLength]) {
        repeats = false;
        break;
      }
    }
    if (repeats) {
      return runLength;
    }
  }
  const first = tokens[0];
  const second = tokens[1];
  if (
    first !== undefined &&
    second !== undefined &&
    first.length >= 2 &&
    second.startsWith(first) &&
    first !== second
  ) {
    return 1;
  }
  return 0;
}
