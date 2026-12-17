/**
 * Said-versus-script diff (P13.10, F-136; `plan/factory.md` section 6,
 * `plan/architecture.md` section 11): turns each reworded script line into a
 * pending `script`-station feedback note whose `response_diff` marks it with
 * `kind: "script"` and `source: "said-vs-script"`.
 *
 * Folds mirror `packages/takes/src/tokens.ts` and alignment mirrors
 * `packages/app/src/stations/script/diff.ts`, because the learn package has
 * no workspace dependencies (P13.05).
 */

import type { FeedbackEventRow, FeedbackEventTable } from './feedback/index.js';

/** `response_diff.kind` marker; the frozen table vocabulary has no `script` kind. */
export const SAID_VS_SCRIPT_EVENT_KIND = 'script' as const;

/** `response_diff.source` marker that tells a said-versus-script event apart. */
export const SAID_VS_SCRIPT_SOURCE = 'said-vs-script' as const;

/** The voice-diff check pads picks by 0.05 s so edge-clipped words are not reported missing. */
const PICK_EDGE_TOLERANCE_SECONDS = 0.05;

/** Zero width non-joiner (نیم‌فاصله), part of Persian spelling. */
const ZWNJ = '\u200C';

/** Arabic yeh and kaf, folded to the Persian letters Persian writes. */
const ARABIC_TO_PERSIAN: Readonly<Record<string, string>> = {
  '\u064A': '\u06CC',
  '\u0643': '\u06A9',
};

/** Arabic combining diacritics that never change which word was said. */
const DIACRITIC_PATTERN =
  /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED]/u;

/** Tatweel (kashida), dropped like the diacritics. */
const TATWEEL = '\u0640';

/** Characters a matching key keeps: letters, digits, marks, whitespace and ZWNJ. */
const KEEP_CHARACTER = /[\p{L}\p{N}\p{M}\s\u200C]/u;

/** One aligned word of the source recording, in source seconds. */
export interface SaidVsScriptWord {
  text: string;
  start: number;
  end: number;
}

/** One script line as the said-versus-script comparison reads it. */
export interface SaidVsScriptLine {
  /** Script line id, such as `17a` or `3+4`. */
  id: string;
  text: string;
}

/** The picked take of one script line, in source seconds (`edit/takes.yaml`). */
export interface SaidVsScriptPick {
  lineId: string;
  start: number;
  end: number;
}

/** Input for {@link diffSaidAgainstScript} and {@link recordSaidVsScriptFeedback}. */
export interface SaidVsScriptInput {
  editId: string;
  formatId?: string | null | undefined;
  /** The approver who approved the takes. */
  authorId: string;
  lines: readonly SaidVsScriptLine[];
  /** Approved picked takes, one per line that has one. */
  picks: readonly SaidVsScriptPick[];
  /** Aligned spoken words of the source recording, in any order. */
  words: readonly SaidVsScriptWord[];
}

/** One script line whose picked take does not say the written words. */
export interface SaidVsScriptDifference {
  lineId: string;
  script: string;
  /** What the picked take says, in spoken order. */
  said: string;
  /** Written words the take does not say, in script order. */
  removedWords: readonly string[];
  /** Spoken words the script does not write, in spoken order. */
  addedWords: readonly string[];
  pick: SaidVsScriptPick;
}

/** Aligned words inside one picked take window, restored to spoken order. */
function wordsInPick(
  words: readonly SaidVsScriptWord[],
  pick: SaidVsScriptPick,
): SaidVsScriptWord[] {
  return words
    .filter(
      (word) =>
        word.start >= pick.start - PICK_EDGE_TOLERANCE_SECONDS &&
        word.start <= pick.end + PICK_EDGE_TOLERANCE_SECONDS,
    )
    .sort((first, second) => first.start - second.start || first.end - second.end);
}

/** One alignment step over the two sub-token streams, in stream order. */
type AlignStep =
  | { kind: 'match'; scriptIndex: number; saidIndex: number }
  | { kind: 'missing'; scriptIndex: number }
  | { kind: 'extra'; saidIndex: number };

/**
 * Aligns script and said sub-token streams by longest common subsequence.
 * Ties consume a said token (extra) before a script token (missing), as the
 * script station does: a substitution reads as missing-then-extra.
 */
