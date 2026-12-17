import { FINDINGS, CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { MatchedLine, TimedWord } from '../src/index.js';
import {
  MATCH_INPUT_CODE,
  MATCH_NO_CANDIDATE_CODE,
  applyBridgeScores,
  buildTakesDocument,
  matchFinding,
  matchScriptToWords,
  matchTargetTokens,
  parseAlignedWords,
  parseScriptYaml,
  parseTakesYaml,
  renderTakesYaml,
} from '../src/index.js';

/**
 * Tests for take matching (task P4.01): candidates per script line from
 * aligned words, merged and split lines, and speech bursts the transcriber
 * skipped. The scores applied here come from the Python `score` operation
 * in production; these tests drive the pure discovery and assignment.
 */

const ZWNJ = '\u200C';

/**
 * Builds timed words from compact triples.
 *
 * @param entries - Word text, start and end triples in spoken order.
 * @returns The timed words.
 */
function wordsOf(...entries: [string, number, number][]): TimedWord[] {
  return entries.map(([text, start, end]) => ({ text, start, end }));
}

/**
 * Runs a closure expected to throw a CutwrightError and returns its
 * finding code, so code assertions stay typed under the strict lint.
 *
 * @param run - The call expected to throw.
 * @returns The thrown finding code.
 */
function thrownCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the call to throw');
}

describe('matchTargetTokens', () => {
  it('keeps non-diacritic combining marks and drops Arabic diacritics like Ghost', () => {
    // A combining mark with no precomposed form survives
    // tokenization (Ghost keeps marks outside its diacritic ranges),
    // and composed and decomposed spellings of one word agree.
    expect(matchTargetTokens('q\u0301')).toEqual(['q\u0301']);
    expect(matchTargetTokens('e\u0301clair')).toEqual(matchTargetTokens('éclair'));
    // Arabic vowel marks (fatha U+064E) drop, as in ghost.py.
    expect(matchTargetTokens('س\u064eلام')).toEqual(['سلام']);
  });

  it('splits ZWNJ compounds and folds digits and Arabic letters', () => {
    // Script «میلی‌ثانیه» is spoken as two aligned words; Persian digits
    // fold to ASCII; Arabic yeh/kaf fold to the Persian letters.
    expect(matchTargetTokens(`میلی${ZWNJ}ثانیه ۱۴۰۰ \u064A\u0643`)).toEqual([
      'میلی',
      'ثانیه',
      '1400',
      'یک',
    ]);
  });
});

