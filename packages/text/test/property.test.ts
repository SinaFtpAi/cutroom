import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Arbitrary } from 'fast-check';

import type { HighlightSpan } from '../src/index.js';
import { bidiRuns, convertDigits, normalizePersianText } from '../src/index.js';

/**
 * Realistic caption fragments in logical order: Persian words (one with
 * ZWNJ), Latin words and terms, both digit systems, punctuation, an emoji,
 * a tatweel suffix and an explicit RLM break. Random joins of these are
 * the strings the properties exercise.
 */
const TEXT_FRAGMENTS = [
  'سلام',
  'نسخه\u200Cی',
  'می\u200Cخواهم',
  'Docker',
  'hard',
  'code',
  'Superpowers',
  '۱۴۰۰',
  '1400',
  '3.14',
  '600',
  '؟',
  '!',
  '.',
  ', ',
  ' ',
  '  ',
  '😀',
  '\u0640ه',
  '\u200F',
  '\u200Cت',
  'ـه',
  'agent',
  'plan',
  '@sina_codes',
  'C++',
  'é',
] as const;

/**
 * Any caption-like string built from the fragments above.
 */
const arbitraryCaptionText: Arbitrary<string> = fc
  .array(fc.constantFrom(...TEXT_FRAGMENTS), { maxLength: 14 })
  .map((fragments) => fragments.join(''));

/**
 * Any list of highlight spans, sometimes empty, inverted or wider than
 * the text, because callers must not be able to break the run partition.
 */
const arbitraryHighlights: Arbitrary<HighlightSpan[]> = fc
  .array(
    fc.record({
      start: fc.integer({ min: -3, max: 40 }),
      end: fc.integer({ min: -3, max: 40 }),
      tone: fc.option(fc.constantFrom('blue', 'bad'), { nil: undefined }),
    }),
    { maxLength: 3 },
  )
  .map((spans) =>
    spans.map(({ start, end, tone }) =>
      tone === undefined ? { start, end } : { start, end, tone },
    ),
  );

/**
 * Latin letters, used to check that no LTR run carries Persian script.
 */
const LATIN_OR_DIGIT = /^[\p{Script=Latin}0-9]$/u;

/**
 * First code point of the pictographic emoji blocks. ASCII digits and `#`
 * also carry the Extended_Pictographic property, so they are not used here.
 */
const EMOJI_BLOCK_START = 0x1f000;

/**
 * Property tests for the text package: runs always partition their input,
 * normalisation is idempotent, and digit conversion is idempotent per
 * style.
 */
describe('Persian text properties', () => {
  it('concatenating bidi runs returns the input text', () => {
    fc.assert(
      fc.property(arbitraryCaptionText, arbitraryHighlights, (text, highlights) => {
        const runs = bidiRuns(text, highlights);
        expect(runs.map((run) => run.text).join('')).toBe(text);

        let expectedStart = 0;
        for (const [index, run] of runs.entries()) {
          expect(run.start).toBe(expectedStart);
          expect(run.end).toBe(run.start + run.text.length);
          expect(run.text.length).toBeGreaterThan(0);
          if (index > 0) {
            expect(run.dir).not.toBe(runs[index - 1]?.dir);
          }
          for (const span of run.highlights) {
            expect(span.start).toBeGreaterThanOrEqual(run.start);
            expect(span.end).toBeLessThanOrEqual(run.end);
            expect(span.end).toBeGreaterThan(span.start);
          }
          if (run.dir === 'ltr') {
            for (const character of run.text) {
              const codePoint = character.codePointAt(0) ?? 0;
              if (codePoint >= EMOJI_BLOCK_START) {
                throw new Error(`Emoji inside LTR run: ${run.text}`);
              }
              if (/[\u0600-\u06FF\u200C\u200F\u0640]/u.test(character)) {
                throw new Error(`Persian script or format char inside LTR run: ${run.text}`);
              }
            }
            expect(Array.from(run.text).some((character) => LATIN_OR_DIGIT.test(character))).toBe(
              true,
            );
          }
          expectedStart = run.end;
        }
        expect(expectedStart).toBe(text.length);
      }),
      { numRuns: 300 },
    );
  });

  it('normalisation is idempotent and removes Arabic yeh and kaf', () => {
    fc.assert(
      fc.property(arbitraryCaptionText, (text) => {
        const once = normalizePersianText(text);
        expect(normalizePersianText(once)).toBe(once);
        expect(once).not.toContain('\u064A');
        expect(once).not.toContain('\u0643');
      }),
      { numRuns: 200 },
    );
  });

  it('digit conversion is idempotent within each style', () => {
    fc.assert(
      fc.property(arbitraryCaptionText, fc.constantFrom('persian', 'latin'), (text, style) => {
        const once = convertDigits(text, style);
        expect(convertDigits(once, style)).toBe(once);
      }),
      { numRuns: 200 },
    );
  });
});
