import { describe, expect, it } from 'vitest';

import { FeedbackEventTable } from '../src/feedback/index.js';
import {
  SAID_VS_SCRIPT_EVENT_KIND,
  diffSaidAgainstScript,
  isSaidVsScriptFeedback,
  recordSaidVsScriptFeedback,
} from '../src/said-vs-script.js';
import type { SaidVsScriptInput } from '../src/said-vs-script.js';

/** Fixed clock start for deterministic feedback-event stamps. */
const BASE_TIME = '2026-12-15T09:00:00.000Z';

/**
 * Builds a feedback table with deterministic ids and a moving clock.
 *
 * @returns The table.
 */
function makeTable(): FeedbackEventTable {
  let idCount = 0;
  let tick = 0;
  return new FeedbackEventTable({
    now: () => new Date(Date.parse(BASE_TIME) + tick++ * 1000),
    idFactory: () => `said-${String(++idCount)}`,
  });
}

/**
 * The four-line fixture of the task: three reworded lines and one line
 * whose wording matches once Persian spelling, digits and ZWNJ
 * compounds are normalised.
 *
 * @param overrides - Fields to replace on the default fixture.
 * @returns The input passed to the said-versus-script module.
 */
function fixture(overrides: Partial<SaidVsScriptInput> = {}): SaidVsScriptInput {
  return {
    editId: 'edit-1',
    formatId: 'format-1',
    authorId: 'approver-1',
    lines: [
      { id: '1', text: 'خیلی عالی بود' },
      { id: '2', text: 'سریع حرکت کن' },
      { id: '3', text: 'We ship every week' },
      { id: '4', text: 'علي می‌خواهم ۱۴۰۰' },
    ],
    picks: [
      { lineId: '1', start: 0, end: 2 },
      { lineId: '2', start: 3, end: 5 },
      { lineId: '3', start: 6, end: 8 },
      { lineId: '4', start: 9, end: 12 },
    ],
    words: [
      { text: 'خیلی', start: 0.2, end: 0.5 },
      { text: 'خوب', start: 0.6, end: 1 },
      { text: 'بود', start: 1.1, end: 1.4 },
      // A word between two picks belongs to no line: it must not leak
      // into either take's wording.
      { text: 'دور', start: 2.5, end: 2.7 },
      { text: 'آرام', start: 3.2, end: 3.6 },
      { text: 'حرکت', start: 3.8, end: 4.2 },
      { text: 'کن', start: 4.3, end: 4.5 },
      { text: 'We', start: 6.1, end: 6.3 },
      { text: 'ship', start: 6.4, end: 6.6 },
      { text: 'each', start: 6.7, end: 7 },
      { text: 'week', start: 7.1, end: 7.4 },
      // The aligner writes the ZWNJ compound «می‌خواهم» as two words,
      // Arabic yeh as Persian yeh and the digits as ASCII: none of
      // these is a wording difference.
      { text: 'علی', start: 9.2, end: 9.5 },
      { text: 'می', start: 9.6, end: 9.8 },
      { text: 'خواهم', start: 9.9, end: 10.4 },
      { text: '1400', start: 10.6, end: 11 },
    ],
    ...overrides,
  };
}