describe('matchScriptToWords discovery', () => {
  it('finds two takes of one line as first-to-last word ranges', () => {
    const result = matchScriptToWords(
      [{ id: '1', text: 'سلام دنیا' }],
      wordsOf(['سلام', 10, 10.4], ['دنیا', 10.5, 10.9], ['سلام', 12, 12.4], ['دنیا', 12.5, 12.9]),
      [],
    );
    const line = result.lines[0];
    expect(line?.takes.map((take) => [take.start, take.end])).toEqual([
      [10, 10.9],
      [12, 12.9],
    ]);
    expect(line?.takes.every((take) => !take.wordsNotTimed)).toBe(true);
  });

  it('starts a false-start take at the restart, not the first attempt', () => {
    const result = matchScriptToWords(
      [{ id: '1', text: 'سلام دنیا' }],
      wordsOf(['سلام', 10, 10.3], ['سلام', 10.4, 10.7], ['دنیا', 10.8, 11.2]),
      [],
    );
    expect(result.lines[0]?.takes).toHaveLength(1);
    expect(result.lines[0]?.takes[0]?.start).toBe(10.4);
  });

  it('splits one breath into two lines at the boundary word (3+4)', () => {
    const result = matchScriptToWords(
      [
        { id: '3', text: 'یه تست گرفتم' },
        { id: '4', text: 'نسخه جدید آمد' },
      ],
      wordsOf(
        ['یه', 20, 20.2],
        ['تست', 20.3, 20.5],
        ['گرفتم', 20.6, 20.9],
        ['نسخه', 21.1, 21.3],
        ['جدید', 21.4, 21.6],
        ['آمد', 21.7, 22],
      ),
      [],
    );
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([[20, 20.9]]);
    expect(result.lines[1]?.takes.map((take) => [take.start, take.end])).toEqual([[21.1, 22]]);
  });

  it('matches a ZWNJ compound script against split spoken words and folded digits', () => {
    const result = matchScriptToWords(
      [{ id: '1', text: `میلی${ZWNJ}ثانیه ۱۴۰۰ گذشت` }],
      wordsOf(['میلی', 5, 5.2], ['ثانیه', 5.3, 5.5], ['1400', 5.6, 5.9], ['گذشت', 6, 6.3]),
      [],
    );
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([[5, 6.3]]);
  });

  it('matches Arabic-letter script text against Persian-letter words', () => {
    const result = matchScriptToWords(
      [{ id: '1', text: '\u064A\u0643 \u0643\u062A\u0627\u0628 \u062E\u0648\u0627\u0646\u062F' }],
      wordsOf(['یک', 3, 3.2], ['کتاب', 3.3, 3.6], ['خواند', 3.7, 4]),
      [],
    );
    expect(result.lines[0]?.takes).toHaveLength(1);
  });

  it('matches a joined می verb in the transcript against the ZWNJ script form', () => {
    const result = matchScriptToWords(
      [{ id: '1', text: `او می${ZWNJ}ساخت` }],
      wordsOf(['او', 1, 1.2], ['میساخت', 1.3, 1.6]),
      [],
    );
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([[1, 1.6]]);
  });

  it('finds a take whose Latin proper nouns the Persian ASR transliterated', () => {
    // Taraneh writes Next.js/Django/Postgres in Persian script, so script
    // Latin tokens cannot match; discovery coverage rests on the Persian
    // tokens (the bridge score stays authoritative for ordering).
    const result = matchScriptToWords(
      [{ id: '8', text: 'Next.js صفحه را ساخت و Django پرسید' }],
      wordsOf(
        ['نکست', 2, 2.2],
        ['صفحه', 2.3, 2.5],
        ['را', 2.6, 2.7],
        ['ساخت', 2.8, 3],
        ['و', 3.1, 3.2],
        ['جنگو', 3.3, 3.6],
        ['پرسید', 3.7, 4],
      ),
      [],
    );
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([[2, 4]]);
  });

  it('drops candidates below the coverage floor unless a cluster rescues them', () => {
    // Two of four script words (50%) fall under both the raised 0.6
    // floor and any floor an honest default could use for this test;
    // three of four (75%) pass the raised floor.
    const script = [{ id: '1', text: 'یک دو سه چهار' }];
    const stream = wordsOf(['یک', 10, 10.2], ['دو', 10.3, 10.5]);
    expect(
      matchScriptToWords(script, stream, [], { minCoverage: 0.6 }).lines[0]?.takes,
    ).toHaveLength(0);
    const fuller = wordsOf(['یک', 10, 10.2], ['دو', 10.3, 10.5], ['سه', 10.6, 10.8]);
    expect(
      matchScriptToWords(script, fuller, [], { minCoverage: 0.6 }).lines[0]?.takes,
    ).toHaveLength(1);
    // One of four words (25%) also falls under the default floor.
    expect(matchScriptToWords(script, wordsOf(['یک', 10, 10.2]), []).lines[0]?.takes).toHaveLength(
      0,
    );
  });

  it('rescues a nearby variant take from the strong take cluster', () => {
    // The strong take says the whole line; the variant nearby says only
    // the first three of ten words (below the main floor), which is how
    // reel 15 line 3 and the line 13 variants appear in the transcript.
    const result = matchScriptToWords(
      [{ id: '1', text: 'یک دو سه چهار پنج شش هفت هشت نه ده' }],
      wordsOf(
        ['یک', 10, 10.2],
        ['دو', 10.3, 10.5],
        ['سه', 10.6, 10.8],
        ['چهار', 10.9, 11.1],
        ['پنج', 11.2, 11.4],
        ['شش', 11.5, 11.7],
        ['هفت', 11.8, 12],
        ['هشت', 12.1, 12.3],
        ['نه', 12.4, 12.6],
        ['ده', 12.7, 12.9],
        ['یک', 14, 14.2],
        ['دو', 14.3, 14.5],
        ['سه', 14.6, 14.8],
        ['یک', 200, 200.2],
        ['دو', 200.3, 200.5],
        ['سه', 200.6, 200.8],
      ),
      [],
    );
    const takes = result.lines[0]?.takes ?? [];
    expect(takes.map((take) => take.start)).toContain(10);
    expect(takes.map((take) => take.start)).toContain(14);
    expect(takes.map((take) => take.start)).not.toContain(200);
  });

  it('prefers the clean takes over a spanning window that wraps into the next take', () => {
    // A window starting at «سه» in the first take and ending at «یک» of the
    // second says the same number of script words with fewer unmatched
    // words, so unordered coverage scores it above both clean takes and
    // suppression drops them. Ordered coverage counts only words said in
    // script order, so the wrapping window loses and both clean takes are
    // candidates exactly at their spoken ranges.
    const result = matchScriptToWords(
      [{ id: '1', text: 'یک دو سه چهار پنج' }],
      wordsOf(
        ['یک', 10, 10.2],
        ['ضایغ', 10.3, 10.5],
        ['سه', 10.6, 10.8],
        ['چهار', 10.9, 11.1],
        ['پنج', 11.2, 11.4],
        ['یک', 11.5, 11.7],
        ['ضایغ', 11.8, 12],
        ['سه', 12.1, 12.3],
        ['چهار', 12.4, 12.6],
        ['پنج', 12.7, 12.9],
      ),
      [],
    );
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([
      [10, 11.4],
      [11.5, 12.9],
    ]);
  });

  it('does not extend an incomplete take over words claimed by another line', () => {
    // Line 2's take says only its first two words, in the same breath as
    // line 1's take. Extension must stop at line 1's claimed words instead
    // of swallowing line 1's take backwards.
    const result = matchScriptToWords(
      [
        { id: '1', text: 'سلام دنیا' },
        { id: '2', text: 'خوبی چطوری هستی' },
      ],
      wordsOf(
        ['سلام', 10, 10.2],
        ['دنیا', 10.3, 10.5],
        ['خوبی', 10.6, 10.8],
        ['چطوری', 10.9, 11.1],
      ),
      [],
    );
    expect(result.lines[1]?.takes.map((take) => [take.start, take.end])).toEqual([[10.6, 11.1]]);
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([[10, 10.5]]);
  });

  it('does not extend a take across a pause into the next take of the same line', () => {
    // Reel 15 line 11 shape: the first take never says the opening
    // word in full, the variant take after a 1.6 s pause opens with
    // its prefix («alp» for «alpha», as «دیتا» stands for «دیتابیسش»
    // there), and that prefix relation alone must not carry the
    // first take's extension across the pause into the variant,
    // even though the variant paraphrases the line and its core
    // scores below the first take's. Each take stays its own
    // candidate, exactly as spoken.
    const result = matchScriptToWords(
      [{ id: '1', text: 'alpha beta gamma delta epsilon zeta eta theta' }],
      wordsOf(
        ['beta', 10, 10.2],
        ['gamma', 10.3, 10.5],
        ['delta', 10.6, 10.8],
        ['epsilon', 10.9, 11.1],
        ['extra', 11.2, 11.4],
        ['alp', 13, 13.2],
        ['beta', 13.3, 13.5],
        ['gamma', 13.6, 13.8],
        ['delta', 13.9, 14.1],
        ['other', 14.2, 14.4],
      ),
      [],
    );
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([
      [10, 11.4],
      [13, 14.4],
    ]);
  });

  it('bounds Latin-driven extension to one adjacent word on each side', () => {
    // The script opens with Next.js and closes with Django, both
    // transliterated by the Persian ASR. Extension may reach one word to
    // each side for the transliterations, but speech beyond them (the
    // neighbouring words on both sides) stays outside the take even
    // though the Latin tokens never match.
    const result = matchScriptToWords(
      [{ id: '1', text: 'Next.js صفحه را ساخت Django' }],
      wordsOf(
        ['قبل', 1.6, 1.8],
        ['نکست', 1.9, 2.1],
        ['صفحه', 2.2, 2.4],
        ['را', 2.5, 2.6],
        ['ساخت', 2.7, 2.9],
        ['جنگو', 3, 3.2],
        ['بعد', 3.3, 3.5],
        ['بیشتر', 3.6, 3.8],
      ),
      [],
    );
    expect(result.lines[0]?.takes.map((take) => [take.start, take.end])).toEqual([[1.9, 3.2]]);
  });

  it('recomputes coverage over the extended span when extension adds the first word', () => {
    // The fragment after the long pause outscores the full window (the
    // gap penalty), so the core starts at «دو». Extension crosses the
    // pause to «یک», and the emitted take must report the full line's
    // coverage, not the core fragment's three quarters.
    const result = matchScriptToWords(
      [{ id: '1', text: 'یک دو سه چهار' }],
      wordsOf(['یک', 10, 10.2], ['دو', 12.4, 12.6], ['سه', 12.7, 12.9], ['چهار', 13, 13.2]),
      [],
    );
    const takes = result.lines[0]?.takes ?? [];
    expect(takes.map((take) => [take.start, take.end])).toEqual([[10, 13.2]]);
    expect(takes[0]?.coverage).toBe(1);
  });

  it('caps candidates per line at the requested maximum', () => {
    const entries: [string, number, number][] = [];
    for (let index = 0; index < 12; index += 1) {
      const start = 10 + index * 3;
      entries.push(['سلام', start, start + 0.2], ['دنیا', start + 0.3, start + 0.6]);
    }
    const result = matchScriptToWords([{ id: '1', text: 'سلام دنیا' }], wordsOf(...entries), [], {
      maxCandidatesPerLine: 3,
    });
    expect(result.lines[0]?.takes.map((take) => take.start)).toEqual([10, 13, 16]);
  });

  it('rejects invalid matching options with CR-E3701', () => {
    const script = [{ id: '1', text: 'سلام' }];
    const stream = wordsOf(['سلام', 1, 1.2]);
    for (const options of [
      { maxCandidatesPerLine: 0 },
      { maxCandidatesPerLine: 100 },
      { maxCandidatesPerLine: 1.5 },
      { minCoverage: 0 },
      { minCoverage: 1.5 },
    ]) {
      expect(thrownCode(() => matchScriptToWords(script, stream, [], options))).toBe(
        MATCH_INPUT_CODE,
      );
    }
  });
});

