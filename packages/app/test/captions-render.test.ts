import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CaptionsStation } from '../src/stations/captions/CaptionsStation.js';
import * as captionsModule from '../src/stations/captions/index.js';
import type { CaptionsApi } from '../src/stations/captions/api.js';
import type { CaptionChunkView } from '../src/stations/captions/types.js';

/**
 * Server-rendered captions station (task P10.07): the player beside
 * the caption list, Persian corpus lines in display order with
 * isolated Latin runs and highlight spans, the style picker limited
 * to the preset styles, and the split, merge and edit controls are
 * in the first paint. Interactive direct changes are pinned in
 * `captions.test.ts` (pure ranges) and `e2e/captions.spec.ts`.
 */

const RATE_30 = { num: 30, den: 1 } as const;

/**
 * An API the station never calls during a static render.
 */
const UNUSED_API: CaptionsApi = {
  applyDirectChange: () => Promise.reject(new Error('A static render must not send a change.')),
};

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
  {
    id: 'cap-4',
    segmentId: 'L02',
    startFrame: 300,
    endFrame: 330,
    text: 'من خوشحالم 😀',
    highlights: [],
    style: 'band',
  },
];

const STYLES = ['band', 'lower-third'] as const;

describe('captions module barrel', () => {
  it('exports the component, API factory, pure helpers and catalogues', () => {
    expect(captionsModule.CaptionsStation).toBe(CaptionsStation);
    expect(typeof captionsModule.createCaptionsApiClient).toBe('function');
    expect(typeof captionsModule.editCaptionText).toBe('function');
    expect(typeof captionsModule.captionBidiRuns).toBe('function');
  });
});

