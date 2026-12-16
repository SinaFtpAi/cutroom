import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { GraphicsSoundStation } from '../src/stations/graphics-sound/GraphicsSoundStation.js';
import * as graphicsSoundModule from '../src/stations/graphics-sound/index.js';
import { LookStation } from '../src/stations/look/LookStation.js';
import * as lookModule from '../src/stations/look/index.js';
import { RoughCutStation } from '../src/stations/rough-cut/RoughCutStation.js';
import * as roughCutModule from '../src/stations/rough-cut/index.js';

/**
 * Server-rendered station bodies (task P10.08): the rough-cut
 * segments and shots strip with cut nudge controls, the look
 * stills strip at cuts with the before and after grade toggle, and
 * the graphics and sound cue list with music and SFX mute and solo
 * lanes, in English and Persian. Interactive nudges, toggles and
 * the request-changes revision journey are pinned in
 * `e2e/stations.spec.ts`.
 */

const RATE_30 = { num: 30, den: 1 } as const;
const TOTAL = 480;

const SEGMENTS = [
  { id: 'seg-opening', label: 'Opening', startFrame: 0, endFrame: 240 },
  { id: 'seg-body', label: 'Body', startFrame: 240, endFrame: 480 },
];
const SHOTS = [
  { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 240 },
  { id: 'shot-close', label: 'Close-up', startFrame: 240, endFrame: 480 },
];
const CUES = [
  { id: 'cue-title', label: 'Title card', startFrame: 96, endFrame: 192, enabled: true },
  { id: 'cue-lower', label: 'Name lower', startFrame: 240, endFrame: 300, enabled: false },
];

/**
 * The markup inside one look still tile button.
 *
 * @param html - The rendered station markup.
 * @param stillId - The still whose tile to read.
 * @returns The button's inner markup, or an empty string when absent.
 */
function stillTileMarkup(html: string, stillId: string): string {
  const marker = `data-testid="look-still-${stillId}"`;
  const markerStart = html.indexOf(marker);
  if (markerStart === -1) {
    return '';
  }
  const contentStart = html.indexOf('>', markerStart);
  const contentEnd = html.indexOf('</button>', contentStart);
  return contentStart === -1 || contentEnd === -1 ? '' : html.slice(contentStart + 1, contentEnd);
}

describe('station module barrels', () => {
  it('export the components and the pure helpers', () => {
    expect(roughCutModule.RoughCutStation).toBe(RoughCutStation);
    expect(typeof roughCutModule.cutsFromShots).toBe('function');
    expect(typeof roughCutModule.createStationDirectChangeClient).toBe('function');
    expect(lookModule.LookStation).toBe(LookStation);
    expect(typeof lookModule.stillsAtCuts).toBe('function');
    expect(graphicsSoundModule.GraphicsSoundStation).toBe(GraphicsSoundStation);
    expect(typeof graphicsSoundModule.laneAudible).toBe('function');
    expect(typeof graphicsSoundModule.createGraphicsSoundApiClient).toBe('function');
  });
});

describe('RoughCutStation render', () => {
  it('shows the player, the segments and shots strip and the cut nudge controls', () => {
    const html = renderToStaticMarkup(
      createElement(RoughCutStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        segments: SEGMENTS,
        shots: SHOTS,
      }),
    );
    expect(html).toContain('data-testid="rough-cut-station"');
    expect(html).toContain('data-testid="player"');
    expect(html).toContain('data-testid="timeline-lane-segments"');
    expect(html).toContain('data-testid="timeline-lane-shots"');
    expect(html).toContain('data-testid="rough-shot-shot-wide"');
    expect(html).toContain('data-testid="rough-shot-shot-close"');
    expect(html).toContain('Wide');
    expect(html).toContain('Close-up');
    // One cut point at the second shot start, frame 240.
    expect(html).toContain('data-testid="rough-cut-row-shot-close"');
    expect(html).toContain('data-testid="rough-cut-frame-shot-close"');
    expect(html).toContain('Frame 240');
    expect(html).toContain('data-testid="rough-nudge-back-shot-close"');
    expect(html).toContain('data-testid="rough-nudge-forward-shot-close"');
    expect(html).toContain('data-testid="rough-nudge-back10-shot-close"');
    expect(html).toContain('data-testid="rough-nudge-forward10-shot-close"');
  });

  it('marks a cut row changed when its range was revised', () => {
    const html = renderToStaticMarkup(
      createElement(RoughCutStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        segments: SEGMENTS,
        shots: SHOTS,
        changedRanges: [{ start: 240, end: 241 }],
      }),
    );
    expect(html).toContain('data-changed="true"');
  });

  it('does not mark a cut at the exclusive end of a changed range', () => {
    const html = renderToStaticMarkup(
      createElement(RoughCutStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        segments: SEGMENTS,
        shots: SHOTS,
        changedRanges: [{ start: 200, end: 240 }],
      }),
    );
    // The cut sits at frame 240, the range ends there; the range's
    // last covered frame is 239, so the cut is outside it.
    expect(html).toContain('data-testid="rough-cut-row-shot-close" data-changed="false"');
    expect(html).not.toContain('data-changed="true"');
  });

  it('renders labels in Persian', () => {
    const html = renderToStaticMarkup(
      createElement(RoughCutStation, {
        language: 'fa',
        rate: RATE_30,
        totalFrames: TOTAL,
        segments: SEGMENTS,
        shots: SHOTS,
      }),
    );
    expect(html).toContain('برش اولیه');
    expect(html).toContain('یک فریم جلو');
    expect(html).toContain('فریم ۲۴۰');
  });
});