describe('words not timed (audio-level bursts)', () => {
  const script = [{ id: '1', text: 'سلام دنیا' }];
  const stream = wordsOf(['سلام', 10, 10.4], ['دنیا', 10.5, 10.9]);

  it('marks a wordless burst near the line cluster as words not timed', () => {
    const result = matchScriptToWords(script, stream, [
      { start: 10, end: 10.5 },
      { start: 11.5, end: 12.5 },
      { start: 20, end: 20.3 },
      { start: 200, end: 201 },
    ]);
    const takes = result.lines[0]?.takes ?? [];
    const untimed = takes.filter((take) => take.wordsNotTimed);
    expect(untimed.map((take) => [take.start, take.end])).toEqual([[11.5, 12.5]]);
    expect(result.unassignedBursts).toEqual([{ start: 200, end: 201 }]);
  });

  it('merges adjacent untimed pieces separated only by a short silence', () => {
    const result = matchScriptToWords(script, stream, [
      { start: 11.5, end: 12 },
      { start: 12.5, end: 13.2 },
    ]);
    const untimed = (result.lines[0]?.takes ?? []).filter((take) => take.wordsNotTimed);
    expect(untimed.map((take) => [take.start, take.end])).toEqual([[11.5, 13.2]]);
  });

  it('offers one long untimed range after two clusters to both lines (merged breath)', () => {
    const result = matchScriptToWords(
      [
        { id: 'A', text: 'alpha bravo' },
        { id: 'B', text: 'charlie delta' },
      ],
      wordsOf(
        ['alpha', 18, 18.2],
        ['bravo', 18.3, 18.6],
        ['alpha', 19, 19.2],
        ['bravo', 19.3, 19.6],
        ['charlie', 20, 20.2],
        ['delta', 20.3, 20.6],
      ),
      [{ start: 21, end: 25 }],
    );
    for (const line of result.lines) {
      expect(line.takes.some((take) => take.wordsNotTimed && take.start === 21)).toBe(true);
    }
  });

  it('finds the wordless tail of a burst that also holds a timed take', () => {
    // One silence burst holds a timed take then a skipped take with
    // no long silence between them (reel 15 line 2B at 140 s): the
    // wordless tail after the last timed word is the untimed range.
    const result = matchScriptToWords(script, stream, [{ start: 9.9, end: 15 }]);
    const untimed = (result.lines[0]?.takes ?? []).filter((take) => take.wordsNotTimed);
    expect(untimed.map((take) => [take.start, take.end])).toEqual([[10.9, 15]]);
  });

  it('merges wordless pieces across one stray caught word', () => {
    // A single word the transcriber caught inside an otherwise
    // skipped take (reel 15 line 13 at 566.6 s) must not split it.
    const withStray = wordsOf(['سلام', 10, 10.4], ['دنیا', 10.5, 10.9], ['ضاییع', 21, 21.3]);
    const result = matchScriptToWords(script, withStray, [{ start: 20, end: 23 }]);
    const untimed = (result.lines[0]?.takes ?? []).filter((take) => take.wordsNotTimed);
    expect(untimed.map((take) => [take.start, take.end])).toEqual([[20, 23]]);
  });

  it('lets a line whose every take was skipped claim a bracketed range', () => {
    // Line B was never said timed; a wordless burst between line A's
    // cluster and line C's cluster is B's skipped take, even though
    // it sits beyond the timed assign window of both neighbours.
    const result = matchScriptToWords(
      [
        { id: 'A', text: 'alpha bravo' },
        { id: 'B', text: 'charlie delta' },
        { id: 'C', text: 'echo foxtrot' },
      ],
      wordsOf(
        ['alpha', 10, 10.2],
        ['bravo', 10.3, 10.6],
        ['echo', 100, 100.2],
        ['foxtrot', 100.3, 100.6],
      ),
      [{ start: 50, end: 51.5 }],
    );
    const lineB = result.lines[1];
    expect(
      (lineB?.takes ?? []).filter((take) => take.wordsNotTimed).map((take) => take.start),
    ).toEqual([50]);
    expect(result.unassignedBursts).toEqual([]);
  });

  it('assigns bursts to a single-line recording with speech but no aligned words', () => {
    const result = matchScriptToWords(
      [{ id: '1', text: 'سلام دنیا' }],
      [],
      [
        { start: 10, end: 12 },
        { start: 20, end: 21.5 },
      ],
    );
    expect(
      (result.lines[0]?.takes ?? [])
        .filter((take) => take.wordsNotTimed)
        .map((take) => [take.start, take.end]),
    ).toEqual([
      [10, 12],
      [20, 21.5],
    ]);
    expect(result.unassignedBursts).toEqual([]);
  });

  it('preserves ambiguous bursts for review in a multi-line recording with no timed takes', () => {
    const result = matchScriptToWords(
      [
        { id: 'A', text: 'alpha bravo' },
        { id: 'B', text: 'charlie delta' },
      ],
      [],
      [{ start: 10, end: 12 }],
    );
    expect(result.lines[0]?.takes).toEqual([]);
    expect(result.lines[1]?.takes).toEqual([]);
    expect(result.unassignedBursts).toEqual([{ start: 10, end: 12 }]);
  });

  it('throws CR-E3701 for malformed speech bursts instead of dropping them silently', () => {
    // Bursts cross the node boundary from the audio measure; a burst with
    // impossible times is a broken input, not silence to skip (the same
    // rule aligned words already follow in `prepareWords`).
    for (const bursts of [
      [{ start: 5, end: 5 }],
      [{ start: 6, end: 5 }],
      [{ start: -1, end: 2 }],
      [{ start: Number.NaN, end: 2 }],
      [{ start: 1, end: Number.POSITIVE_INFINITY }],
    ]) {
      expect(thrownCode(() => matchScriptToWords(script, stream, bursts))).toBe(MATCH_INPUT_CODE);
    }
  });

  it('keeps the candidate cap including untimed takes, nearest first', () => {
    const result = matchScriptToWords(
      script,
      stream,
      [
        { start: 11.5, end: 12.5 },
        { start: 20, end: 21 },
        { start: 30, end: 31 },
      ],
      { maxCandidatesPerLine: 2 },
    );
    const takes = result.lines[0]?.takes ?? [];
    expect(takes).toHaveLength(2);
    expect(takes.some((take) => !take.wordsNotTimed)).toBe(true);
    expect(takes.filter((take) => take.wordsNotTimed).map((take) => take.start)).toEqual([11.5]);
  });
});

