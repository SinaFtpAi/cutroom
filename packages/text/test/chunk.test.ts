import * as fc from 'fast-check';
import { CutwrightError, FINDINGS } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { CaptionOverrideGroup, CaptionSegmentInput, CaptionWord } from '../src/index.js';
import {
  CAPTION_OVERRIDE_CODE,
  captionFinding,
  chunkCaptions,
  chunkSegment,
  chunkSegments,
  groupsFromOverrides,
} from '../src/index.js';

/**
 * Builds one caption word with spaced-out reel times, so chunking tests
 * never depend on timing (that is `caption-times`).
 *
 * @param text - Word text.
 * @param index - Word position, used to space its times.
 * @returns The caption word.
 */
function word(text: string, index: number): CaptionWord {
  return { text, startSeconds: index * 0.4, endSeconds: index * 0.4 + 0.3 };
}

/**
 * Builds a segment from word texts, in order.
 *
 * @param id - Segment id.
 * @param texts - Word texts in spoken order.
 * @returns The segment input.
 */
function segment(id: string, texts: readonly string[]): CaptionSegmentInput {
  return { id, words: texts.map((text, index) => word(text, index)) };
}

/** Eleven distinct words, the classic two-or-three group segment. */
const ELEVEN = ['یک', 'دو', 'سه', 'چهار', 'پنج', 'شش', 'هفت', 'هشت', 'نه', 'ده', 'یازده'];

/**
 * Runs `body` with one finding code temporarily registered in the core
 * registry, then restores the registry exactly as it was. This proves the
 * registered path of the caption finding helper before Root registers
 * CR-E5301 at the P3 gate.
 *
 * @param code - Finding code to register for the duration of `body`.
 * @param title - Registry title the body should observe.
 * @param hint - Registry hint the body should observe.
 * @param body - Assertions to run while the code is registered.
 */
function withRegisteredCode(code: string, title: string, hint: string, body: () => void): void {
  const original = FINDINGS[code];
  FINDINGS[code] = { severity: 'error', title, hint };
  try {
    body();
  } finally {
    if (original === undefined) {
      Reflect.deleteProperty(FINDINGS, code);
    } else {
      FINDINGS[code] = original;
    }
  }
}

/**
 * Asserts `body` throws a `CutwrightError` carrying code CR-E5301. A
 * try/catch is used instead of `expect.objectContaining` so the caught
 * finding stays typed under the strict lint rules.
 *
 * @param body - Call expected to throw.
 */
function expectOverrideError(body: () => unknown): void {
  let caught: unknown;
  try {
    body();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CutwrightError);
  expect((caught as CutwrightError).finding.code).toBe('CR-E5301');
}

/**
 * Unit and property tests for automatic caption chunking: the dynamic
 * program keeps groups inside the preset word range, keeps multi-word
 * terms and highlighted phrases together, and never crosses a segment
 * (cut) boundary.
 */
