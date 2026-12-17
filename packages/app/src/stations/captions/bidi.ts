import type { CaptionHighlightView } from './types.js';

/**
 * Bidirectional display runs for the caption list (task P10.07,
 * constitution C8). The app may import only `@cutwright/schema`
 * (`plan/architecture.md` section 2), so it cannot reuse
 * `bidiRuns` from `@cutwright/text`; this module mirrors that
 * package's run rules for the list: every maximal Latin sequence
 * (Latin words, spaces, Latin digits and punctuation between Latin
 * words) is one LTR run the React list isolates in a `bdi`, a Latin
 * word carrying an attached Persian suffix starts a new run so the
 * suffix lands beside it, and highlights never split a run: they
 * travel as spans inside the run that contains them.
 *
 * Keeping the rules here, next to their only consumer, bounds the
 * mirror until a shared client-safe home exists (task report).
 */

/**
 * One highlighted span inside caption text, at absolute UTF-16
 * offsets into the text it was resolved from.
 */
export interface CaptionHighlightSpan {
  /** Start offset in the text, inclusive. */
  start: number;
  /** End offset in the text, exclusive. */
  end: number;
  /** Preset highlight tone name, when known. */
  tone?: string;
}

/**
 * One display run of caption text: its direction, the exact slice
 * it covers, and the highlight pieces intersecting it.
 */
export interface CaptionBidiRun {
  /** Run text, a slice of the input. */
  text: string;
  /** Reading direction of this run. */
  dir: 'ltr' | 'rtl';
  /** Start offset in the input text, inclusive. */
  start: number;
  /** End offset in the input text, exclusive. */
  end: number;
  /** Highlight pieces inside this run, at absolute input offsets. */
  highlights: (CaptionHighlightSpan & { text: string })[];
}

/** Tatweel (U+0640), which can join a Persian suffix to a Latin word. */
const TATWEEL = '\u0640';
/** Zero width joiner (U+200D), a format character that breaks Latin runs. */
const ZWJ = '\u200D';
/** Left-to-right mark (U+200E), a format character that breaks Latin runs. */
const LRM = '\u200E';
/** Right-to-left mark (U+200F), the explicit run break from the playbook. */
const RLM = '\u200F';
/** Zero width non-joiner (U+200C), kept inside Persian words. */
const ZWNJ = '\u200C';

/** One Unicode code point of the input, with its string offsets. */
interface TextItem {
  char: string;
  start: number;
  end: number;
}

/** One Latin token: a word, term or number before runs merge tokens. */
interface LatinToken {
  itemStart: number;
  itemEnd: number;
  start: number;
  end: number;
  hasPersianSuffix: boolean;
}

/** Punctuation that joins Latin words inside one token when flanked. */
const INTERNAL_CONNECTORS: ReadonlySet<string> = new Set(['.', "'", '\u2019', '-', '_', '/', ':']);

/**
 * Splits text into code points with their UTF-16 offsets, so emoji
 * and other surrogate pairs stay in one piece.
 *
 * @param text - Input text.
 * @returns One item per code point, in order.
 */
function splitCodePoints(text: string): TextItem[] {
  const items: TextItem[] = [];
  let offset = 0;
  for (const char of text) {
    items.push({ char, start: offset, end: offset + char.length });
    offset += char.length;
  }
  return items;
}

/**
 * Whether a single code point is a Latin letter.
 *
 * @param char - One code point.
 * @returns True for letters of the Latin script.
 */
function isLatinLetter(char: string): boolean {
  return /^\p{Script=Latin}$/u.test(char);
}

/**
 * Whether a code point is a Latin letter or ASCII digit.
 *
 * @param char - One code point.
 * @returns True when it can sit inside a Latin token.
 */
function isLatinAlphanumeric(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return isLatinLetter(char) || (codePoint >= 0x30 && codePoint <= 0x39);
}

/**
 * Whether a code point is a Persian or Arabic letter (not digits,
 * not tatweel).
 *
 * @param char - One code point.
 * @returns True for Arabic-script letters.
 */
function isArabicLetter(char: string): boolean {
  return char !== TATWEEL && /^\p{Script=Arabic}$/u.test(char) && /^\p{L}$/u.test(char);
}

/**
 * Whether a code point is a digit in a supported digit system.
 *
 * @param char - One code point.
 * @returns True for Latin, Persian or Arabic-Indic digits.
 */
