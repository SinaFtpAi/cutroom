import { describe, expect, it } from 'vitest';

import { damerauLevenshtein, suggest } from '../src/index.js';

/**
 * Tests for the Damerau-Levenshtein distance and the suggestion helper in
 * `packages/schema/src/suggest.ts` (task P1.04).
 */
describe('damerauLevenshtein', () => {
  it('is zero for identical strings and for two empty strings', () => {
    expect(damerauLevenshtein('format', 'format')).toBe(0);
    expect(damerauLevenshtein('', '')).toBe(0);
  });

  it('counts the length difference against an empty string', () => {
    expect(damerauLevenshtein('', 'ab')).toBe(2);
    expect(damerauLevenshtein('abc', '')).toBe(3);
  });

  it('counts one substitution, one insertion and one deletion as one', () => {
    expect(damerauLevenshtein('format', 'formut')).toBe(1);
    expect(damerauLevenshtein('format', 'formats')).toBe(1);
    expect(damerauLevenshtein('formats', 'format')).toBe(1);
  });

  it('counts an adjacent transposition as one edit', () => {
    expect(damerauLevenshtein('persain', 'persian')).toBe(1);
    expect(damerauLevenshtein('formta', 'format')).toBe(1);
    expect(damerauLevenshtein('fixtures', 'fixture')).toBe(1);
  });

  it('counts the classic kitten and sitting distance as three', () => {
    expect(damerauLevenshtein('kitten', 'sitting')).toBe(3);
  });

  it('is a true Damerau-Levenshtein distance, not optimal string alignment', () => {
    // Optimal string alignment would give 3 here; the unrestricted
    // Damerau-Levenshtein distance is 2 (transpose CA to AC, then insert B).
    expect(damerauLevenshtein('CA', 'ABC')).toBe(2);
  });

  it('works on Unicode code points, including Persian text with ZWNJ', () => {
    expect(damerauLevenshtein('می‌خواهم', 'می‌خواهم')).toBe(0);
    expect(damerauLevenshtein('می‌خواهم', 'میخواهم')).toBe(1);
  });
});

describe('suggest', () => {
  it('suggests the nearest allowed key for an unknown-key typo', () => {
    const suggestions = suggest('fixture', ['version', 'name', 'fixtures', 'creators', 'paths']);
    expect(suggestions).toEqual(['fixtures']);
  });

  it('returns candidates within distance two sorted by distance then name', () => {
    const suggestions = suggest('colr', ['color', 'cols', 'cold', 'unrelated']);
    expect(suggestions).toEqual(['cold', 'color', 'cols']);
  });

  it('puts closer matches before alphabetically earlier farther matches', () => {
    const suggestions = suggest('abc', ['a', 'xyz', 'abd']);
    expect(suggestions).toEqual(['abd', 'a']);
  });

  it('excludes candidates farther than the default distance of two', () => {
    expect(suggest('abc', ['xyz', 'abcdef'])).toEqual([]);
  });

  it('honours a custom maximum distance', () => {
    expect(suggest('abc', ['abd', 'a'], 1)).toEqual(['abd']);
    expect(suggest('abc', ['abc', 'abd'], 0)).toEqual(['abc']);
  });

  it('suggests short candidates for an empty input within the distance', () => {
    expect(suggest('', ['a', 'ab', 'abc'])).toEqual(['a', 'ab']);
  });

  it('returns an empty list when there are no candidates', () => {
    expect(suggest('format', [])).toEqual([]);
  });

  it('does not repeat a candidate that is listed twice', () => {
    expect(suggest('ab', ['ac', 'ac'])).toEqual(['ac']);
  });

  it('is case sensitive but still suggests a differently cased match', () => {
    expect(suggest('Format', ['format'])).toEqual(['format']);
  });
});