describe('LookStation render', () => {
  it('shows stills at every cut with the before and after grade toggle', () => {
    const html = renderToStaticMarkup(
      createElement(LookStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        shots: SHOTS,
        stills: [
          { id: 'still-1', frame: 0, beforeSrc: '/before-0.png', afterSrc: '/after-0.png' },
          { id: 'still-2', frame: 240, beforeSrc: '/before-240.png', afterSrc: '/after-240.png' },
        ],
      }),
    );
    expect(html).toContain('data-testid="look-station"');
    expect(html).toContain('data-testid="player"');
    expect(html).toContain('data-testid="look-still-still-1"');
    expect(html).toContain('data-testid="look-still-still-2"');
    expect(html).toContain('data-frame="240"');
    expect(html).toContain('data-testid="look-grade-before"');
    expect(html).toContain('data-testid="look-grade-after"');
    expect(html).toContain('Before grade');
    expect(html).toContain('After grade');
    // The first still is selected and shows its before image first.
    expect(html).toContain('data-testid="look-still-preview"');
    expect(html).toContain('src="/before-0.png"');
    expect(html).toContain('Frame 0');
  });

  it('derives the stills from the shots when none are passed', () => {
    const html = renderToStaticMarkup(
      createElement(LookStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        shots: SHOTS,
      }),
    );
    expect(html).toContain('data-testid="look-still-still-shot-wide"');
    expect(html).toContain('data-testid="look-still-still-shot-close"');
    // A derived still has no image, and its tile still shows its one
    // label only once.
    expect(stillTileMarkup(html, 'still-shot-wide')).toBe('<span>Frame 0</span>');
    expect(stillTileMarkup(html, 'still-shot-close')).toBe('<span>Frame 240</span>');
  });

  it('renders labels in Persian', () => {
    const html = renderToStaticMarkup(
      createElement(LookStation, {
        language: 'fa',
        rate: RATE_30,
        totalFrames: TOTAL,
        shots: SHOTS,
      }),
    );
    expect(html).toContain('ظاهر');
    expect(html).toContain('پیش از درجه‌بندی');
    expect(html).toContain('پس از درجه‌بندی');
  });
});

describe('GraphicsSoundStation render', () => {
  it('shows the cue list, cue toggles and the music and SFX mute and solo lanes', () => {
    const html = renderToStaticMarkup(
      createElement(GraphicsSoundStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        cues: CUES,
        music: [{ id: 'music-bed', label: 'Music bed', startFrame: 0, endFrame: 480 }],
        sfx: [{ id: 'sfx-whoosh', label: 'Whoosh', startFrame: 96, endFrame: 120 }],
      }),
    );
    expect(html).toContain('data-testid="graphics-sound-station"');
    expect(html).toContain('data-testid="player"');
    expect(html).toContain('data-testid="timeline-lane-cues"');
    expect(html).toContain('data-testid="cue-item-cue-title"');
    expect(html).toContain('data-testid="cue-item-cue-lower"');
    expect(html).toContain('Title card');
    expect(html).toContain('data-testid="cue-toggle-cue-title"');
    expect(html).toContain('data-enabled="true"');
    expect(html).toContain('data-enabled="false"');
    expect(html).toContain('data-testid="lane-music"');
    expect(html).toContain('data-testid="lane-sfx"');
    expect(html).toContain('data-testid="lane-mute-music"');
    expect(html).toContain('data-testid="lane-solo-music"');
    expect(html).toContain('data-testid="lane-mute-sfx"');
    expect(html).toContain('data-testid="lane-solo-sfx"');
    expect(html).toContain('data-audible="true"');
    // Lane headings sit one level under the cues h3 (and the station
    // h2): an h5 here skipped h4 in the page heading outline.
    expect(html).toContain('<h4>Music</h4>');
    expect(html).toContain('<h4>Sound effects</h4>');
    expect(html).not.toContain('<h5>');
  });

  it('marks the cue in a changed range as changed for the revised draft', () => {
    const html = renderToStaticMarkup(
      createElement(GraphicsSoundStation, {
        language: 'en',
        rate: RATE_30,
        totalFrames: TOTAL,
        cues: CUES,
        changedRanges: [{ start: 96, end: 192 }],
      }),
    );
    expect(html).toContain('data-testid="cue-item-cue-title"');
    expect(html).toContain('data-changed="true"');
    expect(html).toContain('data-changed="false"');
  });

  it('renders labels in Persian', () => {
    const html = renderToStaticMarkup(
      createElement(GraphicsSoundStation, {
        language: 'fa',
        rate: RATE_30,
        totalFrames: TOTAL,
        cues: CUES,
      }),
    );
    expect(html).toContain('گرافیک و صدا');
    expect(html).toContain('نشانه‌ها');
    expect(html).toContain('موسیقی');
  });
});
