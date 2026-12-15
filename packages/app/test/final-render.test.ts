import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { FinalStation } from '../src/stations/final/FinalStation.js';
import * as finalModule from '../src/stations/final/index.js';

/**
 * Server-rendered final station body (task P10.09): the
 * full-resolution player, stills at cuts, export and cue QA,
 * judge results linked to frames, the cover and the station
 * picker of the reopen note form, in English and Persian.
 * Interactive seeking, notes and the final approval journey are
 * pinned in `e2e/final.spec.ts`.
 */

const RATE_30 = { num: 30, den: 1 } as const;
const TOTAL = 2700;

const SHOTS = [
  { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 900 },
  { id: 'shot-close', label: 'Close-up', startFrame: 900, endFrame: 1800 },
];

const STILLS = [
  { id: 'still-wide', frame: 0, label: 'Wide', src: '/still-0.png' },
  { id: 'still-close', frame: 900, label: 'Close-up', src: '/still-900.png' },
];

const STATIONS = [
  { id: 'station-script', name: 'script' as const, ordinal: 0 },
  { id: 'station-look', name: 'look' as const, ordinal: 3 },
  { id: 'station-captions', name: 'captions' as const, ordinal: 4 },
  { id: 'station-final', name: 'final' as const, ordinal: 6 },
];

describe('final station module barrel', () => {
  it('exports the component, API client, helpers and catalogues', () => {
    expect(finalModule.FinalStation).toBe(FinalStation);
    expect(typeof finalModule.createFinalStationApiClient).toBe('function');
    expect(typeof finalModule.finalStillsAtCuts).toBe('function');
    expect(typeof finalModule.translateFinal).toBe('function');
  });
});

