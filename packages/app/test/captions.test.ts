import { describe, expect, it } from 'vitest';

import { ApiError } from '../src/api/client.js';
import type { FetchLike } from '../src/api/client.js';
import {
  captionAtFrame,
  captionBidiRuns,
  captionHighlightSpans,
  editCaptionText,
  lintCaptionText,
  mergeCaptionChunks,
  normalizeCaptionChunks,
  normalizeCaptionText,
  setCaptionHighlights,
  setCaptionStyle,
  splitCaptionChunk,
} from '../src/stations/captions/captions.js';
import {
  captionsEnglishMessages,
  captionsPersianMessages,
  findMissingCaptionsKeys,
} from '../src/stations/captions/messages.js';
import { createCaptionsApiClient, toWireCaptionChange } from '../src/stations/captions/api.js';
import type { CaptionChunkView } from '../src/stations/captions/types.js';

/**
 * Captions station pure rules (task P10.07, F-114): the editable
 * caption list beside the player, inline text and highlight fixes as
 * direct changes, chunk split and merge, a style picker limited to
 * the preset styles, Persian text checked as you type, and a fix
 * that re-renders only the changed caption range. Persian corpus
 * lines (tests/fixtures/persian/corpus.yaml) must keep their ZWNJ
 * words, isolated Latin runs and highlights in display order.
 */

const CHUNKS: CaptionChunkView[] = [
  {
    id: 'cap-1',
    segmentId: 'L01',
    startFrame: 120,
    endFrame: 180,
    text: 'سلام دنیا hard code',
    highlights: [{ text: 'hard code', tone: 'blue' }],
    style: 'band',
  },
  {
    id: 'cap-2',
    segmentId: 'L01',
    startFrame: 180,
    endFrame: 240,
    text: 'من skill Superpowers را دوست دارم',
    highlights: [{ text: 'Superpowers', tone: 'blue' }],
    style: 'band',
  },
  {
    id: 'cap-3',
    segmentId: 'L02',
    startFrame: 240,
    endFrame: 300,
    text: 'می\u200Cخواهم نسخه\u200Cی جدید را ببینم',
    highlights: [],
    style: 'band',
  },
];

const STYLES = ['band', 'lower-third'] as const;

describe('normalizeCaptionChunks', () => {
  it('sorts by start frame, clamps to the timeline, drops empty spans and folds Arabic letters', () => {
    const chunks: CaptionChunkView[] = [
      { id: 'late', startFrame: 400, endFrame: 480, text: 'بعدی', highlights: [] },
      { id: 'early', startFrame: 0, endFrame: 120, text: 'اين يك كتاب است', highlights: [] },
      { id: 'empty', startFrame: 200, endFrame: 200, text: 'خالی', highlights: [] },
      { id: 'overrun', startFrame: 460, endFrame: 9999, text: 'زیاد', highlights: [] },
      { id: 'fraction', startFrame: 120.9, endFrame: 240.9, text: 'کسری', highlights: [] },
    ];
    const normalized = normalizeCaptionChunks(chunks, 480);
    expect(normalized.map((chunk) => chunk.id)).toEqual(['early', 'fraction', 'late', 'overrun']);
    expect(normalized[0]?.text).toBe('این یک کتاب است');
    expect(normalized.at(-1)).toMatchObject({ id: 'overrun', startFrame: 460, endFrame: 480 });
    expect(normalizeCaptionChunks([], 480)).toEqual([]);
    expect(normalizeCaptionChunks(CHUNKS, 0)).toEqual([]);
  });

  it('keeps ZWNJ spelling and tatweel exactly', () => {
    expect(normalizeCaptionText('می\u200Cخواهم Docker\u0640ه')).toBe('می\u200Cخواهم Docker\u0640ه');
  });
});