function alignSubTokens(scriptKeys: readonly string[], saidKeys: readonly string[]): AlignStep[] {
  // Scripts are short, so the full table stays small and the backtrack can read it.
  const rows: number[][] = [new Array<number>(saidKeys.length + 1).fill(0)];
  for (let scriptIndex = 1; scriptIndex <= scriptKeys.length; scriptIndex += 1) {
    const previousRow = rows[scriptIndex - 1] ?? [];
    const row = new Array<number>(saidKeys.length + 1).fill(0);
    for (let saidIndex = 1; saidIndex <= saidKeys.length; saidIndex += 1) {
      row[saidIndex] =
        scriptKeys[scriptIndex - 1] === saidKeys[saidIndex - 1]
          ? (previousRow[saidIndex - 1] ?? 0) + 1
          : Math.max(previousRow[saidIndex] ?? 0, row[saidIndex - 1] ?? 0);
    }
    rows.push(row);
  }

  const reversed: AlignStep[] = [];
  let scriptIndex = scriptKeys.length;
  let saidIndex = saidKeys.length;
  while (scriptIndex > 0 || saidIndex > 0) {
    if (
      scriptIndex > 0 &&
      saidIndex > 0 &&
      scriptKeys[scriptIndex - 1] === saidKeys[saidIndex - 1] &&
      (rows[scriptIndex]?.[saidIndex] ?? 0) === (rows[scriptIndex - 1]?.[saidIndex - 1] ?? 0) + 1
    ) {
      reversed.push({ kind: 'match', scriptIndex: scriptIndex - 1, saidIndex: saidIndex - 1 });
      scriptIndex -= 1;
      saidIndex -= 1;
    } else if (
      scriptIndex > 0 &&
      (saidIndex === 0 ||
        (rows[scriptIndex - 1]?.[saidIndex] ?? 0) > (rows[scriptIndex]?.[saidIndex - 1] ?? 0))
    ) {
      reversed.push({ kind: 'missing', scriptIndex: scriptIndex - 1 });
      scriptIndex -= 1;
    } else {
      reversed.push({ kind: 'extra', saidIndex: saidIndex - 1 });
      saidIndex -= 1;
    }
  }
  return reversed.reverse();
}

/** One display word's span of sub-token keys. */
interface WordKeySpan {
  start: number;
  count: number;
}

/**
 * Take-matching folds, then split at ZWNJ so «می‌خواهم» lines up with the
 * aligner writing «می» and «خواهم» as two words. Mirrors `matchTargetTokens`
 * in `packages/takes/src/tokens.ts`; keep the two in step.
 */
function wordKeys(word: string): string[] {
  let kept = '';
  for (const character of word.normalize('NFKC')) {
    const mapped = ARABIC_TO_PERSIAN[character] ?? character;
    const codePoint = mapped.codePointAt(0);
    if (
      mapped === TATWEEL ||
      DIACRITIC_PATTERN.test(mapped) ||
      codePoint === undefined ||
      !KEEP_CHARACTER.test(mapped)
    ) {
      continue;
    }
    // Persian and Arabic-Indic digits fold to ASCII: ASR may write «۱۴۰۰»
    // or «١٤٠٠» where the script writes «1400».
    if (codePoint >= 0x06f0 && codePoint <= 0x06f9) {
      kept += String.fromCharCode(codePoint - 0x06f0 + 48);
    } else if (codePoint >= 0x0660 && codePoint <= 0x0669) {
      kept += String.fromCharCode(codePoint - 0x0660 + 48);
    } else {
      kept += mapped;
    }
  }
  return kept
    .toLowerCase()
    .split(ZWNJ)
    .filter((part) => part.length > 0);
}

/** Flattens display words into keys and per-word spans. */
function flattenWordKeys(words: readonly string[]): { keys: string[]; spans: WordKeySpan[] } {
  const keys: string[] = [];
  const spans = words.map((word) => {
    const start = keys.length;
    const parts = wordKeys(word);
    keys.push(...parts);
    return { start, count: parts.length };
  });
  return { keys, spans };
}

/** Display words not fully matched; a keyless (punctuation-only) word counts as matched. */
function unmatchedWords(
  words: readonly string[],
  spans: readonly WordKeySpan[],
  matchedKeys: ReadonlySet<number>,
): string[] {
  return words.filter((_, wordIndex) => {
    const span = spans[wordIndex];
    if (span === undefined) {
      return false;
    }
    for (let offset = 0; offset < span.count; offset += 1) {
      if (!matchedKeys.has(span.start + offset)) {
        return true;
      }
    }
    return false;
  });
}