describe('FinalStation render', () => {
  it('shows the full-resolution player, stills, QA, judge, cover and reopen note form', () => {
    const html = renderToStaticMarkup(
      createElement(FinalStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        src: '/final-2700p.mp4',
        stills: STILLS,
        stations: STATIONS,
        exportQa: {
          status: 'fail',
          findings: [
            {
              code: 'CR-E7001',
              message: 'Head of the video is black.',
              hint: 'Trim the first frames.',
              frame: 30,
            },
          ],
        },
        cueQa: {
          status: 'fail',
          loudnessLufs: -16.2,
          findings: [
            {
              code: 'CR-E6107',
              message: 'Two cues overlap.',
              hint: 'Move one cue.',
              startFrame: 96,
              endFrame: 192,
            },
          ],
        },
        judge: {
          score: 8.5,
          problems: [
            {
              message: 'Card covers the face.',
              startFrame: 1200,
              endFrame: 1290,
            },
          ],
        },
        cover: { frame: 0, label: 'Cover still', src: '/cover.png' },
      }),
    );
    expect(html).toContain('data-testid="final-station"');
    expect(html).toContain('data-testid="final-player"');
    expect(html).toContain('data-resolution="full"');
    expect(html).toContain('data-testid="player-video"');
    expect(html).toContain('src="/final-2700p.mp4"');
    expect(html).toContain('data-testid="player-step-back"');
    expect(html).toContain('data-testid="player-step-forward"');
    expect(html).toContain('Full resolution');
    expect(html).toContain('data-testid="final-still-still-wide"');
    expect(html).toContain('data-testid="final-still-still-close"');
    expect(html).toContain('data-frame="900"');
    expect(html).toContain('src="/still-900.png"');
    expect(html).toContain('Close-up');

    expect(html).toContain('data-testid="final-export-qa-status"');
    expect(html).toContain('data-status="fail"');
    expect(html).toContain('Export QA');
    expect(html).toContain('data-testid="final-export-qa-finding-0"');
    expect(html).toContain('CR-E7001');
    expect(html).toContain('Trim the first frames.');
    expect(html).toContain('Cue QA');
    expect(html).toContain('-16.2 LUFS');
    expect(html).toContain('data-testid="final-cue-qa-finding-0"');
    expect(html).toContain('Frames 96 to 192');
    expect(html).toContain('Judge score 8.5');
    expect(html).toContain('data-testid="final-judge-problem-0"');
    expect(html).toContain('Card covers the face.');
    expect(html).toContain('Frames 1,200 to 1,290');
    expect(html).toContain('data-testid="final-cover-open"');
    expect(html).toContain('src="/cover.png"');
    expect(html).toContain('Cover still');

    expect(html).toContain('data-testid="final-reopen-note"');
    expect(html).toContain('A note at final names the station it reopens.');
    expect(html).toContain('data-testid="final-note-station"');
    expect(html).toContain('value="station-look"');
    expect(html).toContain('>Look</option>');
    expect(html).toContain('value="station-captions"');
    expect(html).toContain('>Captions</option>');
    expect(html).not.toContain('value="station-final"');
    expect(html).toContain('data-testid="final-note-submit"');
  });

  it('derives stills from the shots when none are passed and shows empty states', () => {
    const html = renderToStaticMarkup(
      createElement(FinalStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        shots: SHOTS,
      }),
    );
    expect(html).toContain('data-testid="player-surface"');
    expect(html).toContain('data-testid="final-still-still-shot-wide"');
    expect(html).toContain('data-testid="final-still-still-shot-close"');
    expect(html).toContain('Frame 900');
    expect(html).toContain('data-testid="final-export-qa-empty"');
    expect(html).toContain('data-testid="final-cue-qa-empty"');
    expect(html).toContain('data-testid="final-judge-empty"');
    expect(html).toContain('data-testid="final-cover-empty"');
    expect(html).toContain('data-testid="final-note-no-stations"');
    expect(html).toContain('Export QA has not run yet.');
    expect(html).toContain('No cover yet.');
  });

  it('shows the empty stills state and judge clear state', () => {
    const html = renderToStaticMarkup(
      createElement(FinalStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: 0,
        stills: [],
        exportQa: { status: 'pass' },
        cueQa: { status: 'pass', loudnessLufs: -14 },
        judge: { problems: [] },
      }),
    );
    expect(html).toContain('data-testid="final-stills-empty"');
    expect(html).toContain('No stills yet.');
    expect(html).toContain('data-status="pass"');
    expect(html).toContain('-14.0 LUFS');
    expect(html).toContain('data-testid="final-judge-clear"');
    expect(html).toContain('The judge found no problems.');
  });

  it('keeps frameless results as plain text and derives pass from warning findings', () => {
    const html = renderToStaticMarkup(
      createElement(FinalStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        exportQa: {
          findings: [
            {
              code: 'CR-W7001',
              severity: 'warning',
              message: 'Loudness is slightly high.',
            },
          ],
        },
        judge: {
          score: 9,
          maxScore: 10,
          problems: [{ message: 'A problem with no frame.' }],
        },
      }),
    );
    expect(html).toContain('data-testid="final-export-qa-status" data-status="pass"');
    expect(html).toContain('<span data-testid="final-export-qa-finding-0"');
    expect(html).toContain('CR-W7001');
    expect(html).toContain('Judge score 9 of 10');
    expect(html).toContain('<span data-testid="final-judge-problem-0"');
    expect(html).toContain('A problem with no frame.');
  });

  it('renders the labels in Persian with right-to-left copy and Latin loudness', () => {
    const html = renderToStaticMarkup(
      createElement(FinalStation, {
        language: 'fa',
        rate: RATE_30,
        totalFrames: TOTAL,
        stills: [{ id: 'still-1', frame: 900 }],
        stations: STATIONS,
        exportQa: { status: 'pass' },
        cueQa: { status: 'pass', loudnessLufs: -14 },
        judge: { score: 8.5, problems: [{ message: 'کارت صورت را پوشانده است.', frame: 1260 }] },
        cover: { frame: 0 },
      }),
    );
    expect(html).toContain('نهایی');
    expect(html).toContain('پخش‌کننده‌ی وضوح کامل');
    expect(html).toContain('تصویرهای ثابت در برش‌ها');
    expect(html).toContain('فریم ۹۰۰');
    expect(html).toContain('بررسی کیفی خروجی');
    expect(html).toContain('بررسی کیفی نشانه‌ها');
    expect(html).toContain('قبول');
    expect(html).toContain('داور');
    expect(html).toContain('کاور');
    expect(html).toContain('-14.0 LUFS');
    expect(html).toContain('زیرنویس‌ها');
    expect(html).toContain('ظاهر');
    expect(html).toContain(
      'یادداشت در ایستگاه نهایی، ایستگاهی را نام می‌برد که دوباره باز می‌شود.',
    );
    expect(html).toContain('فریم ۱۲۶۰');
  });
});
