import { ZWNJ } from './normalize.js';

/**
 * Bidirectional run splitting for Persian captions (constitution C8).
 *
 * A caption line is read right to left, so every maximal Latin sequence
 * (Latin words, spaces, Latin digits and punctuation between Latin words)
 * must travel as one isolated LTR run. Splitting such a sequence around
 * a highlight or a space lets the RTL line reorder it, which is how
 * "hard code" used to read backwards in Studio. Highlights therefore
 * never break a run here: they are reported as spans inside the run that
 * contains them, for the caption block to colour in place.
 *
 * The one deliberate break inside a Latin sequence is a Latin word with
 * an attached Persian suffix: when "agent plan" carries the suffix on
 * "plan", the run breaks before "plan" so the suffix, which sits outside
 * the run, lands beside "plan" and not beside "agent". An explicit RLM
 * (U+200F) in the text forces the same kind of break.
 */

/**
 * Reading direction of one bidi run. Neutral text between runs (spaces,
 * punctuation, emoji, Persian words) belongs to RTL runs, matching the
 * Persian paragraph direction captions are written in.
 */
export type BidiDirection = 'ltr' | 'rtl';

/**
 * One highlighted span inside caption text. Offsets are JavaScript string
 * indices (UTF-16 code units) into the text passed to {@link bidiRuns},
 * with `end` exclusive, exactly as `String.prototype.indexOf` and
 * `slice` use them. `tone` is the preset highlight name (bad, safe, blue,
 * brand, or a creator tone) when the caller knows one.
 */
export interface HighlightSpan {
  /** Start offset in the input text, inclusive. */
  start: number;
  /** End offset in the input text, exclusive. */
  end: number;
  /** Preset highlight tone name, when known. */
  tone?: string;
}

/**
 * One maximal run of caption text sharing a direction. Runs tile the
 * input in order: concatenating their `text` fields returns the input,
 * and `start`/`end` are its offsets in that input.
 */
export interface BidiRun {
  /** Run text, a slice of the input. */
  text: string;
  /** Reading direction of this run. */
  dir: BidiDirection;
  /** Start offset in the input text, inclusive. */
  start: number;
  /** End offset in the input text, exclusive. */
  end: number;
  /** Highlight spans intersecting this run, at absolute input offsets. */
  highlights: HighlightSpan[];
}

/**
 * The input span of one maximal Latin sequence, before runs are built.
 * `digits.ts` uses the same spans to protect Latin terms from digit
 * conversion, so the definition of a Latin run lives in exactly one place.
 */
export interface LatinRunSpan {
  /** Start offset in the input text, inclusive. */
  start: number;
  /** End offset in the input text, exclusive. */
  end: number;
  /** Whether the span contains at least one Latin letter. */
  hasLatinLetter: boolean;
}

/** Tatweel (U+0640), which can join a Persian suffix to a Latin word. */
const TATWEEL = '\u0640';
/** Zero width joiner (U+200D), a format character that breaks Latin runs. */
const ZWJ = '\u200D';
/** Left-to-right mark (U+200E), a format character that breaks Latin runs. */
const LRM = '\u200E';
/** Right-to-left mark (U+200F), the explicit run break from the playbook. */
const RLM = '\u200F';

/** One Unicode code point of the input, with its string offsets. */
interface TextItem {
  char: string;
  start: number;
  end: number;
}

/**
 * One Latin token: a word, term or number made of Latin letters and
 * digits, with internal punctuation such as the dot in a version number.
 */
interface LatinToken {
  /** Index of the first code point of the token. */
  itemStart: number;
  /** Index one past the last code point of the token. */
  itemEnd: number;
  /** Start offset in the input text. */
  start: number;
  /** End offset in the input text. */
  end: number;
  /** Whether the token contains at least one Latin letter. */
  hasLatinLetter: boolean;
  /** Whether a Persian suffix is attached directly after the token. */
  hasPersianSuffix: boolean;
}

/** Punctuation that joins Latin words inside one token when flanked. */
const INTERNAL_CONNECTORS: ReadonlySet<string> = new Set(['.', "'", '\u2019', '-', '_', '/', ':']);

/**
 * Splits text into code points with their UTF-16 offsets, so emoji and
 * other surrogate pairs stay in one piece while offsets remain the
 * indices `slice` understands.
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
 * Whether a single code point is a Latin letter or ASCII digit.
 *
 * @param char - One code point.
 * @returns True when the character can sit inside a Latin token.
 */
function isLatinAlphanumeric(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return isLatinLetter(char) || (codePoint >= 0x30 && codePoint <= 0x39);
}

/**
 * Whether a single code point is a Persian or Arabic letter. Digits and
 * tatweel are script-mates but not letters, so they are excluded.
 *
 * @param char - One code point.
 * @returns True for Arabic-script letters.
 */
function isArabicLetter(char: string): boolean {
  return char !== TATWEEL && /^\p{Script=Arabic}$/u.test(char) && /^\p{L}$/u.test(char);
}