describe('applyBridgeScores', () => {
  function matchedLine(): MatchedLine {
    return {
      id: '1',
      script: 'سلام دنیا',
      optional: false,
      takes: [
        {
          start: 10,
          end: 10.9,
          wordsNotTimed: false,
          discoveryScore: 0.9,
          reasons: [],
        },
        {
          start: 12,
          end: 12.9,
          wordsNotTimed: false,
          discoveryScore: 0.8,
          reasons: [],
        },
        {
          start: 20,
          end: 21,
          wordsNotTimed: true,
          discoveryScore: 0,
          reasons: [],
        },
      ],
    };
  }

  it('applies scores to timed takes in take-number order and leaves untimed takes alone', () => {
    const scored = applyBridgeScores(
      [matchedLine()],
      [
        {
          lineId: '1',
          takeNumber: 1,
          start: 10,
          end: 10.9,
          score: 0.5,
          coverage: 0.5,
          silenceScore: 1,
          repeatedPrefixWords: 0,
          reasons: ['says 50% of the line'],
        },
        {
          lineId: '1',
          takeNumber: 2,
          start: 12,
          end: 12.9,
          score: 0.95,
          coverage: 1,
          silenceScore: 1,
          repeatedPrefixWords: 0,
          reasons: [],
        },
      ],
    );
    const takes = scored[0]?.takes ?? [];
    expect(takes[0]).toMatchObject({ score: 0.5, coverage: 0.5 });
    expect(takes[1]).toMatchObject({ score: 0.95, coverage: 1 });
    expect(takes[2]?.score).toBeUndefined();
    expect(takes[2]?.wordsNotTimed).toBe(true);
  });

  it('throws CR-E3701 when a score row disagrees with the candidate range or is missing', () => {
    const rows = [
      {
        lineId: '1',
        takeNumber: 1,
        start: 99,
        end: 100,
        score: 1,
        coverage: 1,
        silenceScore: 1,
        repeatedPrefixWords: 0,
        reasons: [],
      },
    ];
    expect(thrownCode(() => applyBridgeScores([matchedLine()], rows))).toBe(MATCH_INPUT_CODE);
    expect(thrownCode(() => applyBridgeScores([matchedLine()], []))).toBe(MATCH_INPUT_CODE);
  });

  it('throws CR-E3701 for a duplicate score row', () => {
    const row = {
      lineId: '1',
      takeNumber: 1,
      start: 10,
      end: 10.9,
      score: 1,
      coverage: 1,
      silenceScore: 1,
      repeatedPrefixWords: 0,
      reasons: [],
    };
    expect(thrownCode(() => applyBridgeScores([matchedLine()], [row, row]))).toBe(MATCH_INPUT_CODE);
  });

  it('throws CR-E3701 for a score row addressing a take that was not sent', () => {
    const rows = [
      {
        lineId: '1',
        takeNumber: 1,
        start: 10,
        end: 10.9,
        score: 1,
        coverage: 1,
        silenceScore: 1,
        repeatedPrefixWords: 0,
        reasons: [],
      },
      {
        lineId: '1',
        takeNumber: 2,
        start: 12,
        end: 12.9,
        score: 1,
        coverage: 1,
        silenceScore: 1,
        repeatedPrefixWords: 0,
        reasons: [],
      },
      {
        lineId: '99',
        takeNumber: 1,
        start: 1,
        end: 2,
        score: 1,
        coverage: 1,
        silenceScore: 1,
        repeatedPrefixWords: 0,
        reasons: [],
      },
    ];
    expect(thrownCode(() => applyBridgeScores([matchedLine()], rows))).toBe(MATCH_INPUT_CODE);
  });
});

