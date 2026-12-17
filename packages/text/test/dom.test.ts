import { readFileSync } from 'node:fs';

import { CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

import type { HighlightSpan } from '../src/index.js';
import { bidiRuns, bidiRunsToHtml, captionLineToHtml, captionLinesToHtml } from '../src/index.js';

/**
 * DOM tests for `packages/text/src/dom.ts` (task P3.06): bidi runs become
 * HTML with `dir="rtl"` on the line and exactly one `<bdi dir="ltr">` per
 * Latin run, highlights staying as spans inside their run. There is no DOM
 * library in the workspace lockfile, so the DOM order checks below read
 * the generated HTML back in document order: stripping the tags (and
 * unescaping the entities) must return the normalised line, and the
 * `<bdi>` contents in order must equal the expected Latin run texts.
 */

/**
 * One corpus run highlight as written in `corpus.yaml`.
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
 * One corpus case in `tests/fixtures/persian/corpus.yaml`, reduced to the
 * fields the DOM order test needs.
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
  cases: z.array(CorpusCaseSchema),
});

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
 * HTML entities the DOM helpers emit, for reading generated markup back.
 */
const HTML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&amp;': '&',
};

/**
 * Reads generated HTML back as the text a reader sees, in document order:
 * tags removed, entities unescaped in a single pass so an escaped
 * ampersand cannot be decoded twice.
 *
 * @param html - Generated HTML fragment.
 * @returns The visible text in document order.
 */
function visibleText(html: string): string {
  const withoutTags = html.replaceAll(/<[^>]*>/g, '');
  return withoutTags.replaceAll(
    /&(?:lt|gt|quot|amp);|&#39;/g,
    (entity) => HTML_ENTITIES[entity] ?? entity,
  );
}

/**
 * The contents of every `<bdi dir="ltr">` element, in document order, as
 * visible text.
 *
 * @param html - Generated HTML fragment.
 * @returns One entry per Latin run element.
 */
function ltrRunTexts(html: string): string[] {
  const contents: string[] = [];
  for (const match of html.matchAll(/<bdi dir="ltr">(.*?)<\/bdi>/gs)) {
    contents.push(visibleText(match[1] ?? ''));
  }
  return contents;
}

/**
 * Unit tests for the runs-to-HTML helpers.
 */