/** Event text: both wordings in guillemets, then removed and added words; no dash (C8). */
function wordingFeedbackText(difference: SaidVsScriptDifference): string {
  const sentences = [
    `Line ${difference.lineId}: the script says «${difference.script}», the take says «${difference.said}».`,
  ];
  if (difference.removedWords.length > 0) {
    sentences.push(`Not said: ${difference.removedWords.join(', ')}.`);
  }
  if (difference.addedWords.length > 0) {
    sentences.push(`Added: ${difference.addedWords.join(', ')}.`);
  }
  return sentences.join(' ');
}

/**
 * Compares each script line with what was said on its picked take and returns
 * one difference per reworded line, in script order. Blank lines, lines
 * without a pick, and picks with no aligned words (an untimed take, where
 * "nothing matched" says nothing about wording) are skipped.
 *
 * @param input - Script lines, picked takes and aligned words.
 * @returns The reworded lines with their removed and added words.
 */
export function diffSaidAgainstScript(input: SaidVsScriptInput): SaidVsScriptDifference[] {
  const picksByLine = new Map(input.picks.map((pick) => [pick.lineId, pick]));
  const differences: SaidVsScriptDifference[] = [];
  for (const line of input.lines) {
    if (line.text.trim().length === 0) {
      continue;
    }
    const pick = picksByLine.get(line.id);
    if (pick === undefined || pick.end <= pick.start) {
      continue;
    }
    const saidWords = wordsInPick(input.words, pick);
    if (saidWords.length === 0) {
      continue;
    }

    const scriptDisplay = line.text.split(/\s+/u).filter((word) => word.length > 0);
    const saidDisplay = saidWords.map((word) => word.text);
    const scriptStream = flattenWordKeys(scriptDisplay);
    const saidStream = flattenWordKeys(saidDisplay);
    const steps = alignSubTokens(scriptStream.keys, saidStream.keys);

    // Fold sub-token steps back onto display words: a script word is said
    // only when all its keys matched, and a spoken word is extra when any
    // of its keys stayed unmatched.
    const matchedScriptKeys = new Set<number>();
    const matchedSaidKeys = new Set<number>();
    for (const step of steps) {
      if (step.kind === 'match') {
        matchedScriptKeys.add(step.scriptIndex);
        matchedSaidKeys.add(step.saidIndex);
      }
    }
    const removedWords = unmatchedWords(scriptDisplay, scriptStream.spans, matchedScriptKeys);
    const addedWords = unmatchedWords(saidDisplay, saidStream.spans, matchedSaidKeys);
    if (removedWords.length === 0 && addedWords.length === 0) {
      continue;
    }
    differences.push({
      lineId: line.id,
      script: line.text,
      said: saidDisplay.join(' '),
      removedWords,
      addedWords,
      pick,
    });
  }
  return differences;
}

/**
 * Records one pending `script`-station note per reworded line (see
 * {@link diffSaidAgainstScript}) so the learning pass reads it as open feedback.
 *
 * @param table - Feedback sink the events are recorded into.
 * @param input - Script lines, picked takes, aligned words and owner fields.
 * @returns The recorded rows, in script order.
 */
export async function recordSaidVsScriptFeedback(
  table: Pick<FeedbackEventTable, 'record'>,
  input: SaidVsScriptInput,
): Promise<FeedbackEventRow[]> {
  const rows: FeedbackEventRow[] = [];
  for (const difference of diffSaidAgainstScript(input)) {
    rows.push(
      await table.record({
        editId: input.editId,
        formatId: input.formatId,
        station: 'script',
        kind: 'note',
        authorId: input.authorId,
        topic: 'other',
        text: wordingFeedbackText(difference),
        responseDiff: {
          source: SAID_VS_SCRIPT_SOURCE,
          kind: SAID_VS_SCRIPT_EVENT_KIND,
          lineId: difference.lineId,
          script: difference.script,
          said: difference.said,
          removedWords: [...difference.removedWords],
          addedWords: [...difference.addedWords],
          // Source seconds of the picked take, kept for replay and follow-up;
          // seconds live only in open JSON.
          pick: { start: difference.pick.start, end: difference.pick.end },
        },
      }),
    );
  }
  return rows;
}

/**
 * Whether a stored row is a said-versus-script event: a `script`-station note
 * carrying the `said-vs-script` response marker.
 *
 * @param row - Stored feedback row.
 * @returns True for a script-wording event.
 */
export function isSaidVsScriptFeedback(row: FeedbackEventRow): boolean {
  return (
    row.station === 'script' &&
    row.kind === 'note' &&
    row.responseDiff?.source === SAID_VS_SCRIPT_SOURCE &&
    row.responseDiff.kind === SAID_VS_SCRIPT_EVENT_KIND
  );
}