describe('parseAlignedWords', () => {
  it('prefers segment words over the flat list, mirroring the takepick reader', () => {
    const words = parseAlignedWords({
      segments: [
        {
          start: 0,
          end: 2,
          text: 'سلام',
          words: [{ text: 'سلام', start: 1, end: 1.4, score: 0.9, aligned: true }],
        },
      ],
      words: [{ text: 'دیگر', start: 9, end: 9.5 }],
    });
    expect(words).toEqual([{ text: 'سلام', start: 1, end: 1.4 }]);
  });

  it('falls back to the flat list and drops empty word text', () => {
    const words = parseAlignedWords({
      segments: [{ start: 0, end: 2, text: 'سلام' }],
      words: [
        { text: '  ', start: 1, end: 1.2 },
        { text: 'سلام', start: 1, end: 1.4 },
      ],
    });
    expect(words).toEqual([{ text: 'سلام', start: 1, end: 1.4 }]);
  });

  it('rejects negative, zero-duration and non-finite word times at the boundary', () => {
    // The bridge score operation refuses start < 0 and end <= start,
    // so impossible times fail here with CR-E3701, not later as an
    // opaque bridge failure.
    for (const document of [
      { words: [{ text: 'سلام', start: -1, end: 1 }] },
      { words: [{ text: 'سلام', start: 1, end: 1 }] },
      { words: [{ text: 'سلام', start: 2, end: 1 }] },
      { words: [{ text: 'سلام', start: Number.NaN, end: 1 }] },
      { words: [{ text: 'سلام', start: 0, end: Number.POSITIVE_INFINITY }] },
    ]) {
      expect(thrownCode(() => parseAlignedWords(document))).toBe(MATCH_INPUT_CODE);
    }
    // The pure matcher enforces the same times for direct callers.
    expect(
      thrownCode(() =>
        matchScriptToWords([{ id: '1', text: 'سلام' }], wordsOf(['سلام', 1, 1]), []),
      ),
    ).toBe(MATCH_INPUT_CODE);
    expect(
      thrownCode(() =>
        matchScriptToWords([{ id: '1', text: 'سلام' }], wordsOf(['سلام', -0.5, 1]), []),
      ),
    ).toBe(MATCH_INPUT_CODE);
  });

  it('filters flagged zero-length unplaced aligner words and keeps timed words', () => {
    // py/tools/align emits unplaced words with aligned=false,
    // zero_length=true, confidence=null and start == end; they carry
    // no usable time and must not abort matching or scoring.
    const words = parseAlignedWords({
      words: [
        { text: 'سلام', start: 1, end: 1.4, aligned: true, zero_length: false, confidence: 0.9 },
        {
          text: 'ایمان',
          start: 1.5,
          end: 1.5,
          aligned: false,
          zero_length: true,
          confidence: null,
        },
        { text: 'دنیا', start: 1.6, end: 2, aligned: true, zero_length: false },
      ],
    });
    expect(words).toEqual([
      { text: 'سلام', start: 1, end: 1.4 },
      { text: 'دنیا', start: 1.6, end: 2 },
    ]);
    // Segment words follow the same rule.
    expect(
      parseAlignedWords({
        segments: [
          {
            start: 0,
            end: 3,
            text: 'سلام ایمان',
            words: [
              { text: 'سلام', start: 1, end: 1.4 },
              { text: 'ایمان', start: 1.5, end: 1.5, aligned: false, zero_length: true },
            ],
          },
        ],
      }),
    ).toEqual([{ text: 'سلام', start: 1, end: 1.4 }]);
    // An unflagged zero-length word is still malformed, not unplaced.
    expect(
      thrownCode(() => parseAlignedWords({ words: [{ text: 'سلام', start: 1, end: 1 }] })),
    ).toBe(MATCH_INPUT_CODE);
  });

  it('rejects malformed transcript documents with CR-E3701', () => {
    for (const document of [
      'not an object',
      { segments: 'nope' },
      { words: [{ text: 'سلام', start: 1 }] },
      { words: [{ text: 'سلام', start: 'soon', end: 2 }] },
    ]) {
      expect(thrownCode(() => parseAlignedWords(document))).toBe(MATCH_INPUT_CODE);
    }
  });
});