describe('caption DOM helpers', () => {
  it('renders plain Persian as one rtl line with no bdi', () => {
    expect(captionLineToHtml('سلام دنیا')).toBe(
      '<span class="caption-line" dir="rtl">سلام دنیا</span>',
    );
  });

  it('wraps a Latin term in exactly one bdi', () => {
    expect(captionLineToHtml('من hard code را دوست دارم')).toBe(
      '<span class="caption-line" dir="rtl">من <bdi dir="ltr">hard code</bdi> را دوست دارم</span>',
    );
  });

  it('keeps a highlight inside its Latin run without splitting the bdi', () => {
    const text = 'من skill Superpowers را دوست دارم';
    const start = text.indexOf('Superpowers');
    const html = captionLineToHtml(text, [
      { start, end: start + 'Superpowers'.length, tone: 'blue' },
    ]);
    expect(html).toBe(
      '<span class="caption-line" dir="rtl">من <bdi dir="ltr">skill ' +
        '<span class="caption-highlight" data-tone="blue">Superpowers</span></bdi> را دوست دارم</span>',
    );
    expect([...html.matchAll(/<bdi dir="ltr">/g)]).toHaveLength(1);
  });

  it('renders a highlight on Persian words inside the rtl run', () => {
    const text = 'نسخه قدیمی ۷۰ تا صفحه';
    const start = text.indexOf('۷۰ تا');
    const html = captionLineToHtml(text, [{ start, end: start + 5, tone: 'bad' }]);
    expect(html).toContain('<span class="caption-highlight" data-tone="bad">۷۰ تا</span>');
    expect(ltrRunTexts(html)).toEqual([]);
    expect(visibleText(html)).toBe(text);
  });

  it('omits data-tone when a highlight has no tone', () => {
    const html = captionLineToHtml('Docker is great', [{ start: 0, end: 6 }]);
    expect(html).toContain('<span class="caption-highlight">Docker</span>');
  });

  it('keeps overlapping highlights nested without changing the text', () => {
    const text = 'من hard code را دارم';
    const html = captionLineToHtml(text, [
      { start: 3, end: 8 },
      { start: 6, end: 12, tone: 'safe' },
    ]);
    expect(visibleText(html)).toBe(text);
    expect(ltrRunTexts(html)).toEqual(['hard code']);
    expect(html).toContain('data-tone="safe"');
  });

  it('escapes markup characters in caption text', () => {
    const html = captionLineToHtml('من <x> و "y" را دارم');
    expect(html).not.toContain('<x>');
    expect(visibleText(html)).toBe('من <x> و "y" را دارم');
  });

  it('escapes ampersands and apostrophes in caption text', () => {
    const html = captionLineToHtml("it's a & b");
    expect(html).toContain('&amp;');
    expect(html).toContain('&#39;');
    expect(visibleText(html)).toBe("it's a & b");
  });

  it('escapes markup characters in a highlight tone attribute', () => {
    const html = captionLineToHtml('Docker is great', [{ start: 0, end: 6, tone: 'a"b<c' }]);
    expect(html).toContain('data-tone="a&quot;b&lt;c"');
    expect(html).not.toContain('data-tone="a"b');
  });

  it('throws a typed finding for an empty highlight phrase', () => {
    let caught: unknown;
    try {
      captionLinesToHtml([{ text: 'سلام دنیا', highlights: [{ text: '' }] }]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
  });

  it('renders empty text as an empty rtl line', () => {
    expect(captionLineToHtml('')).toBe('<span class="caption-line" dir="rtl"></span>');
    expect(bidiRunsToHtml([])).toBe('');
  });

  it('converts runs with a whole-line highlight in place', () => {
    const text = 'من hard code را دوست دارم';
    const html = bidiRunsToHtml(bidiRuns(text, [{ start: 0, end: text.length, tone: 'brand' }]));
    expect(visibleText(html)).toBe(text);
    expect(ltrRunTexts(html)).toEqual(['hard code']);
    expect(html).toContain('data-tone="brand"');
  });

  it('builds a multi-line rtl container from caption text lines', () => {
    const html = captionLinesToHtml([
      { text: 'سلام دنیا' },
      { text: 'من skill Superpowers را دارم', highlights: [{ text: 'Superpowers', tone: 'blue' }] },
    ]);
    expect(html.startsWith('<span class="caption-lines" dir="rtl">')).toBe(true);
    expect([...html.matchAll(/class="caption-line" dir="rtl"/g)]).toHaveLength(2);
    expect(ltrRunTexts(html)).toEqual(['skill Superpowers']);
    expect(visibleText(html)).toBe('سلام دنیامن skill Superpowers را دارم');
  });

  it('colours successive occurrences of an identical highlight phrase', () => {
    const html = captionLinesToHtml([
      {
        text: 'Docker و Docker دارم',
        highlights: [
          { text: 'Docker', tone: 'blue' },
          { text: 'Docker', tone: 'blue' },
        ],
      },
    ]);
    const colouredOccurrences = html.matchAll(
      /<span class="caption-highlight" data-tone="blue">Docker<\/span>/g,
    );
    expect([...colouredOccurrences]).toHaveLength(2);
    expect(visibleText(html)).toBe('Docker و Docker دارم');
  });

  it('throws a typed finding when a highlight phrase is not in the line', () => {
    let caught: unknown;
    try {
      captionLinesToHtml([{ text: 'سلام دنیا', highlights: [{ text: 'Docker', tone: 'blue' }] }]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E1001');
      expect(caught.finding.message).toContain('Docker');
    }
  });
});

/**
 * DOM order tests for every valid corpus line: lines with an error
 * finding (thousands separator, em or en dash) never reach a caption
 * block, so they are skipped here; every other line must come back in
 * the same visible order with one bdi per expected Latin run.
 */
describe('corpus lines in the DOM', () => {
  const validCases = loadCorpus().filter(
    (corpusCase) => !corpusCase.findings.some((code) => code.startsWith('CR-E')),
  );

  it('has valid lines to check', () => {
    expect(validCases.length).toBeGreaterThan(0);
  });

  it.each(validCases)('case $id keeps its visible order', (corpusCase) => {
    const highlights = caseHighlight(
      corpusCase.normalized,
      corpusCase.highlight,
      corpusCase.highlightTone,
    );
    const html = captionLineToHtml(corpusCase.normalized, highlights);
    expect(html.startsWith('<span class="caption-line" dir="rtl">')).toBe(true);
    expect(html.endsWith('</span>')).toBe(true);
    expect(visibleText(html)).toBe(corpusCase.normalized);
    const expectedLatinRuns = corpusCase.runs
      .filter((run) => run.dir === 'ltr')
      .map((run) => run.text);
    expect(ltrRunTexts(html)).toEqual(expectedLatinRuns);
    if (corpusCase.highlightTone !== undefined) {
      expect(html).toContain(`data-tone="${corpusCase.highlightTone}"`);
    }
  });
});