describe('CaptionsStation render', () => {
  it('shows the player beside the list, frame ranges, controls and no job log yet', () => {
    const html = renderToStaticMarkup(
      createElement(CaptionsStation, {
        stationId: 'station-captions',
        language: 'en',
        chunks: CHUNKS,
        styles: STYLES,
        api: UNUSED_API,
        rate: RATE_30,
        totalFrames: 480,
        currentFrame: 150,
      }),
    );
    expect(html).toContain('data-testid="captions-station"');
    expect(html).toContain('data-testid="player"');
    expect(html).toContain('data-testid="caption-list"');
    expect(html.match(/data-testid="caption-row"/gu)).toHaveLength(4);
    expect(html).toContain('Frames 120 to 180');
    expect(html).toContain('Frames 180 to 240');
    expect(html).toContain('data-testid="caption-edit"');
    expect(html).toContain('data-testid="caption-split"');
    expect(html).toContain('data-testid="caption-merge"');
    expect(html).not.toContain('caption-job-log');
    expect(html).not.toContain('editable text must not leak');
  });

  it('displays Persian corpus lines in logical order with isolated Latin runs and highlights', () => {
    const html = renderToStaticMarkup(
      createElement(CaptionsStation, {
        stationId: 'station-captions',
        language: 'en',
        chunks: CHUNKS,
        styles: STYLES,
        api: UNUSED_API,
        rate: RATE_30,
        totalFrames: 480,
      }),
    );
    // ZWNJ words and emoji survive exactly, in their RTL spans.
    expect(html).toContain('می\u200Cخواهم نسخه\u200Cی جدید را ببینم');
    expect(html).toContain('من خوشحالم 😀');
    expect(html).toContain('dir="rtl"');
    // One isolated LTR element per maximal Latin sequence.
    expect(html).toContain('<bdi dir="ltr">');
    expect(html).toContain('>hard code<');
    expect(html).toContain('skill ');
    expect(html).toContain('Superpowers');
    // The highlight is a toned span inside its run, not a split run.
    expect(html).toContain('data-testid="caption-highlight"');
    expect(html).toContain('data-tone="blue"');
    expect(html).toContain('>Superpowers<');
  });

  it('limits the style picker to exactly the preset styles', () => {
    const html = renderToStaticMarkup(
      createElement(CaptionsStation, {
        stationId: 'station-captions',
        language: 'en',
        chunks: CHUNKS.slice(0, 1),
        styles: STYLES,
        api: UNUSED_API,
        rate: RATE_30,
        totalFrames: 480,
      }),
    );
    expect(html).toContain('data-testid="caption-style"');
    expect(html).toContain('<option value="band" selected="">band</option>');
    expect(html).toContain('<option value="lower-third">lower-third</option>');
    expect(html).not.toContain('fancy');
  });

  it('offers merge only toward the next chunk of the same segment', () => {
    const html = renderToStaticMarkup(
      createElement(CaptionsStation, {
        stationId: 'station-captions',
        language: 'en',
        chunks: CHUNKS,
        styles: STYLES,
        api: UNUSED_API,
        rate: RATE_30,
        totalFrames: 480,
      }),
    );
    // cap-1 and cap-3 have a same-segment next chunk; cap-2 crosses
    // to L02 and cap-4 is last, so exactly two merge buttons render.
    expect(html.match(/data-testid="caption-merge"/gu)).toHaveLength(2);
  });

  it('renders station labels in Persian with Persian digits', () => {
    const html = renderToStaticMarkup(
      createElement(CaptionsStation, {
        stationId: 'station-captions',
        language: 'fa',
        chunks: CHUNKS.slice(0, 1),
        styles: STYLES,
        api: UNUSED_API,
        rate: RATE_30,
        totalFrames: 480,
      }),
    );
    expect(html).toContain('زیرنویس‌ها');
    expect(html).toContain('فریم ۱۲۰ تا ۱۸۰');
    expect(html).toContain('ویرایش');
    expect(html).toContain('سبک زیرنویس');
  });

  it('renders a word highlighted inside a wider phrase exactly once', () => {
    const chunkText = 'من skill Superpowers را دوست دارم';
    const nestedChunks: CaptionChunkView[] = [
      {
        id: 'cap-nested',
        segmentId: 'L01',
        startFrame: 180,
        endFrame: 240,
        text: chunkText,
        highlights: [
          { text: 'skill Superpowers', tone: 'blue' },
          { text: 'Superpowers', tone: 'safe' },
        ],
        style: 'band',
      },
    ];
    const html = renderToStaticMarkup(
      createElement(CaptionsStation, {
        stationId: 'station-captions',
        language: 'en',
        chunks: nestedChunks,
        styles: [],
        api: UNUSED_API,
        rate: RATE_30,
        totalFrames: 480,
      }),
    );
    const captionTextMarker = html.indexOf('data-testid="caption-text"');
    expect(captionTextMarker).toBeGreaterThan(-1);
    const captionTextContentStart = html.indexOf('>', captionTextMarker) + 1;
    const editControlMarker = html.indexOf('data-testid="caption-edit"', captionTextContentStart);
    const editControlStart = html.lastIndexOf('<', editControlMarker);
    expect(editControlStart).toBeGreaterThan(captionTextContentStart);
    const rowText = html.slice(captionTextContentStart, editControlStart).replace(/<[^>]*>/gu, '');
    expect(rowText).toBe(chunkText);
    expect(rowText.match(/Superpowers/gu)).toHaveLength(1);
    // The fully nested piece is clipped away; only the wider phrase span remains.
    expect(html.match(/data-testid="caption-highlight"/gu)).toHaveLength(1);
    expect(html).toContain('>skill Superpowers<');
  });

  it('shows the empty state and no style picker without preset styles', () => {
    const html = renderToStaticMarkup(
      createElement(CaptionsStation, {
        stationId: 'station-captions',
        language: 'en',
        chunks: [],
        styles: [],
        api: UNUSED_API,
        rate: RATE_30,
        totalFrames: 480,
      }),
    );
    expect(html).toContain('No captions yet.');
    expect(html).not.toContain('data-testid="caption-style"');
    expect(html).not.toContain('data-testid="caption-list"');
  });
});
