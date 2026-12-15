/**
 * Said-versus-script diff (P13.10, F-136; `plan/factory.md` section 6,
 * `plan/architecture.md` section 11): after the takes of an edit are
 * approved, each script line is compared with what the approver picked
 * on its take, and every reworded line becomes one script-wording
 * feedback event, so the learning pass can propose script-playbook rules
 * about the creator's own wording.
 *
 * Wording is compared with the same folds the take matching uses
 * (`packages/takes/src/tokens.ts`), mirrored here because the learn
 * package has no workspace dependencies (P13.05 keeps it that way), and
 * aligned by longest common subsequence as the script station's
 * transcript view does (`packages/app/src/stations/script/diff.ts`,
 * which this package may not import).
 *
 * The `feedback_events.kind` vocabulary is frozen to `note`,
 * `direct-change`, `redo` and `approve`, so a script-wording event is a
 * `note` at the `script` station whose `response_diff` carries
 * `kind: "script"` and `source: "said-vs-script"`;
 * {@link isSaidVsScriptFeedback} is the learning pass's selector.
 */

import type { FeedbackEventRow, FeedbackEventTable } from './feedback/index.js';

/**
 * The feedback kind said-versus-script records in its response document.
 * The frozen table vocabulary has no `script` kind, so the row stores
 * `note` and this value marks the wording event (see the module note).
 */
export const SAID_VS_SCRIPT_EVENT_KIND = 'script' as const;

/** The `response_diff.source` marker that tells a said-versus-script event apart. */
export const SAID_VS_SCRIPT_SOURCE = 'said-vs-script' as const;

/**
 * Seconds a spoken word may sit outside the picked take window and still
 * belong to it. Copied from Studio's `voice-diff` tool, which pads each
 * pick by 0.05 s so a word the aligner clips at the take edge is not
 * reported missing.
 */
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

/**
 * One aligned word of the source recording, in source seconds, as the
 * align node writes it.
 */
export interface SaidVsScriptWord {
  /** The spoken word, without surrounding spaces. */
  text: string;
  /** Where the word starts, in source seconds. */
  start: number;
  /** Where the word ends, in source seconds. */
  end: number;
}

/** One script line as the said-versus-script comparison reads it. */
export interface SaidVsScriptLine {
  /** Script line id, such as `17a` or `3+4`. */
  id: string;
  /** The line as written in the script. */
  text: string;
}

/** The picked take of one script line, in source seconds (`edit/takes.yaml`). */
export interface SaidVsScriptPick {
  /** Script line the take belongs to. */
  lineId: string;
  /** Take start in source seconds. */
  start: number;
  /** Take end in source seconds. */
  end: number;
}

/** Input for {@link diffSaidAgainstScript} and {@link recordSaidVsScriptFeedback}. */
export interface SaidVsScriptInput {
  /** Edit the feedback events belong to. */
  editId: string;
  /** Format the events belong to, when known. */
  formatId?: string | null | undefined;
  /** Author of the events: the approver who approved the takes. */
  authorId: string;
  /** Script lines in reading order. */
  lines: readonly SaidVsScriptLine[];
  /** Approved picked takes, one per line that has one. */
  picks: readonly SaidVsScriptPick[];
  /** Aligned spoken words of the source recording, in any order. */
  words: readonly SaidVsScriptWord[];
}

/** One script line whose picked take does not say the written words. */
export interface SaidVsScriptDifference {
  /** Script line id the difference belongs to. */
  lineId: string;
  /** The line as written in the script. */
  script: string;
  /** What the picked take says, in spoken order. */
  said: string;
  /** Written words the take does not say, in script order. */
  removedWords: readonly string[];
  /** Spoken words the script does not write, in spoken order. */
  addedWords: readonly string[];
  /** The picked take window the words were read from, in source seconds. */
  pick: SaidVsScriptPick;
}

/**
 * Splits text into its display words, in reading order.
 *
 * @param text - Script line or spoken text.
 * @returns The words, without whitespace.
 */
function displayWords(text: string): string[] {
  return text.split(/\s+/u).filter((word) => word.length > 0);
}

/**
 * The aligned words inside one picked take window: the word's start must
 * sit inside the window padded by {@link PICK_EDGE_TOLERANCE_SECONDS}
 * (Studio's `voice-diff` rule), restored to spoken order.
 *
 * @param words - Aligned words of the source recording.
 * @param pick - The picked take window in source seconds.
 * @returns The window's words in spoken order.
 */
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
 * Aligns the script and said sub-token streams by longest common
 * subsequence. Ties break toward consuming a said token (an extra word)
 * before a script token (a missing word), the script station's tie-break:
 * a substituted word reads as missing-then-extra at the same place.
 *
 * @param scriptKeys - Script sub-token keys in reading order.
 * @param saidKeys - Said sub-token keys in spoken order.
 * @returns The alignment steps in order.
 */
