import { describe, expect, it } from 'vitest';
import type { ScriptLine } from '@cutwright/schema';

import { ApiError } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';
import type { KeyValueStorage } from '../src/session/session.js';
import * as scriptModule from '../src/stations/script/index.js';
import { createScriptApiClient } from '../src/stations/script/api.js';
import { alignScriptTranscript, countMismatches, matchKey } from '../src/stations/script/diff.js';
import {
  nextScriptLineId,
  scriptLinesAreValid,
  updateScriptLineText,
  withAddedScriptLine,
  withScriptLineOptional,
  withoutScriptLine,
} from '../src/stations/script/lines.js';
import {
  findMissingScriptKeys,
  scriptCatalogues,
  translateScript,
} from '../src/stations/script/messages.js';
import {
  PERSIAN_DASH_CODE,
  PERSIAN_THOUSANDS_SEPARATOR_CODE,
  scriptTextIssues,
} from '../src/stations/script/persian.js';
import {
  READ_SHEET_CACHE_KEY,
  createReadSheetState,
  loadReadSheetLines,
  readSheetAdvanceForKey,
  readSheetAdvanceForSwipe,
  readSheetCacheKey,
  readSheetGoTo,
  readSheetNext,
  readSheetPrevious,
  saveReadSheetLines,
} from '../src/stations/script/read-sheet.js';

/**
 * The script station (task P10.05, F-111): the message catalogue
 * parity, the Persian rules checked as you type (C8, finding codes
 * CR-E5201 and CR-E5202 of `@cutwright/text`), the transcript beside
 * the script with mismatched words marked, the read sheet paging
 * and offline cache, the editor line helpers, and the script API
 * client boundary. The rendered editor, read sheet and transcript
 * marks are pinned in `script-render.test.ts`; the browser journey
 * is `e2e/script.spec.ts`.
 */

const ZWNJ = '\u200C';

/**
 * Builds one fake storage the read sheet cache uses.
 *
 * @param initial - The stored entries.
 * @returns The fake storage and its entries.
 */
function fakeStorage(initial: Record<string, string> = {}): {
  storage: KeyValueStorage;
  entries: Map<string, string>;
} {
  const entries = new Map<string, string>(Object.entries(initial));
  const storage: KeyValueStorage = {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
  return { storage, entries };
}

/**
 * Builds one envelope JSON body as the server returns it.
 *
 * @param result - The envelope result value.
 * @returns The JSON text.
 */
function envelopeJson(result: unknown): string {
  return JSON.stringify({
    ok: true,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  });
}

/**
 * A fake fetch that records url, method and body and answers per route.
 *
 * @param handler - Builds the result value for one url.
 * @returns The fake fetch and its calls.
 */
function fakeFetch(handler: (url: string) => unknown): {
  fetchFn: FetchLike;
  calls: { url: string; method: string; body: string | undefined }[];
} {
  const calls: { url: string; method: string; body: string | undefined }[] = [];
  const fetchFn: FetchLike = (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(JSON.parse(envelopeJson(handler(url))) as unknown),
    });
  };
  return { fetchFn, calls };
}

const LINES: ScriptLine[] = [
  { id: '1', text: `من سایت را با سرعت ساختم` },
  { id: '2', text: `می${ZWNJ}خواهم دوباره تست کنم` },
];

const FIRST_LINE: ScriptLine = { id: '1', text: 'من سایت را با سرعت ساختم' };

describe('script module barrel', () => {
  it('exports the station, the API client factory and the pure helpers', () => {
    expect(scriptModule.ScriptStation).toBeDefined();
    expect(scriptModule.ReadSheet).toBeDefined();
    expect(typeof scriptModule.createScriptApiClient).toBe('function');
    expect(typeof scriptModule.alignScriptTranscript).toBe('function');
    expect(typeof scriptModule.scriptTextIssues).toBe('function');
  });
});

describe('script message catalogues', () => {
  it('carry the same keys in English and Persian, both directions', () => {
    expect(findMissingScriptKeys(scriptCatalogues.en, scriptCatalogues.fa)).toEqual([]);
    expect(findMissingScriptKeys(scriptCatalogues.fa, scriptCatalogues.en)).toEqual([]);
  });

  it('hold no em dash or en dash in any user-visible value (C8)', () => {
    for (const catalogue of [scriptCatalogues.en, scriptCatalogues.fa]) {
      for (const value of Object.values(catalogue)) {
        expect(value).not.toContain('\u2014');
        expect(value).not.toContain('\u2013');
      }
    }
  });

  it('fills slots and keeps a missing slot visible', () => {
    expect(translateScript('en', 'script.readSheet.position', { current: '1', total: '2' })).toBe(
      'Line 1 of 2',
    );
    expect(translateScript('fa', 'script.readSheet.position', { current: '۱' })).toContain(
      '{total}',
    );
  });
});