function isAnyDigit(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return (
    (codePoint >= 0x30 && codePoint <= 0x39) ||
    (codePoint >= 0x660 && codePoint <= 0x669) ||
    (codePoint >= 0x6f0 && codePoint <= 0x6f9)
  );
}

/**
 * Whether a code point is an emoji or pictograph that must not be
 * glued into a Latin run.
 *
 * @param char - One code point.
 * @returns True for pictographic characters above the BMP.
 */
function isEmoji(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return (
    codePoint >= 0x1f000 ||
    (codePoint >= 0x2600 && codePoint <= 0x27bf) ||
    (codePoint >= 0x2b00 && codePoint <= 0x2bff)
  );
}

/**
 * Whether a code point sits in an Arabic Unicode block (Arabic
 * punctuation carries the Common script property, so blocks catch
 * what the script property misses).
 *
 * @param char - One code point.
 * @returns True for characters in the Arabic blocks.
 */
function isInArabicBlock(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return (
    (codePoint >= 0x0600 && codePoint <= 0x06ff) ||
    (codePoint >= 0x0750 && codePoint <= 0x077f) ||
    (codePoint >= 0x08a0 && codePoint <= 0x08ff) ||
    (codePoint >= 0xfb50 && codePoint <= 0xfdff) ||
    (codePoint >= 0xfe70 && codePoint <= 0xfeff)
  );
}

/**
 * Whether the items right after a token attach a Persian suffix
 * to it: a Persian letter directly, after ZWNJ, or after tatweel.
 *
 * @param items - Code points of the whole text.
 * @param itemEnd - Index one past the token.
 * @returns True when a Persian suffix is attached.
 */
function hasAttachedPersianSuffix(items: readonly TextItem[], itemEnd: number): boolean {
  const first = items[itemEnd];
  if (first === undefined) {
    return false;
  }
  if (isArabicLetter(first.char)) {
    return true;
  }
  if (first.char === ZWNJ) {
    const afterJoiner = items[itemEnd + 1];
    return afterJoiner !== undefined && isArabicLetter(afterJoiner.char);
  }
  if (first.char === TATWEEL) {
    let index = itemEnd;
    while (items[index]?.char === TATWEEL) {
      index += 1;
    }
    const afterTatweel = items[index];
    return afterTatweel !== undefined && isArabicLetter(afterTatweel.char);
  }
  return false;
}

/**
 * Parses one Latin token starting at a letter, digit, `@` or `#`.
 *
 * @param items - Code points of the whole text.
 * @param startIndex - Index of the first code point of the token.
 * @returns The token and the index one past its last code point.
 */
function parseLatinToken(
  items: readonly TextItem[],
  startIndex: number,
): { token: LatinToken; nextIndex: number } {
  let index = startIndex;
  const first = items[index]?.char;
  if (first === '@' || first === '#') {
    index += 1;
  }
  const consumeAlphanumeric = (): void => {
    for (;;) {
      const item = items[index];
      if (item === undefined || !isLatinAlphanumeric(item.char)) {
        return;
      }
      index += 1;
    }
  };
  consumeAlphanumeric();
  for (;;) {
    const connector = items[index]?.char;
    const following = items[index + 1]?.char;
    if (
      connector !== undefined &&
      INTERNAL_CONNECTORS.has(connector) &&
      following !== undefined &&
      isLatinAlphanumeric(following)
    ) {
      index += 1;
      consumeAlphanumeric();
      continue;
    }
    if (connector === '+' || connector === '#') {
      while (items[index]?.char === '+' || items[index]?.char === '#') {
        index += 1;
      }
      const after = items[index]?.char;
      if (after !== undefined && isLatinAlphanumeric(after)) {
        consumeAlphanumeric();
        continue;
      }
    }
    break;
  }
  const startItem = items[startIndex];
  const endItem = items[index - 1];
  if (startItem === undefined || endItem === undefined) {
    throw new Error('internal error: Latin token parse lost its boundary items.');
  }
  return {
    token: {
      itemStart: startIndex,
      itemEnd: index,
      start: startItem.start,
      end: endItem.end,
      hasPersianSuffix: hasAttachedPersianSuffix(items, index),
    },
    nextIndex: index,
  };
}