describe('parseScriptYaml', () => {
  it('parses and expands a script file', () => {
    const lines = parseScriptYaml(
      '- id: "17"\n  text: "whole line"\n  parts:\n    - {id: "17a", text: "part a"}\n    - {id: "17b", text: "part b"}\n',
    );
    expect(lines.map((line) => line.id)).toEqual(['17', '17a', '17b']);
    expect(lines[1]?.optional).toBe(true);
  });

  it('rejects invalid YAML and schema violations with CR-E3701', () => {
    expect(thrownCode(() => parseScriptYaml('a: [1,\n'))).toBe(MATCH_INPUT_CODE);
    expect(
      thrownCode(() => parseScriptYaml('- id: "1"\n  text: "x"\n- id: "1"\n  text: "y"\n')),
    ).toBe(MATCH_INPUT_CODE);
  });

  it('expands a merged 3+4 script id to the picker-compatible 3plus4', () => {
    const lines = parseScriptYaml(
      '- id: "3+4"\n  text: "merged breath"\n- id: "5"\n  text: "next"\n',
    );
    expect(lines.map((line) => line.id)).toEqual(['3plus4', '5']);
    // The expanded lines build a takepick document unchanged, while a
    // raw merged id reaching the document builder is still refused
    // (see the takes-document tests below).
    const document = buildTakesDocument(
      {
        title: 'T',
        key: 't-1',
        port: 8779,
        source: 'f.mov',
        proxy: 'p.mp4',
        transcript: 't.json',
        handles: 0.4,
        regionPad: 2,
        intro: 'Hi',
      },
      lines.map((line) => ({ id: line.id, script: line.text, optional: false, takes: [] })),
    );
    expect(document.lines.map((line) => line.id)).toEqual(['3plus4', '5']);
  });

  it('accepts an unquoted numeric line id and rejects a blank line', () => {
    // YAML reads `- id: 1` as a number; like the takepick loader, the
    // script schema keeps it as the text id "1" instead of failing.
    const lines = parseScriptYaml('- id: 1\n  text: "سلام دنیا"\n');
    expect(lines.map((line) => line.id)).toEqual(['1']);
    expect(thrownCode(() => parseScriptYaml('- "سلام"\n- "   "\n'))).toBe(MATCH_INPUT_CODE);
  });
});