describe('Persian rules checked as you type', () => {
  it('flags a thousands separator inside a Persian number with CR-E5201', () => {
    const text = 'قیمت ۱,۴۰۰ تومان است';
    const issues = scriptTextIssues(text);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe(PERSIAN_THOUSANDS_SEPARATOR_CODE);
    expect(issues[0]?.match).toBe('۱,۴۰۰');
    expect(text.slice(issues[0]?.start, issues[0]?.end)).toBe(',');
  });

  it('flags the Persian thousands separator and both dashes, thousands first', () => {
    const issues = scriptTextIssues('عدد ۱\u066C۴۰۰ است \u2014 سلام');
    expect(issues.map((issue) => issue.code)).toEqual([
      PERSIAN_THOUSANDS_SEPARATOR_CODE,
      PERSIAN_DASH_CODE,
    ]);
    const dashIssues = scriptTextIssues('سلام \u2013 دنیا');
    expect(dashIssues.map((issue) => issue.code)).toEqual([PERSIAN_DASH_CODE]);
  });

  it('turns only the dash rule off when banDashes is false (task P14.08)', () => {
    // Mirrors the preset key text.ban_dashes: the dash stays silent
    // while the thousands-separator rule keeps firing.
    expect(scriptTextIssues('سلام \u2014 دنیا', { banDashes: false })).toEqual([]);
    const issues = scriptTextIssues('عدد ۱\u066C۴۰۰ است \u2014 سلام', { banDashes: false });
    expect(issues.map((issue) => issue.code)).toEqual([PERSIAN_THOUSANDS_SEPARATOR_CODE]);
    // Without the option the strict default still flags the dash.
    expect(scriptTextIssues('سلام \u2014 دنیا').map((issue) => issue.code)).toEqual([
      PERSIAN_DASH_CODE,
    ]);
  });

  it('turns only the dash rule off when banDashes is false (task P14.08)', () => {
    // Mirrors the preset key text.ban_dashes: the thousands rule still
    // fires, and the default (no options) still flags the dash.
    const issues = scriptTextIssues('عدد ۱\u066C۴۰۰ است \u2014 سلام', { banDashes: false });
    expect(issues.map((issue) => issue.code)).toEqual([PERSIAN_THOUSANDS_SEPARATOR_CODE]);
    expect(scriptTextIssues('سلام \u2014 دنیا', { banDashes: false })).toEqual([]);
    expect(scriptTextIssues('سلام \u2014 دنیا')).toHaveLength(1);
  });

  it('keeps pure Latin numbers, hyphens and clean Persian text silent', () => {
    expect(scriptTextIssues('قیمت 1,400 تومان - تست')).toEqual([]);
    expect(scriptTextIssues(`می${ZWNJ}خواهم سایت را بسازم.`)).toEqual([]);
    expect(scriptTextIssues('')).toEqual([]);
  });
});

describe('transcript word matching keys', () => {
  it('folds Arabic letters, digits, case and punctuation like take matching', () => {
    expect(matchKey('سلام،')).toBe('سلام');
    expect(matchKey('كيك')).toBe('کیک');
    expect(matchKey('۱۴۰۰')).toBe('1400');
    expect(matchKey('Hello,')).toBe('hello');
  });

  it('joins a ZWNJ word into the form the aligner writes', () => {
    expect(matchKey(`می${ZWNJ}خواهم`)).toBe('میخواهم');
  });
});

