import { latinTokenSpans } from './bidi.js';
import type { LatinTokenSpan } from './bidi.js';

/**
 * Digit conversion for Persian captions (constitution C8).
 *
 * A creator preset picks a digit style (`language.digits`: `persian` or
 * `latin`). Converting changes only digit glyphs outside protected Latin
 * terms: digits glued to Latin letters (SQLite3, the 4 in 4K) and a
 * version number right after a Latin word (Windows 11, Python 3.12) are
 * part of the term and never touched. Protection works on individual
 * Latin tokens, not on the merged visual runs `bidiRuns` isolates for
 * display, so a quantity after a Latin word (`Docker 1,000 کاربر دارد`)
 * still converts as a Persian quantity: a thousands-grouped number is a
 * quantity, never a version. A thousands separator (a Latin comma or
 * the Persian separator U+066C) between two digits is dropped while
 * converting, because Persian numbers are written without one (the
 * separator reversed in Studio reel 15); a separator that is not between
 * digits is ordinary punctuation and stays.
 */

/**
 * Digit system a preset asks user-visible text to use. The two values
 * match the preset key `language.digits` in `packages/schema`.
 */
export type DigitStyle = 'persian' | 'latin';

/** First code point of the Latin digit range starting at zero. */
const LATIN_DIGIT_ZERO = 0x30;
/** First code point of the Arabic-Indic digit range starting at zero. */
const ARABIC_INDIC_DIGIT_ZERO = 0x660;
/** First code point of the Persian digit range starting at zero. */
const PERSIAN_DIGIT_ZERO = 0x6f0;
/** Persian thousands separator (U+066C), dropped between digits. */
const PERSIAN_THOUSANDS_SEPARATOR = '\u066C';

/**
 * Returns the value of a digit character in any supported system.
 *
 * @param char - One code point.
 * @returns The digit value 0 to 9, or -1 when the character is no digit.
 */
function digitValue(char: string): number {
  // Every character here is one code point, so NaN (empty input) simply
  // falls through every range check to the -1 below.
  const codePoint = Number(char.codePointAt(0));
  if (codePoint >= LATIN_DIGIT_ZERO && codePoint <= LATIN_DIGIT_ZERO + 9) {
    return codePoint - LATIN_DIGIT_ZERO;
  }
  if (codePoint >= ARABIC_INDIC_DIGIT_ZERO && codePoint <= ARABIC_INDIC_DIGIT_ZERO + 9) {
    return codePoint - ARABIC_INDIC_DIGIT_ZERO;
  }
  if (codePoint >= PERSIAN_DIGIT_ZERO && codePoint <= PERSIAN_DIGIT_ZERO + 9) {
    return codePoint - PERSIAN_DIGIT_ZERO;
  }
  return -1;
}

/**
 * Writes one digit value in the target style.
 *
 * @param value - Digit value 0 to 9.
 * @param style - Target digit system.
 * @returns The digit character in that system.
 */
function digitChar(value: number, style: DigitStyle): string {
  return String.fromCodePoint(
    style === 'persian' ? PERSIAN_DIGIT_ZERO + value : LATIN_DIGIT_ZERO + value,
  );
}

/**
 * Whether one digit-only token is the version number of the Latin word
 * right before it: whitespace only between the word and the number, and
 * no thousands grouping after the number. `Windows 11` and `Python
 * 3.12` qualify; `Docker 1,000` does not, because the grouping comma
 * makes the number a quantity of the following Persian noun.
 *
 * @param text - Full text the tokens came from.
 * @param previous - Latin token before the candidate version token.
 * @param candidate - Digit-only token after `previous`.
 * @returns True when `candidate` reads as a version number.
 */
function isVersionToken(
  text: string,
  previous: LatinTokenSpan,
  candidate: LatinTokenSpan,
): boolean {
  if (!previous.hasLatinLetter || candidate.hasLatinLetter) {
    return false;
  }
  const firstChar = text[candidate.start];
  if (firstChar === undefined || digitValue(firstChar) < 0) {
    return false;
  }
  const gap = text.slice(previous.end, candidate.start);
  if (!/^\s+$/u.test(gap)) {
    return false;
  }
  const after = text[candidate.end];
  const afterNext = text[candidate.end + 1];
  const isThousandsGrouping =
    (after === ',' || after === PERSIAN_THOUSANDS_SEPARATOR) &&
    afterNext !== undefined &&
    digitValue(afterNext) >= 0;
  return !isThousandsGrouping;
}

/**
 * The spans whose digits conversion must never touch: every token
 * containing a Latin letter, plus digit-only version tokens directly
 * after a Latin word (see {@link isVersionToken}). Display runs are
 * deliberately not reused here, because a merged run would protect the
 * quantity in `Docker 1,000 کاربر دارد` along with the word Docker.
 *
 * @param text - User-visible text.
 * @returns Protected token spans in text order.
 */
function protectedTokenSpans(text: string): LatinTokenSpan[] {
  const tokens = latinTokenSpans(text);
  const protectedSpans: LatinTokenSpan[] = [];
  for (const [index, token] of tokens.entries()) {
    const previous = tokens[index - 1];
    if (token.hasLatinLetter || (previous !== undefined && isVersionToken(text, previous, token))) {
      protectedSpans.push(token);
    }
  }
  return protectedSpans;
}

/**
 * Converts every digit outside a Latin term to the preset style.
 * Persian and Arabic-Indic digits and Latin digits are all accepted as
 * input; digits inside a protected Latin token or version number are
 * left exactly as written. Conversion is idempotent within a style.
 *
 * @param text - User-visible text, already normalised if desired.
 * @param style - Digit system from the preset (`persian` or `latin`).
 * @returns The text with digit glyphs in the requested style.
 */
export function convertDigits(text: string, style: DigitStyle): string {
  const protectedSpans = protectedTokenSpans(text);
  /**
   * Whether an offset sits inside a protected Latin term.
   *
   * @param offset - String offset to test.
   * @returns True when a Latin term covers the offset.
   */
  const isProtected = (offset: number): boolean =>
    protectedSpans.some((span) => offset >= span.start && offset < span.end);

  const chars = Array.from(text);

  let result = '';
  let charOffset = 0;
  for (const [index, char] of chars.entries()) {
    const currentOffset = charOffset;
    charOffset += char.length;
    const value = digitValue(char);
    if (value >= 0) {
      result += isProtected(currentOffset) ? char : digitChar(value, style);
      continue;
    }
    const isThousandsSeparator = char === ',' || char === PERSIAN_THOUSANDS_SEPARATOR;
    const previous = chars[index - 1];
    const next = chars[index + 1];
    if (
      isThousandsSeparator &&
      previous !== undefined &&
      next !== undefined &&
      digitValue(previous) >= 0 &&
      digitValue(next) >= 0 &&
      !isProtected(currentOffset)
    ) {
      // A grouping separator between unprotected digits: Persian
      // numbers are written without one, so conversion drops it.
      continue;
    }
    result += char;
  }
  return result;
}