/**
 * Finds every Latin token in the text, in order.
 *
 * @param items - Code points of the whole text.
 * @returns Latin tokens in text order.
 */
function findLatinTokens(items: readonly TextItem[]): LatinToken[] {
  const tokens: LatinToken[] = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (item === undefined) {
      break;
    }
    const following = items[index + 1]?.char;
    const startsToken =
      isLatinAlphanumeric(item.char) ||
      ((item.char === '@' || item.char === '#') &&
        following !== undefined &&
        isLatinAlphanumeric(following));
    if (!startsToken) {
      index += 1;
      continue;
    }
    const parsed = parseLatinToken(items, index);
    tokens.push(parsed.token);
    index = parsed.nextIndex;
  }
  return tokens;
}

/**
 * Whether the gap between two Latin tokens may join them into one
 * run: only spaces and punctuation, with no format character, no
 * Persian script, no digit and no emoji in between.
 *
 * @param items - Code points of the whole text.
 * @param previous - The earlier token.
 * @param next - The later token.
 * @returns True when the gap keeps both tokens in one LTR run.
 */
function isMergeableGap(
  items: readonly TextItem[],
  previous: LatinToken,
  next: LatinToken,
): boolean {
  for (const item of items.slice(previous.itemEnd, next.itemStart)) {
    const char = item.char;
    if (char === ZWNJ || char === ZWJ || char === LRM || char === RLM || char === TATWEEL) {
      return false;
    }
    if (
      isArabicLetter(char) ||
      isInArabicBlock(char) ||
      isAnyDigit(char) ||
      isLatinAlphanumeric(char) ||
      isEmoji(char)
    ) {
      return false;
    }
    if (!/^[\s\p{P}\p{S}]$/u.test(char)) {
      return false;
    }
  }
  return true;
}

/**
 * Merges Latin tokens into maximal run spans. A token carrying an
 * attached Persian suffix starts a new span, as does a token after
 * an unmergeable gap.
 *
 * @param items - Code points of the whole text.
 * @param tokens - Latin tokens in text order.
 * @returns Maximal Latin run spans in text order.
 */
function mergeLatinTokens(
  items: readonly TextItem[],
  tokens: readonly LatinToken[],
): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let previousToken: LatinToken | undefined;
  for (const token of tokens) {
    const openSpan = spans[spans.length - 1];
    if (
      openSpan !== undefined &&
      previousToken !== undefined &&
      (token.start === previousToken.end ||
        (!token.hasPersianSuffix && isMergeableGap(items, previousToken, token)))
    ) {
      openSpan.end = token.end;
    } else {
      spans.push({ start: token.start, end: token.end });
    }
    previousToken = token;
  }
  return spans;
}

/**
 * Clamps highlight spans to a text length: non-finite, empty and
 * inverted spans are dropped, the rest are truncated to whole
 * offsets, clipped to the text and sorted.
 *
 * @param textLength - Length of the text the spans refer to.
 * @param highlights - Highlight spans as supplied by the caller.
 * @returns Clamped highlight spans in text order.
 */
function clampHighlightSpans(
  textLength: number,
  highlights: readonly CaptionHighlightSpan[],
): CaptionHighlightSpan[] {
  const clamped: CaptionHighlightSpan[] = [];
  for (const highlight of highlights) {
    if (!Number.isFinite(highlight.start) || !Number.isFinite(highlight.end)) {
      continue;
    }
    const start = Math.trunc(Math.min(Math.max(highlight.start, 0), textLength));
    const end = Math.trunc(Math.min(Math.max(highlight.end, 0), textLength));
    if (end <= start) {
      continue;
    }
    clamped.push({
      start,
      end,
      ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
    });
  }
  clamped.sort((left, right) => left.start - right.start || left.end - right.end);
  return clamped;
}

/**
 * Builds one run with the highlight pieces that intersect it.
 *
 * @param text - The full input text.
 * @param start - Run start offset.
 * @param end - Run end offset.
 * @param dir - Run direction.
 * @param highlights - Clamped highlight spans for the whole text.
 * @returns The run, with absolute highlight offsets.
 */
