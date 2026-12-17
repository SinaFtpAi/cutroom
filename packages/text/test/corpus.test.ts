import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import type { HighlightSpan } from '../src/index.js';
import { bidiRuns, convertDigits, lintPersianText, normalizePersianText } from '../src/index.js';

/**
 * One corpus run highlight as written in `corpus.yaml`: the highlighted
 * substring inside the run text, with its tone when the case sets one.
 */
const CorpusRunHighlightSchema = z.strictObject({
  text: z.string(),
  tone: z.string().optional(),
});

/**
 * One expected bidi run in `corpus.yaml`.
 */
const CorpusRunSchema = z.strictObject({
  dir: z.enum(['ltr', 'rtl']),
  text: z.string(),
  highlights: z.array(CorpusRunHighlightSchema).optional(),
});

/**
 * One corpus case in `tests/fixtures/persian/corpus.yaml`: raw input, its
 * normalised form, both digit styles, an optional highlighted phrase, the
 * expected runs and the expected finding codes.
 */
const CorpusCaseSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string(),
  normalized: z.string(),
  digits: z.strictObject({
    persian: z.string(),
    latin: z.string(),
  }),
  highlight: z.string().optional(),
  highlightTone: z.string().optional(),
  runs: z.array(CorpusRunSchema).min(1),
  findings: z.array(z.string()),
});

/**
 * The whole corpus file.
 */
const CorpusSchema = z.strictObject({
  version: z.literal(1),
  cases: z.array(CorpusCaseSchema).min(1),
});

/**
 * The corpus case ids `plan/testing.md` section 4 requires. The corpus
 * test fails if any of them disappears, so the corpus cannot silently
 * shrink.
 */
const REQUIRED_CASE_IDS = [
  'plain-persian',
  'zwnj-words',
  'arabic-letters',
  'persian-digits',
  'latin-digits',
  'thousands-separator-persian',
  'latin-term-hard-code',
  'latin-highlight-inside-run',
  'persian-suffix-tatweel',
  'persian-suffix-production-ready',
  'persian-suffix-staging',
  'latin-only-wrapped-rtl-base',
  'emoji-after-persian',
  'trailing-arabic-question-mark',
  'trailing-exclamation',
  'trailing-period',
  'em-dash',
  'en-dash-between-persian-digits',
  'two-line-wrap-long-line',
] as const;

/**
 * Loads and validates the corpus fixture at the repository root.
 *
 * @returns The parsed corpus cases.
 * @throws When the file is missing or does not match the schema above.
 */
function loadCorpus(): z.infer<typeof CorpusCaseSchema>[] {
  const url = new URL('../../../tests/fixtures/persian/corpus.yaml', import.meta.url);
  const raw: unknown = parse(readFileSync(url, 'utf8'));
  return CorpusSchema.parse(raw).cases;
}

/**
 * Builds the highlight span for a corpus case, locating its phrase in the
 * normalised text.
 *
 * @param normalized - The normalised case text.
 * @param highlight - Highlighted phrase, when the case sets one.
 * @param tone - Highlight tone, when the case sets one.
 * @returns Zero or one highlight span.
 */
function caseHighlight(
  normalized: string,
  highlight: string | undefined,
  tone: string | undefined,
): HighlightSpan[] {
  if (highlight === undefined) {
    return [];
  }
  const start = normalized.indexOf(highlight);
  if (start < 0) {
    throw new Error(`Corpus highlight not found in normalised text: ${highlight}`);
  }
  return [{ start, end: start + highlight.length, ...(tone === undefined ? {} : { tone }) }];
}

/**
 * Corpus tests: every line of `tests/fixtures/persian/corpus.yaml` with
 * its expected normalisation, digit styles, bidi runs and findings.
 */
describe('Persian corpus', () => {
  const cases = loadCorpus();

  it('contains every case required by plan/testing.md section 4', () => {
    const ids = cases.map((corpusCase) => corpusCase.id);
    for (const requiredId of REQUIRED_CASE_IDS) {
      expect(ids).toContain(requiredId);
    }
  });

  it('has unique case ids', () => {
    const ids = cases.map((corpusCase) => corpusCase.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(cases)('case $id matches its expectations', (corpusCase) => {
    const normalized = normalizePersianText(corpusCase.text);
    expect(normalized).toBe(corpusCase.normalized);

    expect(convertDigits(normalized, 'persian')).toBe(corpusCase.digits.persian);
    expect(convertDigits(normalized, 'latin')).toBe(corpusCase.digits.latin);

    const highlights = caseHighlight(normalized, corpusCase.highlight, corpusCase.highlightTone);
    const runs = bidiRuns(normalized, highlights);
    expect(runs.map((run) => run.text).join('')).toBe(normalized);
    expect(
      runs.map((run) => ({
        dir: run.dir,
        text: run.text,
        highlights: run.highlights.map((span) => ({
          text: normalized.slice(span.start, span.end),
          ...(span.tone === undefined ? {} : { tone: span.tone }),
        })),
      })),
    ).toEqual(
      corpusCase.runs.map((run) => ({
        dir: run.dir,
        text: run.text,
        highlights: run.highlights ?? [],
      })),
    );

    const codes = lintPersianText(normalized, { highlights }).map((finding) => finding.code);
    expect(codes).toEqual(corpusCase.findings);
  });
});