describe('lintCaptionText', () => {
  it('flags a thousands separator in a Persian number and em/en dashes with the registered codes', () => {
    const thousands = lintCaptionText('قیمت ۱\u066C۴۰۰ تومان است', [], 'en');
    expect(thousands.map((finding) => finding.code)).toEqual(['CR-E5201']);
    expect(thousands[0]?.severity).toBe('error');

    const emDash = lintCaptionText('این یک خط است \u2014 ادامه دارد', [], 'en');
    expect(emDash.map((finding) => finding.code)).toEqual(['CR-E5202']);

    const enDash = lintCaptionText('بازه ۱۴۰۰\u2013۱۴۰۱ است', [], 'en');
    expect(enDash.map((finding) => finding.code)).toEqual(['CR-E5202']);
  });

  it('flags a highlight phrase that is not in the text and warns when a highlight splits a Latin run', () => {
    const missing = lintCaptionText('سلام دنیا', [{ text: 'hard code' }], 'en');
    expect(missing.map((finding) => finding.code)).toEqual(['CR-E5301']);

    const split = lintCaptionText(
      'من skill Superpowers را دوست دارم',
      [{ text: 'Superpowers', tone: 'blue' }],
      'en',
    );
    expect(split.map((finding) => finding.code)).toEqual(['CR-W5203']);
    expect(split[0]?.severity).toBe('warning');

    const wholeRun = lintCaptionText(
      'من skill Superpowers را دوست دارم',
      [{ text: 'skill Superpowers', tone: 'blue' }],
      'en',
    );
    expect(wholeRun).toEqual([]);
  });

  it('keeps dashes when the preset sets text.ban_dashes false (task P14.08)', () => {
    const dashText = 'این یک خط است \u2014 ادامه دارد';
    expect(
      lintCaptionText(dashText, [], 'en', { banDashes: false }).map((finding) => finding.code),
    ).toEqual([]);
    // Thousands separators stay banned even when dashes are allowed.
    expect(
      lintCaptionText('قیمت ۱\u066C۴۰۰ تومان \u2014 است', [], 'en', { banDashes: false }).map(
        (finding) => finding.code,
      ),
    ).toEqual(['CR-E5201']);
    // Default keeps the strict constitution C8 ban.
    expect(lintCaptionText(dashText, [], 'en').map((finding) => finding.code)).toEqual([
      'CR-E5202',
    ]);
  });

  it('passes clean Persian corpus lines and localises its messages', () => {
    expect(lintCaptionText('می\u200Cخواهم نسخه\u200Cی جدید را ببینم', [], 'en')).toEqual([]);
    expect(lintCaptionText('سال ۱۴۰۰ بود', [], 'fa')[0]).toBeUndefined();
    const finding = lintCaptionText('خط \u2014 ادامه', [], 'fa')[0];
    expect(finding?.message).not.toBe('');
    expect(finding?.hint).not.toBe('');
    expect(finding?.message).not.toBe(lintCaptionText('خط \u2014 ادامه', [], 'en')[0]?.message);
  });
});

describe('captionHighlightSpans', () => {
  it('resolves successive occurrences of an identical phrase and refuses missing or empty phrases', () => {
    expect(captionHighlightSpans('go go go', [{ text: 'go' }, { text: 'go' }])).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
    ]);
    expect(captionHighlightSpans('go', [{ text: 'go' }, { text: 'go' }])).toBeUndefined();
    expect(captionHighlightSpans('go', [{ text: '' }])).toBeUndefined();
    expect(captionHighlightSpans('go', [{ text: 'stay' }])).toBeUndefined();
  });
});

