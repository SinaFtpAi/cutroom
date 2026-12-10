import { describe, expect, it } from 'vitest';

import { normalizePersianText } from '../src/index.js';

/**
 * Arabic yeh (U+064A) and kaf (U+0643): the two letters the task and the
 * Studio ghost normaliser fold to Persian yeh (U+06CC) and kaf (U+06A9).
 * Written as escapes here because the Arabic and Persian glyphs look alike.
 */
const ARABIC_YEH = '\u064A';
const ARABIC_KAF = '\u0643';
const PERSIAN_YEH = '\u06CC';
const PERSIAN_KAF = '\u06A9';
const ZWNJ_CHAR = '\u200C';
const TATWEEL_CHAR = '\u0640';

/**
 * Unit tests for `normalizePersianText`: Arabic letter folding for
 * user-visible Persian text, with ZWNJ and all other characters kept.
 */
describe('normalizePersianText', () => {
  it('folds Arabic yeh to Persian yeh', () => {
    expect(normalizePersianText(`${ARABIC_YEH}اد`)).toBe(`${PERSIAN_YEH}اد`);
  });

  it('folds Arabic kaf to Persian kaf', () => {
    expect(normalizePersianText(`${ARABIC_KAF}تاب`)).toBe(`${PERSIAN_KAF}تاب`);
  });

  it('folds a whole Arabic-typed sentence', () => {
    const arabicTyped = `\u0627${ARABIC_YEH}ن ${ARABIC_YEH}${ARABIC_KAF} ${ARABIC_KAF}تاب است`;
    expect(normalizePersianText(arabicTyped)).toBe('این یک کتاب است');
  });

  it('keeps ZWNJ inside words', () => {
    const withZwnj = `می${ZWNJ_CHAR}خواهم نسخه${ZWNJ_CHAR}ی`;
    expect(normalizePersianText(withZwnj)).toBe(withZwnj);
  });

  it('keeps punctuation, Latin text, digits and emoji unchanged', () => {
    const text = 'سلام Docker ۱۴۰۰ و 1400 😀؟!';
    expect(normalizePersianText(text)).toBe(text);
  });

  it('keeps tatweel used as a connector after a Latin word', () => {
    const text = `Docker${TATWEEL_CHAR}ه را دارم`;
    expect(normalizePersianText(text)).toBe(text);
  });

  it('composes decomposed Latin accents with NFC', () => {
    expect(normalizePersianText('cafe\u0301')).toBe('caf\u00E9');
  });

  it('leaves text without Arabic yeh or kaf unchanged', () => {
    const text = 'نسخه\u200Cی جدید آماده است';
    expect(normalizePersianText(text)).toBe(text);
  });

  it('returns an empty string for empty input', () => {
    expect(normalizePersianText('')).toBe('');
  });

  it('is idempotent', () => {
    const arabicTyped = `${ARABIC_YEH}${ARABIC_KAF}تاب ${ARABIC_YEH}اد است؟`;
    const once = normalizePersianText(arabicTyped);
    expect(normalizePersianText(once)).toBe(once);
  });
});