describe('transcript beside the script', () => {
  it('marks every word said when the transcript says the script', () => {
    const diffs = alignScriptTranscript(LINES, [
      { text: 'من', start: 0, end: 0.4 },
      { text: 'سایت', start: 0.4, end: 0.8 },
      { text: 'را', start: 0.8, end: 1.1 },
      { text: 'با', start: 1.1, end: 1.4 },
      { text: 'سرعت', start: 1.4, end: 1.9 },
      { text: 'ساختم', start: 1.9, end: 2.4 },
      { text: 'می', start: 2.6, end: 2.9 },
      { text: 'خواهم', start: 2.9, end: 3.3 },
      { text: 'دوباره', start: 3.3, end: 3.8 },
      { text: 'تست', start: 3.8, end: 4.1 },
      { text: 'کنم', start: 4.1, end: 4.5 },
    ]);
    expect(countMismatches(diffs)).toEqual({ missing: 0, extra: 0 });
    expect(diffs[1]?.scriptWords.map((word) => word.mark)).toEqual([
      'said',
      'said',
      'said',
      'said',
    ]);
    expect(diffs[0]?.transcriptWords.map((word) => word.text)).toContain('ساختم');
  });

  it('marks a substituted word missing in the script and extra in the transcript', () => {
    const diffs = alignScriptTranscript(
      [FIRST_LINE],
      [
        { text: 'من', start: 0, end: 0.4 },
        { text: 'وبسایت', start: 0.4, end: 0.9 },
        { text: 'را', start: 0.9, end: 1.2 },
        { text: 'با', start: 1.2, end: 1.5 },
        { text: 'سرعت', start: 1.5, end: 2.0 },
        { text: 'ساختم', start: 2.0, end: 2.5 },
      ],
    );
    expect(diffs[0]?.scriptWords).toContainEqual({ text: 'سایت', mark: 'missing' });
    expect(diffs[0]?.transcriptWords).toContainEqual({
      text: 'وبسایت',
      mark: 'extra',
      start: 0.4,
      end: 0.9,
    });
    expect(countMismatches(diffs)).toEqual({ missing: 1, extra: 1 });
  });

  it('assigns a boundary substitution extra to the line whose word it replaces', () => {
    const diffs = alignScriptTranscript(
      [
        { id: '1', text: 'الف ب' },
        { id: '2', text: 'ج د' },
      ],
      [
        { text: 'الف', start: 0, end: 0.4 },
        { text: 'ب', start: 0.4, end: 0.8 },
        { text: 'ه', start: 0.8, end: 1.1 },
        { text: 'د', start: 1.1, end: 1.5 },
      ],
    );
    expect(diffs[0]?.scriptWords).toEqual([
      { text: 'الف', mark: 'said' },
      { text: 'ب', mark: 'said' },
    ]);
    expect(diffs[1]?.scriptWords).toEqual([
      { text: 'ج', mark: 'missing' },
      { text: 'د', mark: 'said' },
    ]);
    // «ه» stands in for «ج», so it belongs to line 2, not to line 1.
    expect(diffs[0]?.transcriptWords.map((word) => word.text)).toEqual(['الف', 'ب']);
    expect(diffs[1]?.transcriptWords).toEqual([
      { text: 'ه', mark: 'extra', start: 0.8, end: 1.1 },
      { text: 'د', mark: 'said', start: 1.1, end: 1.5 },
    ]);
    expect(countMismatches(diffs)).toEqual({ missing: 1, extra: 1 });
  });

  it('marks an unshot line missing and keeps its optional flag out of the way', () => {
    const diffs = alignScriptTranscript(
      [FIRST_LINE, { id: '3', text: 'این خط گفته نشد', optional: true }],
      [{ text: 'من', start: 0, end: 0.4 }],
    );
    expect(diffs[1]?.scriptWords.every((word) => word.mark === 'missing')).toBe(true);
    expect(diffs[1]?.transcriptWords).toEqual([]);
    expect(countMismatches(diffs).missing).toBeGreaterThan(0);
  });

  it('assigns words said before the first line to the first line', () => {
    const diffs = alignScriptTranscript(
      [FIRST_LINE],
      [
        { text: 'خب', start: 0, end: 0.3 },
        { text: 'من', start: 0.3, end: 0.6 },
        { text: 'سایت', start: 0.6, end: 1.0 },
        { text: 'را', start: 1.0, end: 1.3 },
        { text: 'با', start: 1.3, end: 1.6 },
        { text: 'سرعت', start: 1.6, end: 2.1 },
        { text: 'ساختم', start: 2.1, end: 2.6 },
      ],
    );
    expect(diffs[0]?.transcriptWords[0]).toMatchObject({ text: 'خب', mark: 'extra' });
  });

  it('marks everything missing with no transcript, and nothing with no lines', () => {
    const diffs = alignScriptTranscript(LINES, []);
    expect(countMismatches(diffs)).toEqual({ missing: 10, extra: 0 });
    expect(alignScriptTranscript([], [{ text: 'من', start: 0, end: 1 }])).toEqual([]);
  });
});