describe('editCaptionText', () => {
  it('fixing one word changes only that chunk and names only its frame range for re-render', () => {
    const outcome = editCaptionText(CHUNKS, 'cap-2', 'من skill Superpowers را خیلی دوست دارم');
    expect(outcome).toBeDefined();
    expect(outcome?.changedRanges).toEqual([{ start: 180, end: 240 }]);
    expect(outcome?.change).toMatchObject({
      kind: 'caption-text',
      captionId: 'cap-2',
      text: 'من skill Superpowers را خیلی دوست دارم',
    });
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-1')).toEqual(CHUNKS[0]);
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-3')).toEqual(CHUNKS[2]);
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-2')?.text).toBe(
      'من skill Superpowers را خیلی دوست دارم',
    );
  });

  it('drops a highlight whose phrase no longer appears after the fix', () => {
    const outcome = editCaptionText(CHUNKS, 'cap-2', 'من این را دوست دارم');
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-2')?.highlights).toEqual([]);
    expect(outcome?.change.kind === 'caption-text' ? outcome.change.highlights : undefined).toEqual(
      [],
    );
  });

  it('refuses an unknown caption and blank text', () => {
    expect(editCaptionText(CHUNKS, 'cap-9', 'متن')).toBeUndefined();
    expect(editCaptionText(CHUNKS, 'cap-1', '   ')).toBeUndefined();
  });

  it('keeps highlights listed out of text order when saving', () => {
    const highlights = [
      { text: 'Superpowers', tone: 'blue' },
      { text: 'skill', tone: 'safe' },
    ];
    const outcome = editCaptionText(
      CHUNKS,
      'cap-2',
      'من skill Superpowers را دوست دارم',
      highlights,
    );
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-2')?.highlights).toEqual(highlights);
    expect(outcome?.change.kind === 'caption-text' ? outcome.change.highlights : undefined).toEqual(
      highlights,
    );
  });

  it('keeps a highlight nested inside a wider highlighted phrase when saving', () => {
    const highlights = [
      { text: 'skill Superpowers', tone: 'blue' },
      { text: 'Superpowers', tone: 'safe' },
    ];
    const outcome = editCaptionText(
      CHUNKS,
      'cap-2',
      'من skill Superpowers را دوست دارم',
      highlights,
    );
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-2')?.highlights).toEqual(highlights);
    expect(outcome?.change.kind === 'caption-text' ? outcome.change.highlights : undefined).toEqual(
      highlights,
    );
  });

  it('keeps duplicate highlights only as long as successive occurrences remain', () => {
    const outcome = editCaptionText(CHUNKS, 'cap-2', 'go go', [
      { text: 'go' },
      { text: 'go' },
      { text: 'go' },
    ]);
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-2')?.highlights).toEqual([
      { text: 'go' },
      { text: 'go' },
    ]);
  });
});

describe('setCaptionHighlights', () => {
  it('sets highlights on one chunk only and validates every phrase inside its text', () => {
    const outcome = setCaptionHighlights(CHUNKS, 'cap-1', [{ text: 'hard', tone: 'safe' }]);
    expect(outcome?.changedRanges).toEqual([{ start: 120, end: 180 }]);
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-1')?.highlights).toEqual([
      { text: 'hard', tone: 'safe' },
    ]);
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-2')).toEqual(CHUNKS[1]);
    expect(setCaptionHighlights(CHUNKS, 'cap-1', [{ text: 'absent' }])).toBeUndefined();
    expect(setCaptionHighlights(CHUNKS, 'cap-9', [])).toBeUndefined();
  });
});