function alignSubTokens(scriptKeys: readonly string[], saidKeys: readonly string[]): AlignStep[] {
  // Scripts are short (a few hundred words), so the full table stays
  // small and the backtrack walk can read it.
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
  /** Index of the word's first key in the sub-token stream. */
  start: number;
  /** How many keys the word contributes. */
  count: number;
}

/**
 * One display word's matching key: the take-matching folds applied, then
 * split at the ZWNJ so «می‌خواهم» lines up with the aligner writing «می»
 * and «خواهم» as two words. Mirrors `matchTargetTokens` in
 * `packages/takes/src/tokens.ts` (the learn package stays
 * dependency-free); keep the two in step.
 *
 * @param word - One display word.
 * @returns The keys in order; empty for a punctuation-only word.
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
    // Persian and Arabic-Indic digits fold to ASCII: the ASR may write
    // «۱۴۰۰» or «١٤٠٠» where the script writes «1400».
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

/**
 * Flattens display words into their key stream and per-word spans, so a
 * display word is marked by which of its keys matched.
 *
 * @param words - Display words in reading order.
 * @returns The flattened keys and one span per word.
 */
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

/**
 * Whether every key of one display word's span was matched. A word with
 * no keys (pure punctuation) counts as matched, so it never invents a
 * wording difference.
 *
 * @param span - The word's key span.
 * @param matchedKeys - Key indices the alignment matched.
 * @returns True when all of the word's keys matched.
 */
function spanMatched(span: WordKeySpan, matchedKeys: ReadonlySet<number>): boolean {
  for (let offset = 0; offset < span.count; offset += 1) {
    if (!matchedKeys.has(span.start + offset)) {
      return false;
    }
  }
  return true;
}

/**
 * The text a script-wording event carries: the line and both wordings in
 * guillemets, then the words missing from the take and added to it. Plain
 * words only; no em or en dash (constitution C8, product hazard).
 *
 * @param difference - One line's wording difference.
 * @returns The event text.
 */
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
 * Compares each script line with what was said on its picked take and
 * returns one difference per reworded line, in script order. A blank
 * line, a line without a pick, or a picked window with no aligned words
 * (an untimed take, where "nothing matched" says nothing about wording)
 * is skipped.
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

    const scriptDisplay = displayWords(line.text);
    const saidDisplay = saidWords.map((word) => word.text);
    const scriptStream = flattenWordKeys(scriptDisplay);
    const saidStream = flattenWordKeys(saidDisplay);
    const steps = alignSubTokens(scriptStream.keys, saidStream.keys);

    // Fold the sub-token steps back onto display words: a script word is
    // said only when all its keys matched, and a spoken word is extra
    // when any of its keys stayed unmatched.
    const matchedScriptKeys = new Set<number>();
    const matchedSaidKeys = new Set<number>();
    for (const step of steps) {
      if (step.kind === 'match') {
        matchedScriptKeys.add(step.scriptIndex);
        matchedSaidKeys.add(step.saidIndex);
      }
    }
    const removedWords = scriptDisplay.filter((_, wordIndex) => {
      const span = scriptStream.spans[wordIndex];
      return span !== undefined && !spanMatched(span, matchedScriptKeys);
    });
    const addedWords = saidDisplay.filter((_, wordIndex) => {
      const span = saidStream.spans[wordIndex];
      return span !== undefined && !spanMatched(span, matchedSaidKeys);
    });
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
 * Records one script-wording feedback event per reworded line (see
 * {@link diffSaidAgainstScript}). The events are notes at the `script`
 * station, pending until the next decision on that station, so the
 * learning pass reads them as open feedback.
 *
 * @param table - Feedback sink the events are recorded into: the table's
 *   `record` method.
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
          // Source seconds of the picked take, kept for the replay and
          // the owner's follow-up; seconds live only in open JSON.
          pick: { start: difference.pick.start, end: difference.pick.end },
        },
      }),
    );
  }
  return rows;
}

/**
 * Whether a stored feedback row is a said-versus-script wording event: a
 * `script`-station note carrying the `said-vs-script` response marker.
 * The learning pass selects these rows by this check.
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
