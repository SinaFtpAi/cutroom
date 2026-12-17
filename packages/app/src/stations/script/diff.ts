import type { ScriptLine } from '@cutwright/schema';

import type { TranscriptWordView } from './types.js';

/**
 * The transcript lined up against the script (task P10.05, F-111;
 * `plan/factory.md` section 3 station 1): after intake the spoken
 * words sit beside the script lines with mismatched words marked,
 * so the approver sees at a glance what was said differently from
 * what was written.
 *
 * The comparison keys mirror the take-matching tokenization
 * (`packages/takes/src/tokens.ts`, which this package may not
 * import): NFKC, Arabic yeh and kaf folded to Persian, Persian and
 * Arabic-Indic digits folded to ASCII, Latin lowercased, Arabic
 * diacritics and tatweel dropped, punctuation dropped, ZWNJ kept.
 * Alignment runs over ZWNJ-split sub-tokens on both sides, so a
 * script word such as «می‌خواهم» lines up with the aligner writing
 * «می» «خواهم» as two words; a display word is marked said only
 * when every one of its sub-tokens matched. A word the aligner
 * joined across the ZWNJ shows as a mismatch here: the visual diff
 * stays honest about what is on screen, and discovery-grade
 * matching stays with take matching (P4.01).
 *
 * Alignment is a longest-common-subsequence pass over the script
 * and transcript sub-token streams. Scripts are short (a reel is a
 * few hundred spoken words), so the quadratic table stays small.
 */

/** Zero width non-joiner (نیم‌فاصله), part of Persian spelling. */
const ZWNJ = '\u200C';

/** Arabic letters Persian writes with its own: yeh and kaf. */
const ARABIC_TO_PERSIAN: Readonly<Record<string, string>> = {
  '\u064A': '\u06CC',
  '\u0643': '\u06A9',
};

/**
 * Arabic combining diacritic ranges the comparison drops: vowel
 * marks and annotation marks that never change which word was said
 * (the same ranges the take-matching tokenizer defines).
 */
const DIACRITIC_RANGES: readonly (readonly [number, number])[] = [
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0670, 0x0670],
  [0x06d6, 0x06dc],
  [0x06df, 0x06e8],
  [0x06ea, 0x06ed],
];

/** Tatweel (kashida), dropped like the diacritics. */
const TATWEEL = '\u0640';

/** Characters a matching token keeps: letters, digits, marks, whitespace and ZWNJ. */
const KEEP_TOKEN_CHARACTER = /[\p{L}\p{N}\p{M}\s\u200C]/u;

/**
 * How one script word fared against the transcript.
 */
export interface MarkedScriptWord {
  /** The word as written in the script. */
  text: string;
  /** `said` when the transcript says it, `missing` when it does not. */
  mark: 'said' | 'missing';
}

/**
 * How one spoken transcript word fared against the script.
 */
export interface MarkedTranscriptWord {
  /** The word as the aligner heard it. */
  text: string;
  /** `said` when the script writes it, `extra` when it does not. */
  mark: 'said' | 'extra';
  /** Where the word starts, in source seconds. */
  start: number;
  /** Where the word ends, in source seconds. */
  end: number;
}

/**
 * One script line with its marked words on both sides.
 */
export interface ScriptLineDiff {
  /** The script line as written. */
  line: ScriptLine;
  /** Its words, in reading order, marked against the transcript. */
  scriptWords: MarkedScriptWord[];
  /** The spoken words assigned to this line, in spoken order. */
  transcriptWords: MarkedTranscriptWord[];
}

/**
 * Whether a code point is an Arabic combining diacritic.
 *
 * @param codePoint - Unicode code point of one character.
 * @returns True when the code point sits in a diacritic range.
 */
function isArabicDiacritic(codePoint: number): boolean {
  return DIACRITIC_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high);
}

/**
 * Folds one character for comparison: Arabic yeh and kaf become the
 * Persian letters and Persian or Arabic-Indic digits become ASCII.
 *
 * @param character - One code point of the input text.
 * @returns The folded character.
 */
function foldCharacter(character: string): string {
  const mapped = ARABIC_TO_PERSIAN[character];
  if (mapped !== undefined) {
    return mapped;
  }
  const codePoint = character.codePointAt(0);
  if (codePoint !== undefined && codePoint >= 0x06f0 && codePoint <= 0x06f9) {
    return String.fromCodePoint(codePoint - 0x06f0 + 48);
  }
  if (codePoint !== undefined && codePoint >= 0x0660 && codePoint <= 0x0669) {
    return String.fromCodePoint(codePoint - 0x0660 + 48);
  }
  return character;
}

/**
 * The folded form of one word before any ZWNJ handling: NFKC,
 * letter and digit folds applied, punctuation, diacritics and
 * tatweel dropped, Latin lowercased, ZWNJ intact.
 *
 * @param word - One display word.
 * @returns The folded word (possibly empty for pure punctuation).
 */