describe('splitCaptionChunk', () => {
  it('splits words, frames and highlights at the chosen word', () => {
    const outcome = splitCaptionChunk(CHUNKS, 'cap-2', 2);
    expect(outcome).toBeDefined();
    const left = outcome?.chunks.find((chunk) => chunk.id === 'cap-2');
    const rightId = outcome?.chunks.at(2)?.id ?? '';
    const right = outcome?.chunks.find((chunk) => chunk.id === rightId && chunk.id !== 'cap-2');
    expect(left?.text).toBe('من skill');
    expect(right?.text).toBe('Superpowers را دوست دارم');
    expect(right?.highlights).toEqual([{ text: 'Superpowers', tone: 'blue' }]);
    expect(left?.endFrame).toBe(right?.startFrame);
    expect(left?.startFrame).toBe(180);
    expect(right?.endFrame).toBe(240);
    expect(outcome?.changedRanges).toEqual([{ start: 180, end: 240 }]);
    expect(outcome?.change).toMatchObject({
      kind: 'caption-split',
      captionId: 'cap-2',
      atWordIndex: 2,
    });

    // The last allowed split leaves the final word on the right.
    const lastWordSplit = splitCaptionChunk(CHUNKS, 'cap-2', 5);
    expect(lastWordSplit?.chunks.find((chunk) => chunk.id === 'cap-2')?.text).toBe(
      'من skill Superpowers را دوست',
    );
  });

  it('keeps out-of-order highlights wholly inside the left half of a split', () => {
    const splitChunks: CaptionChunkView[] = [
      {
        id: 'cap-split',
        segmentId: 'L01',
        startFrame: 180,
        endFrame: 240,
        text: 'من skill Superpowers را دوست دارم',
        highlights: [
          { text: 'Superpowers', tone: 'blue' },
          { text: 'skill', tone: 'safe' },
        ],
        style: 'band',
      },
    ];
    const outcome = splitCaptionChunk(splitChunks, 'cap-split', 3);
    const left = outcome?.chunks.find((chunk) => chunk.id === 'cap-split');
    const right = outcome?.chunks.find((chunk) => chunk.id !== 'cap-split');
    expect(left?.text).toBe('من skill Superpowers');
    expect(left?.highlights).toEqual([
      { text: 'Superpowers', tone: 'blue' },
      { text: 'skill', tone: 'safe' },
    ]);
    expect(right?.text).toBe('را دوست دارم');
    expect(right?.highlights).toEqual([]);
  });

  it('keeps a nested highlight wholly inside the left half of a split', () => {
    const splitChunks: CaptionChunkView[] = [
      {
        id: 'cap-split',
        segmentId: 'L01',
        startFrame: 180,
        endFrame: 240,
        text: 'من skill Superpowers را دوست دارم',
        highlights: [
          { text: 'skill Superpowers', tone: 'blue' },
          { text: 'Superpowers', tone: 'safe' },
        ],
        style: 'band',
      },
    ];
    const outcome = splitCaptionChunk(splitChunks, 'cap-split', 3);
    const left = outcome?.chunks.find((chunk) => chunk.id === 'cap-split');
    const right = outcome?.chunks.find((chunk) => chunk.id !== 'cap-split');
    expect(left?.text).toBe('من skill Superpowers');
    expect(left?.highlights).toEqual([
      { text: 'skill Superpowers', tone: 'blue' },
      { text: 'Superpowers', tone: 'safe' },
    ]);
    expect(right?.text).toBe('را دوست دارم');
    expect(right?.highlights).toEqual([]);
  });

  it('refuses a split outside the words, on one word, or without a second frame', () => {
    expect(splitCaptionChunk(CHUNKS, 'cap-2', 0)).toBeUndefined();
    expect(splitCaptionChunk(CHUNKS, 'cap-2', 6)).toBeUndefined();
    expect(splitCaptionChunk(CHUNKS, 'cap-9', 1)).toBeUndefined();
    const oneWord: CaptionChunkView[] = [
      { id: 'cap-x', startFrame: 10, endFrame: 11, text: 'تنها', highlights: [] },
    ];
    expect(splitCaptionChunk(oneWord, 'cap-x', 1)).toBeUndefined();
  });
});

describe('mergeCaptionChunks', () => {
  it('merges adjacent chunks of one segment into their union range', () => {
    const outcome = mergeCaptionChunks(CHUNKS, 'cap-1', 'cap-2');
    expect(outcome?.chunks).toHaveLength(2);
    const merged = outcome?.chunks[0];
    expect(merged?.startFrame).toBe(120);
    expect(merged?.endFrame).toBe(240);
    expect(merged?.text).toBe('سلام دنیا hard code من skill Superpowers را دوست دارم');
    expect(merged?.highlights).toEqual(CHUNKS[0]?.highlights.concat(CHUNKS[1]?.highlights ?? []));
    expect(outcome?.changedRanges).toEqual([{ start: 120, end: 240 }]);
    expect(outcome?.change).toMatchObject({
      kind: 'caption-merge',
      captionIds: ['cap-1', 'cap-2'],
    });
  });

  it('refuses a merge across segments, non-adjacent chunks and reversed order', () => {
    expect(mergeCaptionChunks(CHUNKS, 'cap-2', 'cap-3')).toBeUndefined();
    expect(mergeCaptionChunks(CHUNKS, 'cap-1', 'cap-3')).toBeUndefined();
    expect(mergeCaptionChunks(CHUNKS, 'cap-2', 'cap-1')).toBeUndefined();
  });
});