describe('read sheet paging', () => {
  it('clamps at both ends instead of wrapping', () => {
    const first = createReadSheetState(3);
    expect(first).toEqual({ index: 0, total: 3 });
    expect(readSheetPrevious(first)).toEqual(first);
    expect(readSheetNext(readSheetNext(readSheetNext(first)))).toEqual({ index: 2, total: 3 });
    expect(readSheetGoTo(first, 99)).toEqual({ index: 2, total: 3 });
    expect(readSheetGoTo(first, -4)).toEqual({ index: 0, total: 3 });
    expect(createReadSheetState(0)).toEqual({ index: 0, total: 0 });
  });

  it('maps space always forward and arrows by direction', () => {
    expect(readSheetAdvanceForKey(' ', 'ltr')).toBe('next');
    expect(readSheetAdvanceForKey('ArrowRight', 'ltr')).toBe('next');
    expect(readSheetAdvanceForKey('ArrowLeft', 'ltr')).toBe('previous');
    expect(readSheetAdvanceForKey('ArrowRight', 'rtl')).toBe('previous');
    expect(readSheetAdvanceForKey('ArrowLeft', 'rtl')).toBe('next');
    expect(readSheetAdvanceForKey('a', 'ltr')).toBeUndefined();
  });

  it('reads swipes by direction past the threshold', () => {
    expect(readSheetAdvanceForSwipe(300, 100, 'ltr')).toBe('next');
    expect(readSheetAdvanceForSwipe(100, 300, 'ltr')).toBe('previous');
    expect(readSheetAdvanceForSwipe(300, 100, 'rtl')).toBe('previous');
    expect(readSheetAdvanceForSwipe(200, 210, 'ltr')).toBeUndefined();
  });
});

describe('read sheet offline cache', () => {
  it('round-trips the lines through storage under the edit key', () => {
    const { storage, entries } = fakeStorage();
    saveReadSheetLines(storage, 'edit-1', LINES);
    expect(entries.get(readSheetCacheKey('edit-1'))).toContain('ساختم');
    expect(loadReadSheetLines(storage, 'edit-1')).toEqual(LINES);
  });

  it('keeps each edit cache separate, so another edit never reads it', () => {
    const { storage } = fakeStorage();
    const otherLines: ScriptLine[] = [{ id: '1', text: 'متن ویرایش دوم' }];
    saveReadSheetLines(storage, 'edit-a', LINES);
    // Edit B has never loaded: it must not see edit A's cached lines.
    expect(loadReadSheetLines(storage, 'edit-b')).toBeUndefined();

    saveReadSheetLines(storage, 'edit-b', otherLines);
    expect(loadReadSheetLines(storage, 'edit-a')).toEqual(LINES);
    expect(loadReadSheetLines(storage, 'edit-b')).toEqual(otherLines);

    // Clearing one edit's empty script leaves the other edit's cache alone.
    saveReadSheetLines(storage, 'edit-b', []);
    expect(loadReadSheetLines(storage, 'edit-b')).toBeUndefined();
    expect(loadReadSheetLines(storage, 'edit-a')).toEqual(LINES);
  });

  it('reads nothing for empty, corrupt or wrong-shape cache entries', () => {
    const editKey = readSheetCacheKey('edit-1');
    expect(loadReadSheetLines(fakeStorage().storage, 'edit-1')).toBeUndefined();
    expect(
      loadReadSheetLines(fakeStorage({ [editKey]: '{not json' }).storage, 'edit-1'),
    ).toBeUndefined();
    expect(
      loadReadSheetLines(fakeStorage({ [editKey]: '{"lines":42}' }).storage, 'edit-1'),
    ).toBeUndefined();
    // A value stored only under the old global key is never read per edit.
    expect(
      loadReadSheetLines(
        fakeStorage({ [READ_SHEET_CACHE_KEY]: JSON.stringify(LINES) }).storage,
        'edit-1',
      ),
    ).toBeUndefined();
  });
});

