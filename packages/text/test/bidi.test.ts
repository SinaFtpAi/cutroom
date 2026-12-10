import { describe, expect, it } from 'vitest';

import type { BidiRun, HighlightSpan } from '../src/index.js';
import { bidiRuns } from '../src/index.js';

/** ZWNJ (U+200C), written escaped because it is invisible in source. */
const ZWNJ_CHAR = '\u200C';
/** Tatweel (U+0640), the connector in the Docker suffix style. */
const TATWEEL_CHAR = '\u0640';
/** RLM (U+200F), the explicit run break the playbook uses in captions. */
const RLM_CHAR = '\u200F';

/**
 * The shape of a run without its highlight spans, for exact comparisons.
 *
 * @param runs - Runs returned by `bidiRuns`.
 * @returns Direction and text of each run, in order.
 */
function runShape(runs: readonly BidiRun[]): { dir: string; text: string }[] {
  return runs.map((run) => ({ dir: run.dir, text: run.text }));
}

/**
 * Asserts the partition invariant every `bidiRuns` result must keep:
 * concatenating the run texts returns the input, and the offsets tile
 * the input without gaps or overlaps.
 *
 * @param text - Input passed to `bidiRuns`.
 * @param runs - Runs returned for that input.
 */
function expectPartition(text: string, runs: readonly BidiRun[]): void {
  expect(runs.map((run) => run.text).join('')).toBe(text);
  let expectedStart = 0;
  for (const run of runs) {
    expect(run.start).toBe(expectedStart);
    expect(run.end).toBe(run.start + run.text.length);
    expect(text.slice(run.start, run.end)).toBe(run.text);
    expectedStart = run.end;
  }
  expect(expectedStart).toBe(text.length);
}

/**
 * Unit tests for `bidiRuns`: maximal Latin sequences become one LTR run,
 * highlights stay as spans inside runs, and Persian suffixes attached to
 * a Latin word stay outside its run.
 */