describe('setCaptionStyle', () => {
  it('allows only the preset styles', () => {
    const outcome = setCaptionStyle(CHUNKS, 'cap-1', 'lower-third', STYLES);
    expect(outcome?.chunks.find((chunk) => chunk.id === 'cap-1')?.style).toBe('lower-third');
    expect(outcome?.changedRanges).toEqual([{ start: 120, end: 180 }]);
    expect(outcome?.change).toMatchObject({
      kind: 'caption-style',
      captionId: 'cap-1',
      style: 'lower-third',
    });
    expect(setCaptionStyle(CHUNKS, 'cap-1', 'fancy', STYLES)).toBeUndefined();
    expect(setCaptionStyle(CHUNKS, 'cap-9', 'band', STYLES)).toBeUndefined();
  });
});

describe('captionAtFrame', () => {
  it('finds the chunk holding a frame, end exclusive', () => {
    expect(captionAtFrame(CHUNKS, 119)?.id).toBeUndefined();
    expect(captionAtFrame(CHUNKS, 120)?.id).toBe('cap-1');
    expect(captionAtFrame(CHUNKS, 179)?.id).toBe('cap-1');
    expect(captionAtFrame(CHUNKS, 180)?.id).toBe('cap-2');
    expect(captionAtFrame(CHUNKS, 300)?.id).toBeUndefined();
  });
});

describe('captionBidiRuns', () => {
  it('keeps plain Persian and ZWNJ words in one RTL run', () => {
    expect(captionBidiRuns('سلام دنیا').map((run) => [run.dir, run.text])).toEqual([
      ['rtl', 'سلام دنیا'],
    ]);
    expect(captionBidiRuns('می\u200Cخواهم نسخه\u200Cی جدید را ببینم')[0]?.text).toBe(
      'می\u200Cخواهم نسخه\u200Cی جدید را ببینم',
    );
  });

  it('isolates each maximal Latin sequence as one LTR run', () => {
    expect(captionBidiRuns('من hard code را دوست دارم').map((run) => [run.dir, run.text])).toEqual([
      ['rtl', 'من '],
      ['ltr', 'hard code'],
      ['rtl', ' را دوست دارم'],
    ]);
    expect(captionBidiRuns('سال 1400 بود').map((run) => [run.dir, run.text])).toEqual([
      ['rtl', 'سال '],
      ['ltr', '1400'],
      ['rtl', ' بود'],
    ]);
    expect(
      captionBidiRuns('من Docker, Kubernetes و SQLite را دارم').map((run) => [run.dir, run.text]),
    ).toEqual([
      ['rtl', 'من '],
      ['ltr', 'Docker, Kubernetes'],
      ['rtl', ' و '],
      ['ltr', 'SQLite'],
      ['rtl', ' را دارم'],
    ]);
  });

  it('keeps a highlight inside its Latin run without splitting the run', () => {
    const runs = captionBidiRuns('من skill Superpowers را دوست دارم', [
      { text: 'Superpowers', tone: 'blue' },
    ]);
    const ltrRun = runs.find((run) => run.dir === 'ltr');
    expect(ltrRun?.text).toBe('skill Superpowers');
    expect(ltrRun?.highlights).toEqual([{ start: 9, end: 20, text: 'Superpowers', tone: 'blue' }]);
  });

  it('keeps resolvable highlights when one phrase is missing (audit #5b m4)', () => {
    const runs = captionBidiRuns('من skill Superpowers را دوست دارم', [
      { text: 'absent', tone: 'red' },
      { text: 'Superpowers', tone: 'blue' },
      { text: '' },
    ]);
    const ltrRun = runs.find((run) => run.dir === 'ltr');
    expect(ltrRun?.highlights).toEqual([{ start: 9, end: 20, text: 'Superpowers', tone: 'blue' }]);
  });

  it('starts a new run before a Latin word carrying a Persian suffix', () => {
    expect(captionBidiRuns('من Docker\u0640ه را دارم').map((run) => [run.dir, run.text])).toEqual([
      ['rtl', 'من '],
      ['ltr', 'Docker'],
      ['rtl', '\u0640ه را دارم'],
    ]);
    expect(captionBidiRuns('یه agent plan\u200Cت رو').map((run) => [run.dir, run.text])).toEqual([
      ['rtl', 'یه '],
      ['ltr', 'agent'],
      ['rtl', ' '],
      ['ltr', 'plan'],
      ['rtl', '\u200Cت رو'],
    ]);
  });

  it('tiles the input exactly for every corpus shape', () => {
    for (const text of [
      'من خوشحالم 😀',
      'نسخه Windows 11 آماده است',
      'از SQLite3 استفاده می\u200Cکنم',
      'من گفتم hello.',
      'این جمله است.',
    ]) {
      expect(
        captionBidiRuns(text)
          .map((run) => run.text)
          .join(''),
      ).toBe(text);
    }
  });
});