describe('script editor line helpers', () => {
  it('mints the smallest unused positive integer id, parts included', () => {
    expect(nextScriptLineId([])).toBe('1');
    expect(nextScriptLineId(LINES)).toBe('3');
    expect(
      nextScriptLineId([
        { id: '1', text: 'یک' },
        { id: '3', text: 'سه' },
      ]),
    ).toBe('2');
    expect(
      nextScriptLineId([
        {
          id: '2',
          text: 'دو',
          parts: [
            { id: '2a', text: 'دو الف' },
            { id: '2b', text: 'دو ب' },
          ],
        },
      ]),
    ).toBe('1');
  });

  it('edits, toggles, adds and removes lines without mutating the input', () => {
    const edited = updateScriptLineText(LINES, 0, 'متن تازه');
    expect(edited[0]?.text).toBe('متن تازه');
    expect(LINES[0]?.text).not.toBe('متن تازه');
    expect(updateScriptLineText(LINES, 9, 'بیرون')).toBe(LINES);

    const toggled = withScriptLineOptional(LINES, 1, true);
    expect(toggled[1]?.optional).toBe(true);
    expect(withScriptLineOptional(toggled, 1, false)[1]?.optional).toBeUndefined();

    const added = withAddedScriptLine(LINES);
    expect(added).toHaveLength(3);
    expect(added[2]).toEqual({ id: '3', text: '' });

    const removed = withoutScriptLine(added, 1);
    expect(removed.map((line) => line.id)).toEqual(['1', '3']);
    expect(withoutScriptLine(LINES, 9)).toBe(LINES);
  });

  it('validates through the script schema: text, unique ids, non-empty', () => {
    expect(scriptLinesAreValid(LINES)).toBe(true);
    expect(scriptLinesAreValid([{ id: '1', text: '  ' }])).toBe(false);
    expect(
      scriptLinesAreValid([
        { id: '1', text: 'یک' },
        { id: '1', text: 'دوباره' },
      ]),
    ).toBe(false);
    expect(scriptLinesAreValid([])).toBe(false);
  });
});

describe('script API client', () => {
  it('loads bare string entries with positional ids and wrapped object lines', async () => {
    const bare = fakeFetch(() => ['سلام دنیا', 'خط دوم']);
    const bareClient = createScriptApiClient({ baseUrl: '', fetchFn: bare.fetchFn });
    await expect(bareClient.loadScript('edit-1')).resolves.toEqual([
      { id: '1', text: 'سلام دنیا' },
      { id: '2', text: 'خط دوم' },
    ]);
    expect(bare.calls[0]).toMatchObject({ url: '/api/edits/edit-1/script', method: 'GET' });

    const wrapped = fakeFetch(() => ({ script: [{ id: '17a', text: 'خط الف', optional: true }] }));
    const wrappedClient = createScriptApiClient({ baseUrl: '', fetchFn: wrapped.fetchFn });
    await expect(wrappedClient.loadScript('edit-1')).resolves.toEqual([
      { id: '17a', text: 'خط الف', optional: true },
    ]);
  });

  it('reads an empty script result as no lines', async () => {
    const { fetchFn } = fakeFetch(() => ({ script: [] }));
    const client = createScriptApiClient({ baseUrl: '', fetchFn });
    await expect(client.loadScript('edit-1')).resolves.toEqual([]);
  });

  it('saves the lines as one POST and returns the stored lines', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ script: LINES }));
    const client = createScriptApiClient({ baseUrl: '', fetchFn });
    await expect(client.saveScript('edit-1', LINES)).resolves.toEqual(LINES);
    expect(calls[0]).toMatchObject({ url: '/api/edits/edit-1/script', method: 'POST' });
    expect(JSON.parse(calls[0]?.body ?? '{}') as unknown).toEqual({ lines: LINES });
  });

  it('loads transcript words sorted, dropping blanks and unplaced words', async () => {
    const { fetchFn } = fakeFetch(() => ({
      words: [
        { text: 'دوم', start: 1.0, end: 1.5 },
        { text: '  ', start: 0.2, end: 0.4 },
        { text: 'اول', start: 0.0, end: 0.5 },
        { text: 'بی‌جا', start: 2.0, end: 2.0, zero_length: true },
      ],
    }));
    const client = createScriptApiClient({ baseUrl: '', fetchFn });
    await expect(client.loadTranscript('edit-1')).resolves.toEqual([
      { text: 'اول', start: 0, end: 0.5 },
      { text: 'دوم', start: 1, end: 1.5 },
    ]);
  });

  it('prefers segment words over the flat list, like the takes reader', async () => {
    const { fetchFn } = fakeFetch(() => ({
      words: [{ text: 'فهرست تخت', start: 9, end: 10 }],
      segments: [{ words: [{ text: 'بخش', start: 0, end: 1 }] }],
    }));
    const client = createScriptApiClient({ baseUrl: '', fetchFn });
    await expect(client.loadTranscript('edit-1')).resolves.toEqual([
      { text: 'بخش', start: 0, end: 1 },
    ]);
  });

  it('turns a network failure into an ApiError with findings, never a stack', async () => {
    const fetchFn: FetchLike = () => Promise.reject(new Error('socket gone'));
    const client = createScriptApiClient({ baseUrl: '', fetchFn });
    await expect(client.loadScript('edit-1')).rejects.toBeInstanceOf(ApiError);
  });
});