describe('said-versus-script diff (P13.10)', () => {
  it('reports one difference per reworded line and none for a normalised match', () => {
    const differences = diffSaidAgainstScript(fixture());
    expect(differences.map((difference) => difference.lineId)).toEqual(['1', '2', '3']);
    expect(differences[0]).toEqual({
      lineId: '1',
      script: 'خیلی عالی بود',
      said: 'خیلی خوب بود',
      removedWords: ['عالی'],
      addedWords: ['خوب'],
      pick: { lineId: '1', start: 0, end: 2 },
    });
    expect(differences[1]?.removedWords).toEqual(['سریع']);
    expect(differences[1]?.addedWords).toEqual(['آرام']);
    expect(differences[2]?.removedWords).toEqual(['every']);
    expect(differences[2]?.addedWords).toEqual(['each']);
  });

  it('keeps a word that starts inside the pick edge tolerance and drops one outside it', () => {
    const included = diffSaidAgainstScript({
      editId: 'edit-1',
      authorId: 'approver-1',
      lines: [{ id: '1', text: 'الف ب' }],
      picks: [{ lineId: '1', start: 1, end: 2 }],
      words: [
        { text: 'الف', start: 0.96, end: 1 },
        { text: 'ب', start: 1.1, end: 1.2 },
      ],
    });
    expect(included).toEqual([]);

    const excluded = diffSaidAgainstScript({
      editId: 'edit-1',
      authorId: 'approver-1',
      lines: [{ id: '1', text: 'الف ب' }],
      picks: [{ lineId: '1', start: 1, end: 2 }],
      words: [
        { text: 'الف', start: 0.94, end: 0.98 },
        { text: 'ب', start: 1.1, end: 1.2 },
      ],
    });
    expect(excluded.map((difference) => difference.removedWords)).toEqual([['الف']]);
  });

  it('folds Arabic-Indic digits, diacritics, tatweel and punctuation', () => {
    const [difference] = diffSaidAgainstScript({
      editId: 'edit-1',
      authorId: 'approver-1',
      lines: [{ id: '1', text: '١٤٠٠ عَلیـ!' }],
      picks: [{ lineId: '1', start: 0, end: 2 }],
      words: [
        { text: '1400', start: 0.2, end: 0.5 },
        { text: 'علی', start: 0.6, end: 1 },
      ],
    });
    expect(difference).toBeUndefined();
  });

  it('counts a moved word as a difference', () => {
    const [difference] = diffSaidAgainstScript({
      editId: 'edit-1',
      authorId: 'approver-1',
      lines: [{ id: '1', text: 'الف ب ج' }],
      picks: [{ lineId: '1', start: 0, end: 2 }],
      words: [
        { text: 'ب', start: 0.2, end: 0.4 },
        { text: 'الف', start: 0.5, end: 0.8 },
        { text: 'ج', start: 0.9, end: 1.1 },
      ],
    });
    expect(difference?.said).toBe('ب الف ج');
    expect(difference?.removedWords).toEqual(['الف']);
    expect(difference?.addedWords).toEqual(['الف']);
  });

  it('skips a blank line, a line with no pick and a picked take whose words are not timed', () => {
    const differences = diffSaidAgainstScript(
      fixture({
        lines: [
          { id: '1', text: 'خط بی‌پیک' },
          { id: '2', text: 'خط بی‌واژه' },
          { id: '3', text: '   ' },
        ],
        picks: [
          { lineId: '2', start: 20, end: 22 },
          { lineId: '3', start: 23, end: 24 },
        ],
        words: [
          { text: 'خط', start: 30, end: 31 },
          { text: 'خط', start: 23.2, end: 23.6 },
        ],
      }),
    );
    expect(differences).toEqual([]);
  });
});

describe('said-versus-script feedback (P13.10)', () => {
  it('records three script-wording events with their words, take and author', async () => {
    const table = makeTable();
    const rows = await recordSaidVsScriptFeedback(table, fixture());

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.id)).toEqual(['said-1', 'said-2', 'said-3']);
    for (const row of rows) {
      expect(row.station).toBe('script');
      expect(row.kind).toBe('note');
      expect(row.topic).toBe('other');
      expect(row.editId).toBe('edit-1');
      expect(row.formatId).toBe('format-1');
      expect(row.authorId).toBe('approver-1');
      // The learning pass reads open events only.
      expect(row.outcome).toBe('pending');
      expect(isSaidVsScriptFeedback(row)).toBe(true);
    }

    const first = rows[0];
    expect(first?.text).toContain('Line 1');
    expect(first?.text).toContain('خیلی عالی بود');
    expect(first?.text).toContain('خیلی خوب بود');
    expect(first?.text).not.toMatch(/[\u2013\u2014]/u);
    expect(first?.responseDiff).toEqual({
      source: 'said-vs-script',
      kind: 'script',
      lineId: '1',
      script: 'خیلی عالی بود',
      said: 'خیلی خوب بود',
      removedWords: ['عالی'],
      addedWords: ['خوب'],
      pick: { start: 0, end: 2 },
    });
  });

  it('exposes the script kind and selects only its own events for the learning pass', async () => {
    expect(SAID_VS_SCRIPT_EVENT_KIND).toBe('script');
    const table = makeTable();
    const plainNote = await table.record({
      editId: 'edit-1',
      station: 'script',
      kind: 'note',
      authorId: 'approver-1',
      text: 'A plain script note.',
      createdAt: BASE_TIME,
    });
    const [scriptEvent] = await recordSaidVsScriptFeedback(table, fixture());

    expect(isSaidVsScriptFeedback(plainNote)).toBe(false);
    expect(scriptEvent !== undefined && isSaidVsScriptFeedback(scriptEvent)).toBe(true);
  });
});