describe('captions messages', () => {
  it('carry the same keys in English and Persian, with no em or en dash in Persian copy', () => {
    expect(findMissingCaptionsKeys(captionsEnglishMessages, captionsPersianMessages)).toEqual([]);
    expect(findMissingCaptionsKeys(captionsPersianMessages, captionsEnglishMessages)).toEqual([]);
    for (const value of Object.values(captionsPersianMessages)) {
      expect(value.includes('\u2014') || value.includes('\u2013')).toBe(false);
    }
  });
});

describe('captions direct-change API', () => {
  it('maps a text fix to the frozen caption-text wire shape', () => {
    expect(
      toWireCaptionChange({
        kind: 'caption-text',
        captionId: 'cap-2',
        text: 'متن تازه',
        highlights: [{ text: 'تازه' }],
      }),
    ).toEqual({
      kind: 'caption-text',
      caption: 'cap-2',
      text: 'متن تازه',
      highlights: [{ text: 'تازه' }],
    });
    expect(
      toWireCaptionChange({ kind: 'caption-split', captionId: 'cap-2', atWordIndex: 2 }),
    ).toEqual({
      kind: 'caption-split',
      captionId: 'cap-2',
      atWordIndex: 2,
    });
  });

  it('posts to the station direct-change route and parses ranges, chunks and the job id', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchFn: FetchLike = (url, init) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) as unknown });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: true,
            command: 'direct-change',
            version: '0.1.0',
            durationMs: 3,
            result: {
              changedRanges: [{ start: 180, end: 240 }],
              chunks: [
                {
                  id: 'cap-2',
                  segmentId: 'L01',
                  startFrame: 180,
                  endFrame: 240,
                  text: 'متن تازه',
                  highlights: [],
                },
              ],
              jobId: 'job-7',
            },
            findings: [],
          }),
      });
    };
    const api = createCaptionsApiClient({ baseUrl: 'http://server.test', fetchFn });
    const result = await api.applyDirectChange('station-captions', {
      kind: 'caption-text',
      captionId: 'cap-2',
      text: 'متن تازه',
      highlights: [],
    });
    expect(calls).toEqual([
      {
        url: 'http://server.test/api/stations/station-captions/direct-change',
        body: { kind: 'caption-text', caption: 'cap-2', text: 'متن تازه', highlights: [] },
      },
    ]);
    expect(result.changedRanges).toEqual([{ start: 180, end: 240 }]);
    expect(result.chunks?.[0]?.text).toBe('متن تازه');
    expect(result.jobId).toBe('job-7');
  });

  it('turns a refused direct change into an ApiError carrying its findings', async () => {
    const fetchFn: FetchLike = () =>
      Promise.resolve({
        ok: false,
        status: 409,
        json: () =>
          Promise.resolve({
            ok: false,
            command: 'direct-change',
            version: '0.1.0',
            durationMs: 1,
            findings: [
              {
                code: 'CR-E9501',
                severity: 'error',
                message: 'Stale caption.',
                hint: 'Reload, then save again.',
              },
            ],
          }),
      });
    const api = createCaptionsApiClient({ baseUrl: '', fetchFn });
    await expect(
      api.applyDirectChange('station-captions', {
        kind: 'caption-style',
        captionId: 'cap-1',
        style: 'band',
      }),
    ).rejects.toMatchObject({ findings: [{ code: 'CR-E9501' }] });
    await expect(
      createCaptionsApiClient({
        baseUrl: '',
        fetchFn: () => Promise.reject(new Error('down')),
      }).applyDirectChange('station-captions', {
        kind: 'caption-style',
        captionId: 'cap-1',
        style: 'band',
      }),
    ).rejects.toBeInstanceOf(ApiError);
  });
});