describe('bidiRuns', () => {
  it('returns no runs for empty text', () => {
    expect(bidiRuns('')).toEqual([]);
  });

  it('keeps plain Persian as one RTL run', () => {
    const runs = bidiRuns('سلام دنیا');
    expect(runShape(runs)).toEqual([{ dir: 'rtl', text: 'سلام دنیا' }]);
    expectPartition('سلام دنیا', runs);
  });

  it('keeps plain Latin as one LTR run', () => {
    const runs = bidiRuns('hello world');
    expect(runShape(runs)).toEqual([{ dir: 'ltr', text: 'hello world' }]);
    expectPartition('hello world', runs);
  });

  it('isolates a Latin term inside Persian as one LTR run', () => {
    const text = 'من hard code را دوست دارم';
    const runs = bidiRuns(text);
    expect(runShape(runs)).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'hard code' },
      { dir: 'rtl', text: ' را دوست دارم' },
    ]);
    expectPartition(text, runs);
  });

  it('keeps punctuation between Latin words inside the LTR run', () => {
    const text = 'من Docker, Kubernetes و SQLite را دارم';
    expect(runShape(bidiRuns(text))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'Docker, Kubernetes' },
      { dir: 'rtl', text: ' و ' },
      { dir: 'ltr', text: 'SQLite' },
      { dir: 'rtl', text: ' را دارم' },
    ]);
  });

  it('keeps internal punctuation of versions and URLs inside the token', () => {
    expect(runShape(bidiRuns('نسخه 3.14 از Docker'))).toEqual([
      { dir: 'rtl', text: 'نسخه ' },
      { dir: 'ltr', text: '3.14' },
      { dir: 'rtl', text: ' از ' },
      { dir: 'ltr', text: 'Docker' },
    ]);
  });

  it('keeps hyphenated and apostrophe Latin words as one token', () => {
    expect(runShape(bidiRuns('من well-known را دارم'))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'well-known' },
      { dir: 'rtl', text: ' را دارم' },
    ]);
    expect(runShape(bidiRuns("من don't را دارم"))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: "don't" },
      { dir: 'rtl', text: ' را دارم' },
    ]);
  });

  it('keeps trailing plus signs of a Latin term inside its run', () => {
    expect(runShape(bidiRuns('من C++ را دوست دارم'))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'C++' },
      { dir: 'rtl', text: ' را دوست دارم' },
    ]);
  });

  it('keeps a leading at sign or hash of a Latin handle inside its run', () => {
    expect(runShape(bidiRuns('حساب @sina_codes را ببین'))).toEqual([
      { dir: 'rtl', text: 'حساب ' },
      { dir: 'ltr', text: '@sina_codes' },
      { dir: 'rtl', text: ' را ببین' },
    ]);
    expect(runShape(bidiRuns('هشتگ #Superpowers عالی است'))).toEqual([
      { dir: 'rtl', text: 'هشتگ ' },
      { dir: 'ltr', text: '#Superpowers' },
      { dir: 'rtl', text: ' عالی است' },
    ]);
  });

  it('makes standalone Latin digits one LTR run', () => {
    expect(runShape(bidiRuns('سال 1400 بود'))).toEqual([
      { dir: 'rtl', text: 'سال ' },
      { dir: 'ltr', text: '1400' },
      { dir: 'rtl', text: ' بود' },
    ]);
  });

  it('keeps Persian digits inside the RTL run', () => {
    expect(runShape(bidiRuns('سال ۱۴۰۰ بود'))).toEqual([{ dir: 'rtl', text: 'سال ۱۴۰۰ بود' }]);
  });

  it('keeps a Persian suffix joined by tatweel outside the Latin run', () => {
    const text = `من Docker${TATWEEL_CHAR}ه را دارم`;
    expect(runShape(bidiRuns(text))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'Docker' },
      { dir: 'rtl', text: `${TATWEEL_CHAR}ه را دارم` },
    ]);
  });

  it('keeps a directly attached Persian suffix outside the Latin run', () => {
    expect(runShape(bidiRuns('من Dockerه را دارم'))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'Docker' },
      { dir: 'rtl', text: 'ه را دارم' },
    ]);
  });

  it('breaks before a Latin word carrying a ZWNJ Persian suffix', () => {
    const text = `یه agent plan${ZWNJ_CHAR}ت رو`;
    const runs = bidiRuns(text);
    expect(runShape(runs)).toEqual([
      { dir: 'rtl', text: 'یه ' },
      { dir: 'ltr', text: 'agent' },
      { dir: 'rtl', text: ' ' },
      { dir: 'ltr', text: 'plan' },
      { dir: 'rtl', text: `${ZWNJ_CHAR}ت رو` },
    ]);
    expectPartition(text, runs);
  });

  it('honours an explicit RLM as a run break between Latin words', () => {
    const text = `من agent${RLM_CHAR}plan را دارم`;
    expect(runShape(bidiRuns(text))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'agent' },
      { dir: 'rtl', text: RLM_CHAR },
      { dir: 'ltr', text: 'plan' },
      { dir: 'rtl', text: ' را دارم' },
    ]);
  });

  it('keeps emoji after Persian in the RTL run and breaks Latin runs around it', () => {
    expect(runShape(bidiRuns('من خوشحالم 😀'))).toEqual([{ dir: 'rtl', text: 'من خوشحالم 😀' }]);
    expect(runShape(bidiRuns('من Docker 😀 Kubernetes را دارم'))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'Docker' },
      { dir: 'rtl', text: ' 😀 ' },
      { dir: 'ltr', text: 'Kubernetes' },
      { dir: 'rtl', text: ' را دارم' },
    ]);
  });

  it('breaks a Latin sequence around Arabic punctuation and merges touching tokens', () => {
    expect(runShape(bidiRuns('من plan؟ Docker را دارم'))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'plan' },
      { dir: 'rtl', text: '؟ ' },
      { dir: 'ltr', text: 'Docker' },
      { dir: 'rtl', text: ' را دارم' },
    ]);
    expect(runShape(bidiRuns('من plan@sina_codes را دارم'))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'plan@sina_codes' },
      { dir: 'rtl', text: ' را دارم' },
    ]);
    expect(runShape(bidiRuns('1400@sina_codesسلام'))).toEqual([
      { dir: 'ltr', text: '1400@sina_codes' },
      { dir: 'rtl', text: 'سلام' },
    ]);
    expect(runShape(bidiRuns('من Docker\u0301 Kubernetes را دارم'))).toEqual([
      { dir: 'rtl', text: 'من ' },
      { dir: 'ltr', text: 'Docker' },
      { dir: 'rtl', text: '\u0301 ' },
      { dir: 'ltr', text: 'Kubernetes' },
      { dir: 'rtl', text: ' را دارم' },
    ]);
  });

  it('keeps trailing sentence punctuation outside the Latin run', () => {
    expect(runShape(bidiRuns('من گفتم hello. امروز'))).toEqual([
      { dir: 'rtl', text: 'من گفتم ' },
      { dir: 'ltr', text: 'hello' },
      { dir: 'rtl', text: '. امروز' },
    ]);
  });

  it('keeps surrounding prose punctuation outside the Latin run', () => {
    expect(runShape(bidiRuns('«Docker» را دارم'))).toEqual([
      { dir: 'rtl', text: '«' },
      { dir: 'ltr', text: 'Docker' },
      { dir: 'rtl', text: '» را دارم' },
    ]);
  });

  it('puts leading and trailing spaces in RTL runs around a Latin run', () => {
    expect(runShape(bidiRuns('  hello  '))).toEqual([
      { dir: 'rtl', text: '  ' },
      { dir: 'ltr', text: 'hello' },
      { dir: 'rtl', text: '  ' },
    ]);
  });

  it('returns one RTL run for whitespace-only text', () => {
    expect(runShape(bidiRuns('   '))).toEqual([{ dir: 'rtl', text: '   ' }]);
  });

  it('keeps highlights as spans inside the run that contains them', () => {
    const text = 'من skill Superpowers را دوست دارم';
    const start = text.indexOf('Superpowers');
    const runs = bidiRuns(text, [{ start, end: start + 'Superpowers'.length, tone: 'blue' }]);
    const ltrRun = runs.find((run) => run.dir === 'ltr');
    expect(ltrRun?.highlights).toEqual([
      { start, end: start + 'Superpowers'.length, tone: 'blue' },
    ]);
    expectPartition(text, runs);
  });

  it('keeps a highlight on Persian words in the RTL run', () => {
    const text = 'نسخه\u200Cی قدیمی ۷۰ تا صفحه';
    const start = text.indexOf('۷۰ تا');
    const runs = bidiRuns(text, [{ start, end: start + 5, tone: 'bad' }]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.highlights).toEqual([{ start, end: start + 5, tone: 'bad' }]);
  });

  it('intersects a highlight crossing run boundaries per run', () => {
    const text = 'من hard code را دوست دارم';
    const highlight: HighlightSpan = { start: 0, end: text.length, tone: 'brand' };
    const runs = bidiRuns(text, [highlight]);
    for (const run of runs) {
      expect(run.highlights).toEqual([{ start: run.start, end: run.end, tone: 'brand' }]);
    }
  });

  it('clamps highlights to the text and drops empty or inverted spans', () => {
    const text = 'سلام Docker';
    const runs = bidiRuns(text, [
      { start: -5, end: 1000 },
      { start: 4, end: 4 },
      { start: 8, end: 3 },
      { start: Number.NaN, end: 5 },
    ]);
    const allHighlights = runs.flatMap((run) => run.highlights);
    expect(allHighlights).toEqual([
      { start: 0, end: 5 },
      { start: 5, end: text.length },
    ]);
  });

  it('keeps overlapping highlights as separate spans', () => {
    const text = 'من hard code را دارم';
    const runs = bidiRuns(text, [
      { start: 3, end: 8 },
      { start: 6, end: 12, tone: 'safe' },
    ]);
    const ltrRun = runs.find((run) => run.dir === 'ltr');
    expect(ltrRun?.highlights).toEqual([
      { start: 3, end: 8 },
      { start: 6, end: 12, tone: 'safe' },
    ]);
  });

  it('omits the tone key when a highlight has no tone', () => {
    const runs = bidiRuns('Docker', [{ start: 0, end: 6 }]);
    expect(runs[0]?.highlights).toEqual([{ start: 0, end: 6 }]);
    expect(runs[0]?.highlights[0]).not.toHaveProperty('tone');
  });
});