describe('chunkSegment', () => {
  it('exports the CR-E5301 override code', () => {
    expect(CAPTION_OVERRIDE_CODE).toBe('CR-E5301');
  });

  it('chunks eleven words into balanced in-range groups of four, four and three', () => {
    const groups = chunkSegment(segment('L01', ELEVEN), { minWords: 3, maxWords: 5 });
    expect(groups.map((group) => group.wordCount)).toEqual([4, 4, 3]);
    expect(groups.map((group) => group.segmentId)).toEqual(['L01', 'L01', 'L01']);
    expect(groups.map((group) => group.startWordIndex)).toEqual([0, 4, 8]);
    expect(groups[0]?.text).toBe('یک دو سه چهار');
    expect(groups[1]?.text).toBe('پنج شش هفت هشت');
    expect(groups[2]?.text).toBe('نه ده یازده');
    for (const group of groups) {
      expect(group.highlights).toEqual([]);
    }
  });

  it('chunks six words as three and three instead of one long group', () => {
    const groups = chunkSegment(segment('L01', ELEVEN.slice(0, 6)), {
      minWords: 3,
      maxWords: 5,
    });
    expect(groups.map((group) => group.wordCount)).toEqual([3, 3]);
  });

  it('keeps a short segment in one group below the minimum', () => {
    const groups = chunkSegment(segment('L01', ELEVEN.slice(0, 2)), {
      minWords: 3,
      maxWords: 5,
    });
    expect(groups.map((group) => group.wordCount)).toEqual([2]);
  });

  it('keeps a single word in one group', () => {
    const groups = chunkSegment(segment('L01', ['تنها']), { minWords: 3, maxWords: 5 });
    expect(groups.map((group) => group.wordCount)).toEqual([1]);
    expect(groups[0]?.text).toBe('تنها');
  });

  it('returns no groups for an empty segment', () => {
    expect(chunkSegment(segment('L01', []), { minWords: 3, maxWords: 5 })).toEqual([]);
  });

  it('keeps a multi-word term together over the balanced split', () => {
    const texts = ['الف', 'ب', 'ج', 'dead', 'code', 'هـ', 'و', 'ز'];
    const groups = chunkSegment(segment('L01', texts), {
      minWords: 3,
      maxWords: 5,
      terms: [['dead', 'code']],
    });
    const deadGroup = groups.find(
      (group) => group.startWordIndex <= 3 && 3 < group.startWordIndex + group.wordCount,
    );
    const codeGroup = groups.find(
      (group) => group.startWordIndex <= 4 && 4 < group.startWordIndex + group.wordCount,
    );
    expect(deadGroup).toBeDefined();
    expect(codeGroup).toBe(deadGroup);
    expect(groups.map((group) => group.wordCount)).toEqual([5, 3]);
  });

  it('splits a term when keeping it together would break the length range far more', () => {
    // Eight words must split four and four at a fixed length of four, and
    // the term sits on that middle boundary. Keeping it together needs a
    // five-plus-three split, whose length penalty outweighs the term
    // split, so the program splits the term.
    const texts = ['یک', 'دو', 'سه', 'dead', 'code', 'شش', 'هفت', 'هشت'];
    const groups = chunkSegment(segment('L01', texts), {
      minWords: 4,
      maxWords: 4,
      terms: [['dead', 'code']],
    });
    expect(groups.map((group) => group.wordCount)).toEqual([4, 4]);
    expect(groups[0]?.text).toContain('dead');
    expect(groups[1]?.text).toContain('code');
  });

  it('keeps a highlighted phrase together over the balanced split', () => {
    const texts = ['الف', 'ب', 'ج', '۷۰', 'تا', 'هـ', 'و', 'ز'];
    const groups = chunkSegment(segment('L01', texts), {
      minWords: 3,
      maxWords: 5,
      highlightPhrases: [['۷۰', 'تا']],
    });
    const phraseGroup = groups.find(
      (group) => group.startWordIndex <= 3 && 3 < group.startWordIndex + group.wordCount,
    );
    expect(phraseGroup?.text).toContain('۷۰ تا');
    expect(groups.map((group) => group.wordCount)).toEqual([5, 3]);
  });

  it('matches term words after Persian normalisation and Latin case folding', () => {
    const texts = ['الف', 'ب', 'ج', '\u064Aک', 'Code', 'هـ', 'و', 'ز'];
    const groups = chunkSegment(segment('L01', texts), {
      minWords: 3,
      maxWords: 5,
      terms: [['یک', 'code']],
    });
    const firstTermGroup = groups.find(
      (group) => group.startWordIndex <= 3 && 3 < group.startWordIndex + group.wordCount,
    );
    expect(firstTermGroup?.text).toContain('Code');
  });

  it('ignores single-word terms, which have no inside boundary to split', () => {
    const groups = chunkSegment(segment('L01', ELEVEN.slice(0, 6)), {
      minWords: 3,
      maxWords: 5,
      terms: [['سه']],
      highlightPhrases: [['سه']],
    });
    expect(groups.map((group) => group.wordCount)).toEqual([3, 3]);
  });

  it('respects a custom word range from the preset', () => {
    const groups = chunkSegment(segment('L01', ELEVEN.slice(0, 9)), {
      minWords: 4,
      maxWords: 6,
    });
    for (const group of groups) {
      expect(group.wordCount).toBeGreaterThanOrEqual(4);
      expect(group.wordCount).toBeLessThanOrEqual(6);
    }
    expect(groups.map((group) => group.wordCount).reduce((sum, count) => sum + count, 0)).toBe(9);
  });
});

/**
 * Multi-segment chunking: groups never span a cut. Each segment is
 * chunked on its own words, so concatenating the groups of one segment
 * always returns exactly that segment's words.
 */