/**
 * Whether a single code point is a digit in any of the three systems.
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
 * Whether a single code point is an emoji or pictograph that must not be
 * glued into a Latin run. ASCII characters are never emoji here even
 * though some carry the Extended_Pictographic property.
 *
 * @param char - One code point.
 * @returns True for pictographic characters above the BMP and common symbols.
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
 * Whether a code point sits in an Arabic Unicode block. Arabic
 * punctuation such as U+061F carries the Common script property, so the
 * block ranges catch what the script property misses.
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
 * Whether the items right after a token attach a Persian suffix to it:
 * a Persian letter directly, after ZWNJ, or after tatweel characters.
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
  let hasLatinLetter = false;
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
      if (isLatinLetter(item.char)) {
        hasLatinLetter = true;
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
      hasLatinLetter,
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
 * Whether the gap between two Latin tokens may join them into one run:
 * only spaces and punctuation, with no format character (ZWNJ, ZWJ, RLM
 * or LRM), no Persian script, no digit and no emoji in between.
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
 * attached Persian suffix starts a new span, as does a token after an
 * unmergeable gap.
 *
 * @param items - Code points of the whole text.
 * @param tokens - Latin tokens in text order.
 * @returns Maximal Latin run spans in text order.
 */
function mergeLatinTokens(
  items: readonly TextItem[],
  tokens: readonly LatinToken[],
): LatinRunSpan[] {
  const spans: LatinRunSpan[] = [];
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
      openSpan.hasLatinLetter = openSpan.hasLatinLetter || token.hasLatinLetter;
    } else {
      spans.push({ start: token.start, end: token.end, hasLatinLetter: token.hasLatinLetter });
    }
    previousToken = token;
  }
  return spans;
}

/**
 * Computes the spans of the maximal Latin sequences in a text, using the
 * same merging rules as {@link bidiRuns}. Display code relies on this so
 * a Latin run means the same thing in both modules.
 *
 * @param text - Input text.
 * @returns Latin run spans in text order.
 */
export function latinRunSpans(text: string): LatinRunSpan[] {
  const items = splitCodePoints(text);
  return mergeLatinTokens(items, findLatinTokens(items));
}

/**
 * One Latin token span: a single word, term fragment or number made of
 * Latin letters and digits, before any merging into visual runs.
 */
export interface LatinTokenSpan {
  /** Start offset in the input text, inclusive. */
  start: number;
  /** End offset in the input text, exclusive. */
  end: number;
  /** Whether the token contains at least one Latin letter. */
  hasLatinLetter: boolean;
}

/**
 * Computes the spans of the individual Latin tokens in a text, without
 * merging them into visual runs. `convertDigits` relies on this (plus
 * its version-pattern rule) so a quantity standing after a Latin word
 * converts even though display merges both into one run.
 *
 * @param text - Input text.
 * @returns Latin token spans in text order.
 */
export function latinTokenSpans(text: string): LatinTokenSpan[] {
  const items = splitCodePoints(text);
  return findLatinTokens(items).map((token) => ({
    start: token.start,
    end: token.end,
    hasLatinLetter: token.hasLatinLetter,
  }));
}

/**
 * Clamps highlight spans to a text length: non-finite, empty and inverted
 * spans are dropped, the rest are truncated to whole offsets, clipped to
 * the text and sorted. Overlapping spans are kept as separate spans.
 *
 * @param textLength - Length of the text the spans refer to.
 * @param highlights - Highlight spans as supplied by the caller.
 * @returns Clamped highlight spans in text order.
 */
export function clampHighlightSpans(
  textLength: number,
  highlights: readonly HighlightSpan[],
): HighlightSpan[] {
  const clamped: HighlightSpan[] = [];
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
  dir: BidiDirection,
  highlights: readonly HighlightSpan[],
): BidiRun {
  const pieces: HighlightSpan[] = [];
  for (const highlight of highlights) {
    const pieceStart = Math.max(highlight.start, start);
    const pieceEnd = Math.min(highlight.end, end);
    if (pieceEnd > pieceStart) {
      pieces.push({
        start: pieceStart,
        end: pieceEnd,
        ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
      });
    }
  }
  return { text: text.slice(start, end), dir, start, end, highlights: pieces };
}

/**
 * Splits caption text into ordered bidi runs.
 *
 * Each maximal Latin sequence (words, spaces, Latin digits and
 * punctuation between Latin words) is one LTR run. Highlights never split
 * a run: they are returned as spans inside the runs they intersect, so a
 * caption block can colour one word of "skill Superpowers" while keeping
 * the whole sequence in a single isolated element. Persian suffixes
 * attached to a Latin word stay outside its run, and a word carrying such
 * a suffix starts a new run so the suffix stays beside it. Everything
 * else, including Persian text, Persian digits, emoji and trailing
 * punctuation, forms RTL runs.
 *
 * @param text - Caption text in logical order.
 * @param highlights - Highlight spans in the text, clamped as needed.
 * @returns Runs tiling the input: concatenating their texts returns it.
 */
export function bidiRuns(text: string, highlights: readonly HighlightSpan[] = []): BidiRun[] {
  const clamped = clampHighlightSpans(text.length, highlights);
  const spans = latinRunSpans(text);
  const runs: BidiRun[] = [];
  let cursor = 0;
  for (const span of spans) {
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