function foldWord(word: string): string {
  const kept: string[] = [];
  for (const character of word.normalize('NFKC')) {
    const folded = foldCharacter(character);
    if (folded === TATWEEL) {
      continue;
    }
    const codePoint = folded.codePointAt(0);
    if (codePoint !== undefined && isArabicDiacritic(codePoint)) {
      continue;
    }
    if (KEEP_TOKEN_CHARACTER.test(folded)) {
      kept.push(folded);
    }
  }
  return kept.join('').toLowerCase();
}

/**
 * The comparison key of one display word: its folded form with the
 * ZWNJ joins removed, so «می‌خواهم» and «میخواهم» share the key
 * «میخواهم». Alignment itself expands ZWNJ words into sub-tokens
 * (see the module note); this one-word key is what tests and simple
 * callers compare.
 *
 * @param word - One display word.
 * @returns The matching key, empty for pure punctuation.
 */
export function matchKey(word: string): string {
  return foldWord(word).split(ZWNJ).join('').replaceAll(/\s+/gu, '');
}

/**
 * The alignment sub-tokens of one display word: its folded form
 * split at the ZWNJ, so a ZWNJ compound contributes the spoken
 * pieces the aligner writes as separate words.
 *
 * @param word - One display word.
 * @returns The sub-token keys in order (empty for pure punctuation).
 */
function subTokens(word: string): string[] {
  return foldWord(word)
    .split(ZWNJ)
    .filter((part) => part.length > 0);
}

/**
 * Splits line text into its display words, in reading order.
 *
 * @param text - The script line text.
 * @returns The display words.
 */
function displayWords(text: string): string[] {
  return text.split(/\s+/u).filter((word) => word.length > 0);
}

/**
 * One script sub-token in the alignment stream.
 */
interface ScriptSubToken {
  /** The matching key. */
  key: string;
  /** Index of its script line. */
  lineIndex: number;
  /** Index of its display word within the line. */
  wordIndex: number;
}

/**
 * One transcript sub-token in the alignment stream.
 */
interface TranscriptSubToken {
  /** The matching key. */
  key: string;
  /** Index of its transcript word. */
  wordIndex: number;
}

/**
 * One alignment step, in stream order.
 */
type AlignOp =
  | { kind: 'match'; scriptIndex: number; transcriptIndex: number }
  | { kind: 'missing'; scriptIndex: number }
  | { kind: 'extra'; transcriptIndex: number };

/**
 * Aligns the script and transcript sub-token streams by longest
 * common subsequence. Ties break toward consuming a transcript
 * token (an extra word) before a script token (a missing word)
 * while backtracking from the end. Backtracking visits steps in
 * reverse order, so this yields missing-then-extra in forward
 * order: a substituted word reads as missing-then-extra at the
 * same place, and the extra lands on the missing word's line
 * instead of the previous line.
 *
 * @param scriptKeys - The script sub-token keys in reading order.
 * @param transcriptKeys - The transcript sub-token keys in spoken order.
 * @returns The alignment steps in order.
 */
function alignTokenStreams(scriptKeys: string[], transcriptKeys: string[]): AlignOp[] {
  // dp[i][j] holds the LCS length of the first i script and first
  // j transcript keys. The full table stays because the backtrack
  // walk reads it; at script sizes (a few hundred words per side)
  // that is a few hundred thousand cells at most.
  const rows: number[][] = [new Array<number>(transcriptKeys.length + 1).fill(0)];
  for (let i = 1; i <= scriptKeys.length; i += 1) {
    const previousRow = rows[i - 1] ?? [];
    const row = new Array<number>(transcriptKeys.length + 1).fill(0);
    for (let j = 1; j <= transcriptKeys.length; j += 1) {
      row[j] =
        scriptKeys[i - 1] === transcriptKeys[j - 1]
          ? (previousRow[j - 1] ?? 0) + 1
          : Math.max(previousRow[j] ?? 0, row[j - 1] ?? 0);
    }
    rows.push(row);
  }

  const reversed: AlignOp[] = [];
  let i = scriptKeys.length;
  let j = transcriptKeys.length;
  while (i > 0 || j > 0) {
    if (
      i > 0 &&
      j > 0 &&
      scriptKeys[i - 1] === transcriptKeys[j - 1] &&
      (rows[i]?.[j] ?? 0) === (rows[i - 1]?.[j - 1] ?? 0) + 1
    ) {
      reversed.push({ kind: 'match', scriptIndex: i - 1, transcriptIndex: j - 1 });
      i -= 1;
      j -= 1;
    } else if (i > 0 && (j === 0 || (rows[i - 1]?.[j] ?? 0) > (rows[i]?.[j - 1] ?? 0))) {
      reversed.push({ kind: 'missing', scriptIndex: i - 1 });
      i -= 1;
    } else {
      reversed.push({ kind: 'extra', transcriptIndex: j - 1 });
      j -= 1;
    }
  }
  return reversed.reverse();
}