describe('takes document', () => {
  const options = {
    title: 'Reel 15, how I made my site 20 times faster',
    key: 'reel-15',
    port: 8779,
    source: 'footage/R15.MOV',
    proxy: 'tmp/take-choice/proxy.mp4',
    transcript: 'transcripts/R15-aligned.json',
    handles: 0.4,
    regionPad: 2,
    intro: 'Pick one take per line.',
  };

  function sampleLines(): MatchedLine[] {
    return [
      {
        id: '1',
        script: 'سلام دنیا',
        optional: false,
        takes: [
          {
            start: 12,
            end: 12.9,
            wordsNotTimed: false,
            discoveryScore: 0.9,
            score: 0.9,
            coverage: 1,
            silenceScore: 1,
            repeatedPrefixWords: 0,
            reasons: [],
          },
          {
            start: 10.1234,
            end: 10.9876,
            wordsNotTimed: false,
            discoveryScore: 0.5,
            score: 0.5,
            coverage: 0.5,
            silenceScore: 0.8,
            repeatedPrefixWords: 0,
            reasons: ['says 50% of the line'],
          },
          {
            start: 20,
            end: 21,
            wordsNotTimed: true,
            discoveryScore: 0,
            reasons: [],
          },
        ],
      },
      { id: '17a', script: 'قسمت اول', optional: true, takes: [] },
    ];
  }

  it('builds the takepick document with rounded times, one pick and notes', () => {
    const document = buildTakesDocument(options, sampleLines());
    expect(document).toMatchObject({
      title: options.title,
      key: 'reel-15',
      port: 8779,
      source: 'footage/R15.MOV',
      proxy: 'tmp/take-choice/proxy.mp4',
      transcript: 'transcripts/R15-aligned.json',
      handles: 0.4,
      region_pad: 2,
      intro: 'Pick one take per line.',
    });
    const line = document.lines[0];
    expect(line?.takes.map((take) => take.start)).toEqual([10.123, 12, 20]);
    expect(line?.takes[0]?.note).toBe('says 50% of the line');
    expect(line?.takes[1]?.pick).toBe(true);
    expect(line?.takes[2]?.note).toBe('words not timed');
    expect(Object.hasOwn(line ?? {}, 'optional')).toBe(false);
    expect(document.lines[1]).toMatchObject({ id: '17a', optional: true, takes: [] });
  });

  it('renders YAML that parses back to the same document without em or en dashes', () => {
    const document = buildTakesDocument(options, sampleLines());
    const rendered = renderTakesYaml(document);
    expect(rendered).not.toContain('\u2014');
    expect(rendered).not.toContain('\u2013');
    expect(parseTakesYaml(rendered)).toEqual(document);
  });

  it('refuses a merged line id the takepick loader cannot load', () => {
    // Takepick line ids are letters and digits only; a merged 3+4 script
    // entry must be written as the two lines 3 and 4 for the picker.
    expect(
      thrownCode(() =>
        buildTakesDocument(options, [
          { id: '3+4', script: 'merged line', optional: false, takes: [] },
        ]),
      ),
    ).toBe(MATCH_INPUT_CODE);
  });

  it('rejects a built document with duplicate line ids, over 99 takes, or bad options', () => {
    const lines = sampleLines();
    expect(thrownCode(() => buildTakesDocument(options, [...lines, ...lines]))).toBe(
      MATCH_INPUT_CODE,
    );
    const manyTakes: MatchedLine[] = [
      {
        id: '1',
        script: 'سلام دنیا',
        optional: false,
        takes: Array.from({ length: 100 }, (_unused, index) => ({
          start: index * 2,
          end: index * 2 + 1,
          wordsNotTimed: false,
          discoveryScore: 0.5,
          reasons: [],
        })),
      },
    ];
    expect(thrownCode(() => buildTakesDocument(options, manyTakes))).toBe(MATCH_INPUT_CODE);
    expect(thrownCode(() => buildTakesDocument({ ...options, port: 80 }, lines))).toBe(
      MATCH_INPUT_CODE,
    );
    expect(thrownCode(() => buildTakesDocument({ ...options, title: '' }, lines))).toBe(
      MATCH_INPUT_CODE,
    );
  });

  it('rejects takes with negative starts or times collapsed by millisecond rounding', () => {
    const negative: MatchedLine[] = [
      {
        id: '1',
        script: 'سلام دنیا',
        optional: false,
        takes: [{ start: -1, end: 2, wordsNotTimed: false, discoveryScore: 0.5, reasons: [] }],
      },
    ];
    expect(thrownCode(() => buildTakesDocument(options, negative))).toBe(MATCH_INPUT_CODE);
    const collapsed: MatchedLine[] = [
      {
        id: '1',
        script: 'سلام دنیا',
        optional: false,
        takes: [
          {
            start: 5.0001,
            end: 5.0004,
            wordsNotTimed: false,
            discoveryScore: 0.5,
            reasons: [],
          },
        ],
      },
    ];
    expect(thrownCode(() => buildTakesDocument(options, collapsed))).toBe(MATCH_INPUT_CODE);
  });

  it('accepts a numeric line id in takes.yaml like the Python loader does', () => {
    const document = parseTakesYaml(
      'title: T\nkey: t-1\nport: 8779\nsource: f.mov\nproxy: p.mp4\ntranscript: t.json\nhandles: 0.4\nregion_pad: 2\nintro: Hi\nlines:\n  - id: 7\n    script: سلام\n    takes:\n      - {start: 1, end: 2}\n',
    );
    expect(document.lines[0]?.id).toBe('7');
  });

  it('mirrors the takepick loader on questions, omitted handles and blank text', () => {
    // The Python loader accepts an optional `questions` list and defaults
    // handles/region_pad when absent, but rejects required text that is
    // blank after trimming; the document schema must agree both ways.
    const withQuestions = [
      'title: T',
      'key: t-1',
      'port: 8779',
      'source: footage/f.mov',
      'proxy: p.mp4',
      'transcript: t.json',
      'intro: Hi',
      'questions:',
      '  - id: mood',
      '    text: کدام برداشت؟',
      '    options:',
      '      - {id: calm, label: آرام}',
      '      - {id: loud, label: پر انرژی, pick: true}',
      'lines:',
      '  - id: "1"',
      '    script: سلام',
      '    takes:',
      '      - {start: 1, end: 2}',
      '',
    ].join('\n');
    const document = parseTakesYaml(withQuestions);
    expect(document.handles).toBe(0.4);
    expect(document.region_pad).toBe(2);
    expect(document.questions?.[0]?.options).toHaveLength(2);
    expect(document.questions?.[0]?.options[1]?.pick).toBe(true);

    expect(
      thrownCode(() => parseTakesYaml(withQuestions.replace('script: سلام', 'script: "   "'))),
    ).toBe(MATCH_INPUT_CODE);
    expect(thrownCode(() => parseTakesYaml(withQuestions.replace('title: T', 'title: "  "')))).toBe(
      MATCH_INPUT_CODE,
    );
    expect(thrownCode(() => parseTakesYaml(withQuestions.replace('intro: Hi', 'intro: " "')))).toBe(
      MATCH_INPUT_CODE,
    );
  });

  it('rejects takes documents the takepick loader would refuse', () => {
    const good = buildTakesDocument(options, sampleLines());
    expect(() => parseTakesYaml(JSON.stringify({ ...good, port: 80 }))).toThrow();
    expect(() =>
      parseTakesYaml(
        JSON.stringify({
          ...good,
          lines: [{ id: '1', script: 'x', takes: [{ start: 5, end: 5 }] }],
        }),
      ),
    ).toThrow();
  });
});

describe('matchFinding registry', () => {
  it('builds findings from the registered P4.01 codes in @cutwright/core', () => {
    expect(FINDINGS[MATCH_INPUT_CODE]?.title).toBe('Take matching input is invalid');
    expect(FINDINGS[MATCH_NO_CANDIDATE_CODE]?.severity).toBe('warning');
    const made = matchFinding(MATCH_INPUT_CODE);
    expect(made.code).toBe('CR-E3701');
    expect(made.severity).toBe('error');
    expect(made.message).toBe('Take matching input is invalid');
    expect(made.docs).toBe('docs/findings/CR-E3701.md');
    const warning = matchFinding(MATCH_NO_CANDIDATE_CODE, {
      message: 'Script line 3 has no candidate take.',
    });
    expect(warning.code).toBe('CR-W3701');
    expect(warning.severity).toBe('warning');
    expect(warning.message).toBe('Script line 3 has no candidate take.');
    expect(warning.hint).toContain('transcript');
  });
});
