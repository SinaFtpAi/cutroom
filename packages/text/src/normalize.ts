/**
 * Persian letter normalisation for user-visible text (constitution C8).
 *
 * This module only folds the two Arabic letters Persian writes with its
 * own glyphs, the same fold the Studio ghost normaliser makes
 * (`system/tools/takepick/src/takepick/ghost.py`, `ARABIC_TO_PERSIAN`).
 * The ghost module also strips punctuation, diacritics and tatweel and
 * folds digits to ASCII, because it builds a comparison form for take
 * scoring. Caption text is shown to viewers, so none of that stripping
 * belongs here: punctuation stays, ZWNJ spelling stays, tatweel stays,
 * and digit systems are handled by `digits.ts` instead.
 */

/**
 * Zero width non-joiner (U+200C): the invisible character Persian uses
 * inside words such as the ones written with a ZWNJ in the corpus.
 * Normalisation always keeps it, because removing it changes spelling.
 */
export const ZWNJ = '\u200C';

/** Arabic yeh (U+064A), folded to Persian yeh by {@link normalizePersianText}. */
const ARABIC_YEH = '\u064A';
/** Arabic kaf (U+0643), folded to Persian kaf by {@link normalizePersianText}. */
const ARABIC_KAF = '\u0643';
/** Persian yeh (U+06CC), the glyph Persian text is written with. */
const PERSIAN_YEH = '\u06CC';
/** Persian kaf (U+06A9), the glyph Persian text is written with. */
const PERSIAN_KAF = '\u06A9';

/**
 * Normalises Persian text for display: NFC composition, then Arabic yeh
 * and kaf folded to their Persian forms.
 *
 * Everything else is preserved exactly, including ZWNJ, tatweel,
 * punctuation, Latin terms, emoji and both digit systems (digits are the
 * job of `convertDigits`, driven by the preset). The result is
 * idempotent: normalising an already normalised string changes nothing.
 *
 * @param text - Raw user-visible text, such as a caption line.
 * @returns The same text with Arabic yeh and kaf written as Persian.
 */
export function normalizePersianText(text: string): string {
  // NFC first so a decomposed sequence is composed before the fold, and
  // the output stays in one canonical form for goldens to compare.
  return text
    .normalize('NFC')
    .replaceAll(ARABIC_YEH, PERSIAN_YEH)
    .replaceAll(ARABIC_KAF, PERSIAN_KAF);
}