/**
 * Lines the transcript up against the script and marks every word
 * on both sides. Words said before the first script word belong to
 * the first line; words said after the last script word belong to
 * the last line; with no script lines there is nothing to mark.
 *
 * @param lines - The script lines in reading order.
 * @param words - The aligned transcript words in spoken order.
 * @returns One diff per script line, in script order.
 */
export function alignScriptTranscript(
  lines: readonly ScriptLine[],
  words: readonly TranscriptWordView[],
): ScriptLineDiff[] {
  if (lines.length === 0) {
    return [];
  }

  // Build both sub-token streams with their owners, keeping each
  // display word's sub-token span so marks fold back onto words.
  const scriptSubs: ScriptSubToken[] = [];
  const scriptWordSpans: { lineIndex: number; start: number; count: number }[][] = lines.map(
    () => [],
  );
  lines.forEach((line, lineIndex) => {
    displayWords(line.text).forEach((word, wordIndex) => {
      const start = scriptSubs.length;
      for (const key of subTokens(word)) {
        scriptSubs.push({ key, lineIndex, wordIndex });
      }
      (scriptWordSpans[lineIndex] as { lineIndex: number; start: number; count: number }[]).push({
        lineIndex,
        start,
        count: scriptSubs.length - start,
      });
    });
  });

  const transcriptSubs: TranscriptSubToken[] = [];
  const transcriptWordSpans: { start: number; count: number }[] = [];
  for (const [wordIndex, word] of words.entries()) {
    const start = transcriptSubs.length;
    for (const key of subTokens(word.text)) {
      transcriptSubs.push({ key, wordIndex });
    }
    transcriptWordSpans.push({ start, count: transcriptSubs.length - start });
  }

  const ops = alignTokenStreams(
    scriptSubs.map((sub) => sub.key),
    transcriptSubs.map((sub) => sub.key),
  );

  const matchedScript = new Set<number>();
  const matchedTranscript = new Set<number>();
  const transcriptSubLine = new Map<number, number>();
  // Words said between script words belong to the line being
  // consumed at that point; before the first, currentLine stays 0.
  let currentLine = 0;
  for (const op of ops) {
    if (op.kind === 'match') {
      matchedScript.add(op.scriptIndex);
      matchedTranscript.add(op.transcriptIndex);
      currentLine = scriptSubs[op.scriptIndex]?.lineIndex ?? currentLine;
      transcriptSubLine.set(op.transcriptIndex, currentLine);
    } else if (op.kind === 'missing') {
      currentLine = scriptSubs[op.scriptIndex]?.lineIndex ?? currentLine;
    } else {
      transcriptSubLine.set(op.transcriptIndex, currentLine);
    }
  }

  const diffs: ScriptLineDiff[] = lines.map((line, lineIndex) => {
    const scriptWords: MarkedScriptWord[] = displayWords(line.text).map((word, wordIndex) => {
      const span = scriptWordSpans[lineIndex]?.[wordIndex];
      let said = span !== undefined && span.count > 0;
      if (span !== undefined) {
        for (let offset = 0; offset < span.count; offset += 1) {
          if (!matchedScript.has(span.start + offset)) {
            said = false;
          }
        }
      }
      return { text: word, mark: said ? 'said' : 'missing' };
    });
    return { line, scriptWords, transcriptWords: [] };
  });

  words.forEach((word, wordIndex) => {
    const span = transcriptWordSpans[wordIndex];
    let said = span !== undefined && span.count > 0;
    let lineIndex = 0;
    if (span !== undefined) {
      for (let offset = 0; offset < span.count; offset += 1) {
        if (!matchedTranscript.has(span.start + offset)) {
          said = false;
        }
      }
      lineIndex = transcriptSubLine.get(span.start) ?? 0;
    }
    const diff = diffs[lineIndex];
    if (diff !== undefined) {
      diff.transcriptWords.push({
        text: word.text,
        mark: said ? 'said' : 'extra',
        start: word.start,
        end: word.end,
      });
    }
  });

  return diffs;
}

/**
 * Counts the mismatched display words across all line diffs.
 *
 * @param diffs - The per-line diffs from {@link alignScriptTranscript}.
 * @returns How many script words were not said and how many spoken
 * words are not in the script.
 */
export function countMismatches(diffs: readonly ScriptLineDiff[]): {
  missing: number;
  extra: number;
} {
  let missing = 0;
  let extra = 0;
  for (const diff of diffs) {
    for (const word of diff.scriptWords) {
      if (word.mark === 'missing') {
        missing += 1;
      }
    }
    for (const word of diff.transcriptWords) {
      if (word.mark === 'extra') {
        extra += 1;
      }
    }
  }
  return { missing, extra };
}