describe('chunkSegments', () => {
  it('never lets a group span two segments', () => {
    const first = segment('L01', ELEVEN.slice(0, 4));
    const second = segment('L02', ['شش', 'هفت', 'هشت', 'نه', 'ده', 'یازده', 'دوازده']);
    const groups = chunkSegments([first, second], { minWords: 3, maxWords: 5 });
    expect(groups.filter((group) => group.segmentId === 'L01').map((group) => group.text)).toEqual([
      'یک دو سه چهار',
    ]);
    const secondGroups = groups.filter((group) => group.segmentId === 'L02');
    expect(
      secondGroups.map((group) => group.wordCount).reduce((sum, count) => sum + count, 0),
    ).toBe(7);
    for (const group of secondGroups) {
      expect(group.text).not.toContain('یک');
      expect(group.startWordIndex + group.wordCount).toBeLessThanOrEqual(7);
    }
  });

  it('assigns every word to exactly one group (property)', () => {
    const arbitrarySegment = fc.record({
      id: fc.constantFrom('L01', 'L02', 'L03'),
      wordCount: fc.integer({ min: 0, max: 24 }),
      minWords: fc.integer({ min: 1, max: 4 }),
    });
    fc.assert(
      fc.property(arbitrarySegment, ({ id, wordCount, minWords }) => {
        const texts = Array.from({ length: wordCount }, (_, index) => `w${String(index)}`);
        const groups = chunkSegment(segment(id, texts), {
          minWords,
          maxWords: minWords + 2,
        });
        let nextWordIndex = 0;
        for (const group of groups) {
          expect(group.segmentId).toBe(id);
          expect(group.startWordIndex).toBe(nextWordIndex);
          expect(group.wordCount).toBeGreaterThan(0);
          expect(group.text).toBe(
            texts.slice(nextWordIndex, nextWordIndex + group.wordCount).join(' '),
          );
          nextWordIndex += group.wordCount;
        }
        expect(nextWordIndex).toBe(wordCount);
      }),
      { numRuns: 200 },
    );
  });

  it('keeps every group inside its own segment across many segments (property)', () => {
    const arbitraryWordCounts = fc.array(fc.integer({ min: 0, max: 15 }), {
      minLength: 1,
      maxLength: 4,
    });
    fc.assert(
      fc.property(arbitraryWordCounts, (wordCounts) => {
        const segments = wordCounts.map((count, segmentIndex) =>
          segment(
            `L${String(segmentIndex + 1).padStart(2, '0')}`,
            Array.from({ length: count }, (_, wordIndex) => `s${String(wordIndex)}`),
          ),
        );
        const groups = chunkSegments(segments, { minWords: 3, maxWords: 5 });
        for (const input of segments) {
          const own = groups.filter((group) => group.segmentId === input.id);
          expect(own.map((group) => group.wordCount).reduce((sum, count) => sum + count, 0)).toBe(
            input.words.length,
          );
          for (const group of own) {
            expect(group.startWordIndex + group.wordCount).toBeLessThanOrEqual(input.words.length);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});

/**
 * Caption overrides from `edit.yaml`: `[word_count, text, highlights]`
 * groups replace a segment's automatic groups and must use exactly the
 * segment's word count, or the finding CR-E5301 stops the run.
 */
describe('groupsFromOverrides', () => {
  it('replaces a segment groups with the override texts and highlights', () => {
    const input = segment('L04', ELEVEN.slice(0, 8));
    const overrides: CaptionOverrideGroup[] = [
      [4, 'نسخه جدید ۱۴۰۰ تا', { highlight: { '۱۴۰۰ تا': 'safe' } }],
      [4, 'در ثانیه جواب می داد'],
    ];
    const groups = groupsFromOverrides(input, overrides);
    expect(groups.map((group) => group.wordCount)).toEqual([4, 4]);
    expect(groups.map((group) => group.startWordIndex)).toEqual([0, 4]);
    expect(groups[0]?.text).toBe('نسخه جدید ۱۴۰۰ تا');
    expect(groups[0]?.highlights).toEqual([{ text: '۱۴۰۰ تا', tone: 'safe' }]);
    expect(groups[1]?.highlights).toEqual([]);
  });

  it('rejects overrides whose word counts do not add up to the segment word count', () => {
    const input = segment('L04', ELEVEN.slice(0, 8));
    const overrides: CaptionOverrideGroup[] = [
      [4, 'چهار کلمه اینجا'],
      [3, 'سه کلمه'],
    ];
    let caught: unknown;
    try {
      groupsFromOverrides(input, overrides);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    const finding = (caught as CutwrightError).finding;
    expect(finding.code).toBe('CR-E5301');
    expect(finding.severity).toBe('error');
    expect(finding.message).toContain('L04');
    expect(finding.data).toMatchObject({
      segmentId: 'L04',
      overrideWordCount: 7,
      segmentWordCount: 8,
    });
    expect(finding.location?.keyPath).toContain('L04');
  });

  it('rejects a zero word count group even when the sum matches', () => {
    const input = segment('L01', ELEVEN.slice(0, 4));
    const overrides: CaptionOverrideGroup[] = [
      [4, 'چهار کلمه'],
      [0, ''],
    ];
    expectOverrideError(() => groupsFromOverrides(input, overrides));
  });

  it('rejects a highlight phrase that is not inside its group text', () => {
    const input = segment('L01', ELEVEN.slice(0, 4));
    const overrides: CaptionOverrideGroup[] = [
      [4, 'چهار کلمه اینجا', { highlight: { 'عبارت نیست': 'bad' } }],
    ];
    expectOverrideError(() => groupsFromOverrides(input, overrides));
  });

  it('validates every override sum (property)', () => {
    const arbitrary = fc.record({
      wordCount: fc.integer({ min: 1, max: 20 }),
      delta: fc.integer({ min: -3, max: 3 }),
    });
    fc.assert(
      fc.property(arbitrary, ({ wordCount, delta }) => {
        const texts = Array.from({ length: wordCount }, (_, index) => `w${String(index)}`);
        const input = segment('L01', texts);
        const overrideCount = wordCount + delta;
        const overrides: CaptionOverrideGroup[] = [[Math.max(overrideCount, 0), texts.join(' ')]];
        if (delta === 0) {
          expect(groupsFromOverrides(input, overrides)).toHaveLength(wordCount > 0 ? 1 : 0);
        } else {
          expectOverrideError(() => groupsFromOverrides(input, overrides));
        }
      }),
      { numRuns: 100 },
    );
  });
});

/**
 * `chunkCaptions` is the entry the captions node calls: overrides win
 * per segment, every other segment is chunked automatically.
 */
describe('chunkCaptions', () => {
  it('uses overrides for their segment and automatic chunking elsewhere', () => {
    const first = segment('L01', ELEVEN.slice(0, 8));
    const second = segment('L02', ELEVEN.slice(0, 6));
    const overrides: Record<string, CaptionOverrideGroup[]> = {
      L01: [[8, 'هشت کلمه کامل اینجا هست حالا']],
    };
    const groups = chunkCaptions([first, second], {
      minWords: 3,
      maxWords: 5,
      overrides,
    });
    expect(groups.filter((group) => group.segmentId === 'L01')).toHaveLength(1);
    expect(groups.find((group) => group.segmentId === 'L01')?.text).toBe(
      'هشت کلمه کامل اینجا هست حالا',
    );
    expect(
      groups.filter((group) => group.segmentId === 'L02').map((group) => group.wordCount),
    ).toEqual([3, 3]);
  });

  it('falls back to automatic grouping for a segment named constructor', () => {
    // An empty overrides record inherits `constructor` from Object.prototype;
    // own-property lookup must not mistake it for a stored override.
    const input = segment('constructor', ELEVEN.slice(0, 6));
    const groups = chunkCaptions([input], { minWords: 3, maxWords: 5, overrides: {} });
    expect(groups.map((group) => group.wordCount)).toEqual([3, 3]);
    expect(groups.map((group) => group.segmentId)).toEqual(['constructor', 'constructor']);
  });

  it('ignores overrides naming segments outside the cut variant', () => {
    const first = segment('L01', ELEVEN.slice(0, 6));
    const groups = chunkCaptions([first], {
      minWords: 3,
      maxWords: 5,
      overrides: { L99: [[2, 'دو کلمه']] },
    });
    expect(groups.map((group) => group.wordCount)).toEqual([3, 3]);
  });

  it('propagates the override word count error for any segment', () => {
    const first = segment('L01', ELEVEN.slice(0, 4));
    expectOverrideError(() =>
      chunkCaptions([first], {
        minWords: 3,
        maxWords: 5,
        overrides: { L01: [[3, 'سه کلمه']] },
      }),
    );
  });
});

/**
 * The caption finding helper mirrors `persianFinding`: local fallback
 * defaults until Root registers CR-E5301, then the registry entry wins.
 */
describe('captionFinding', () => {
  it('falls back to local defaults while CR-E5301 is unregistered', () => {
    const made = captionFinding('CR-E5301', { message: 'Custom caption message.' });
    expect(made.code).toBe('CR-E5301');
    expect(made.severity).toBe('error');
    expect(made.message).toBe('Custom caption message.');
    expect(made.hint.length).toBeGreaterThan(0);
    expect(made.docs).toBe('docs/findings/CR-E5301.md');
  });

  it('uses the registry entry once CR-E5301 is registered', () => {
    withRegisteredCode('CR-E5301', 'Registered caption title', 'Registered caption hint.', () => {
      const made = captionFinding('CR-E5301');
      expect(made.severity).toBe('error');
      expect(made.message).toBe('Registered caption title');
      expect(made.hint).toBe('Registered caption hint.');
    });
  });

  it('override errors use the registered hint once the code exists', () => {
    withRegisteredCode('CR-E5301', 'Registered caption title', 'Registered caption hint.', () => {
      const input = segment('L09', ELEVEN.slice(0, 5));
      let caught: unknown;
      try {
        groupsFromOverrides(input, [[4, 'چهار کلمه']]);
      } catch (error) {
        caught = error;
      }
      const finding = (caught as CutwrightError).finding;
      expect(finding.hint).toBe('Registered caption hint.');
      expect(finding.message).toContain('L09');
    });
  });
});