function makeRun(
  text: string,
  start: number,
  end: number,
  dir: CaptionBidiRun['dir'],
  highlights: readonly CaptionHighlightSpan[],
): CaptionBidiRun {
  const pieces: CaptionBidiRun['highlights'] = [];
  for (const highlight of highlights) {
    const pieceStart = Math.max(highlight.start, start);
    const pieceEnd = Math.min(highlight.end, end);
    if (pieceEnd > pieceStart) {
      pieces.push({
        start: pieceStart,
        end: pieceEnd,
        text: text.slice(pieceStart, pieceEnd),
        ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
      });
    }
  }
  return { text: text.slice(start, end), dir, start, end, highlights: pieces };
}

/**
 * Resolves highlighted phrases to spans in one line of text.
 * Identical phrases consume successive occurrences in order, so a
 * second highlight of the same phrase colours the next occurrence
 * instead of restating the first. A phrase with no unconsumed
 * occurrence (or an empty phrase) refuses the whole resolution.
 *
 * @param text - Line text the highlights belong to.
 * @param highlights - Phrase highlights in order.
 * @returns One span per highlight, or undefined when any is absent.
 */
export function resolveCaptionHighlightSpans(
  text: string,
  highlights: readonly CaptionHighlightView[],
): CaptionHighlightSpan[] | undefined {
  const spans: CaptionHighlightSpan[] = [];
  const searchFromByPhrase = new Map<string, number>();
  for (const highlight of highlights) {
    if (highlight.text.length === 0) {
      return undefined;
    }
    const searchFrom = searchFromByPhrase.get(highlight.text) ?? 0;
    const start = text.indexOf(highlight.text, searchFrom);
    if (start < 0) {
      return undefined;
    }
    searchFromByPhrase.set(highlight.text, start + highlight.text.length);
    spans.push({
      start,
      end: start + highlight.text.length,
      ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
    });
  }
  return spans;
}

/**
 * Resolves highlighted phrases independently for display (audit
 * #5b m4): each phrase consumes its next occurrence, and a phrase
 * with no unconsumed occurrence (or an empty phrase) is skipped on
 * its own instead of dropping every other highlight. The strict
 * {@link resolveCaptionHighlightSpans} stays the validation gate;
 * display keeps the highlights that do resolve.
 *
 * @param text - Line text the highlights belong to.
 * @param highlights - Phrase highlights in order.
 * @returns One span per resolved highlight, in order.
 */
function resolveCaptionHighlightSpansPerPhrase(
  text: string,
  highlights: readonly CaptionHighlightView[],
): CaptionHighlightSpan[] {
  const spans: CaptionHighlightSpan[] = [];
  const searchFromByPhrase = new Map<string, number>();
  for (const highlight of highlights) {
    if (highlight.text.length === 0) {
      continue;
    }
    const searchFrom = searchFromByPhrase.get(highlight.text) ?? 0;
    const start = text.indexOf(highlight.text, searchFrom);
    if (start < 0) {
      continue;
    }
    searchFromByPhrase.set(highlight.text, start + highlight.text.length);
    spans.push({
      start,
      end: start + highlight.text.length,
      ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
    });
  }
  return spans;
}

/**
 * Splits caption text into ordered display runs. Each maximal
 * Latin sequence is one LTR run; highlights never split a run and
 * are returned as pieces inside the runs they intersect; a word
 * carrying a Persian suffix starts a new run beside its suffix.
 * Everything else forms RTL runs. Concatenating the run texts
 * returns the input. A highlight phrase missing from the text
 * contributes no piece; the lint in `./captions.js` names it.
 *
 * @param text - Caption text in logical order.
 * @param highlights - Highlight phrases in the text.
 * @returns Runs tiling the input.
 */
export function captionBidiRuns(
  text: string,
  highlights: readonly CaptionHighlightView[] = [],
): CaptionBidiRun[] {
  const resolved = resolveCaptionHighlightSpansPerPhrase(text, highlights);
  const clamped = clampHighlightSpans(text.length, resolved);
  const items = splitCodePoints(text);
  const latinSpans = mergeLatinTokens(items, findLatinTokens(items));
  const runs: CaptionBidiRun[] = [];
  let cursor = 0;
  for (const span of latinSpans) {
    if (span.start > cursor) {
      runs.push(makeRun(text, cursor, span.start, 'rtl', clamped));
    }
    runs.push(makeRun(text, span.start, span.end, 'ltr', clamped));
    cursor = span.end;
  }
  if (cursor < text.length) {
    runs.push(makeRun(text, cursor, text.length, 'rtl', clamped));
  }
  return runs;
}
