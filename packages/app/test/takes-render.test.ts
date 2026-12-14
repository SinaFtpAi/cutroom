import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { TakesStation } from '../src/stations/takes/TakesStation.js';
import * as takesModule from '../src/stations/takes/index.js';
import type { TakeLineView, TakesStationApi } from '../src/stations/takes/index.js';

/**
 * Server-rendered takes station (task P10.06): every line with its
 * candidate takes as clips, the agent pick marked with its reason,
 * the draft choice marked current, a one-click control on every
 * other take, the frames of each take, and a note field per line,
 * in English and in Persian. The click that posts the direct change
 * and marks the line changed is pinned in `e2e/takes.spec.ts`.
 */

const LINES: TakeLineView[] = [
  {
    id: '3a',
    script: 'Say the next line clearly.',
    optional: false,
    selectedTakeId: 'take-2',
    takes: [
      {
        id: 'take-1',
        number: 1,
        startFrame: 120,
        endFrame: 180,
        agentPick: true,
        reason: 'Cleanest wording, no false start.',
        transcript: 'Say the next line clearly.',
        clipSrc: '/clips/3a-01.mp4',
      },
      {
        id: 'take-2',
        number: 2,
        startFrame: 210,
        endFrame: 285,
        agentPick: false,
        reason: 'Slightly rushed ending.',
        transcript: 'Say the next line clearly now.',
        clipSrc: '/clips/3a-02.mp4',
      },
      {
        id: 'take-3',
        number: 3,
        startFrame: 300,
        endFrame: 330,
        agentPick: false,
        reason: '',
        transcript: '',
      },
    ],
  },
  {
    id: '4',
    script: 'An optional line with nothing matched.',
    optional: true,
    takes: [],
  },
];

const NOOP_API: TakesStationApi = {
  directChange: () => Promise.resolve({ changedRanges: [] }),
  addNote: () =>
    Promise.resolve({
      id: 'note-1',
      stationId: 'station-takes',
      authorId: 'user-sara',
      scope: 'take',
      ref: 'take-1',
      text: 'Note.',
      resolvedByVersionId: null,
      createdAt: '2026-12-14T10:00:00.000Z',
    }),
};

describe('takes station module barrel', () => {
  it('exports the component and the pure helpers', () => {
    expect(takesModule.TakesStation).toBe(TakesStation);
    expect(typeof takesModule.takeDirectChange).toBe('function');
    expect(typeof takesModule.createTakesStationApiClient).toBe('function');
  });
});

describe('TakesStation render', () => {
  it('shows each line with its clips, the agent pick and reason, the current take and a use control on the others', () => {
    const html = renderToStaticMarkup(
      createElement(TakesStation, {
        stationId: 'station-takes',
        language: 'en',
        lines: LINES,
        api: NOOP_API,
      }),
    );
    expect(html).toContain('data-testid="takes-station"');
    expect(html).toContain('Say the next line clearly.');
    expect(html).toContain('data-testid="take-line"');
    expect(html).toContain('data-line-id="3a"');
    expect(html).toContain('data-testid="take-candidate"');
    expect(html).toContain('data-take-id="take-1"');
    expect(html).toContain('src="/clips/3a-01.mp4"');
    expect(html).toContain('data-testid="take-agent-pick"');
    expect(html).toContain('Cleanest wording, no false start.');
    expect(html).toContain('Slightly rushed ending.');
    expect(html).toContain('Frames 120 to 180');
    expect(html).toContain('Frames 210 to 285');
    // The draft choice is current and cannot be picked again; the
    // agent pick gets the one-click control.
    expect(html).toContain('Current take');
    expect(html).toContain('data-testid="take-use"');
    expect(html).toContain('Use this take');
    // A take without a clip still renders its surface and control.
    expect(html).toContain('data-take-id="take-3"');
    // The spoken words of each take are shown beside its clip.
    expect(html).toContain('Say the next line clearly now.');
    // Notes per line: one field on the matched line, none usable on
    // the empty line, which says why.
    expect(html).toContain('data-testid="take-line-note-text"');
    expect(html).toContain('data-testid="take-line-note-add"');
    expect(html).toContain('No take found for this line.');
    expect(html).toContain('Optional');
    // Nothing is marked changed before a pick is clicked.
    expect(html).not.toContain('data-testid="take-line-changed"');
  });

  it('renders the agent pick and controls in Persian', () => {
    const html = renderToStaticMarkup(
      createElement(TakesStation, {
        stationId: 'station-takes',
        language: 'fa',
        lines: LINES,
        api: NOOP_API,
      }),
    );
    expect(html).toContain('پیشنهاد عامل');
    expect(html).toContain('استفاده از این برداشت');
    expect(html).toContain('برداشت فعلی');
    expect(html).toContain('اختیاری');
  });
});
