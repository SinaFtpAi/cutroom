import { latinRunSpans } from './bidi.js';

/**
 * Digit conversion for Persian captions (constitution C8).
 *
 * A creator preset picks a digit style (`language.digits`: `persian` or
 * `latin`). Converting changes only digit glyphs in text outside Latin
 * terms: a number inside a Latin run that contains a Latin letter, such
 * as SQLite3, the 11 in Windows 11, or the 4 in 4K, is part of the term
 * and is never touched. A thousands separator (a Latin comma or the
 * Persian separator U+066C) between two digits is dropped while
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
 * Converts every digit outside a Latin term to the preset style.
 * Persian and Arabic-Indic digits and Latin digits are all accepted as
 * input; digits inside a Latin run containing a Latin letter (the same
 * runs `bidiRuns` isolates) are left exactly as written. Conversion is
 * idempotent within a style.
 *
 * @param text - User-visible text, already normalised if desired.
 * @param style - Digit system from the preset (`persian` or `latin`).
 * @returns The text with digit glyphs in the requested style.
 */
export function convertDigits(text: string, style: DigitStyle): string {
  const protectedSpans = latinRunSpans(text).filter((span) => span.hasLatinLetter);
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
