import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Note } from '@cutwright/schema';

import * as stationModule from '../src/station/index.js';
import { StationFrame } from '../src/station/StationFrame.js';
import type { StationApi } from '../src/station/api.js';
import type { DraftFindingView, JudgeProblemView, StationSummary } from '../src/station/types.js';

/**
 * Server-rendered station frame (task P10.03): the head, hold and
 * presence sentence, changed ranges, notes panel, findings and judge
 * panels linked to frames, and the actions are all present in the
 * first paint, in both languages. Interactive behaviour is pinned in
 * `station.test.ts` (reducer, actions and shortcuts); this file pins
 * what a person sees before any effect runs.
 */

const STATION: StationSummary = {
  id: 'station-captions',
  editId: 'edit-1',
  name: 'captions',
  state: 'awaiting-approval',
  ordinal: 4,
  rounds: 2,
};

const FINAL_STATION: StationSummary = {
  ...STATION,
  id: 'station-final',
  name: 'final',
  rounds: 0,
};

/**
 * An API the frame never calls during a static render.
 */
const UNUSED_API: StationApi = {
  listStations: () => Promise.resolve([]),
  notes: () => Promise.resolve([]),
  addNote: () => Promise.reject(new Error('A static render must not add a note.')),
  hold: () => Promise.reject(new Error('A static render must not take a hold.')),
  release: () => Promise.resolve(),
  approve: () => Promise.resolve({}),
  requestChanges: () => Promise.resolve(),
  redo: () => Promise.resolve(),
};

const OPEN_NOTE: Note = {
  id: 'note-1',
  stationId: STATION.id,
  authorId: 'user-sara',
  scope: 'range',
  startFrame: 96,
  endFrame: 192,
  topic: 'captions',
  text: 'Tighten this line.',
  resolvedByVersionId: null,
  createdAt: '2026-12-14T10:00:00.000Z',
};

const RESOLVED_NOTE: Note = {
  ...OPEN_NOTE,
  id: 'note-2',
  text: 'Fixed heading.',
  resolvedByVersionId: 'version-2',
  createdAt: '2026-12-14T11:00:00.000Z',
};

const FINDINGS: DraftFindingView[] = [
  {
    code: 'CR-E0101',
    message: 'Caption overlaps the card.',
    hint: 'Move the card.',
    startFrame: 96,
    endFrame: 192,
  },
];

const JUDGE_PROBLEMS: JudgeProblemView[] = [
  { message: 'The caption is hard to read here.', startFrame: 96, endFrame: 192 },
];

describe('station module barrel', () => {
  it('exports the frame, the API client factory and the pure helpers', () => {
    expect(stationModule.StationFrame).toBe(StationFrame);
    expect(typeof stationModule.createStationApiClient).toBe('function');
    expect(typeof stationModule.createStationFrameState).toBe('function');
    expect(typeof stationModule.parseStationStreamText).toBe('function');
  });
});

describe('StationFrame render', () => {
  it('shows the head, presence, changed ranges, notes with resolve state and author, findings, judge, rounds and actions', () => {
    const html = renderToStaticMarkup(
      createElement(
        StationFrame,
        {
          station: STATION,
          viewerId: 'user-omar',
          language: 'en',
          api: UNUSED_API,
          initialHold: {
            stationId: STATION.id,
            userId: 'user-sara',
            userName: 'Sara',
            acquiredAt: '2026-12-14T10:00:00.000Z',
            renewedAt: '2026-12-14T10:05:00.000Z',
            expiresAt: '2999-01-01T00:00:00.000Z',
          },
          initialNotes: [OPEN_NOTE, RESOLVED_NOTE],
          initialChangedRanges: [{ start: 96, end: 192 }],
          findings: FINDINGS,
          judgeProblems: JUDGE_PROBLEMS,
          userNames: { 'user-sara': 'Sara' },
        },
        createElement('p', null, 'station work'),
      ),
    );
    expect(html).toContain('Captions');
    expect(html).toContain('Round 2');
    expect(html).toContain('Sara is reviewing this station.');
    expect(html).toContain('Frames 96 to 192');
    expect(html).toContain('Tighten this line.');
    expect(html).toContain('By Sara');
    expect(html).toContain('Open');
    expect(html).toContain('Resolved');
    expect(html).toContain('CR-E0101');
    expect(html).toContain('Caption overlaps the card.');
    expect(html).toContain('The caption is hard to read here.');
    expect(html).toContain('>Approve<');
    expect(html).toContain('Request changes');
    expect(html).toContain('Redo');
    expect(html).toContain('station work');
  });

  it('renders in Persian right to left with Persian digits', () => {
    const html = renderToStaticMarkup(
      createElement(StationFrame, {
        station: STATION,
        viewerId: 'user-sara',
        language: 'fa',
        api: UNUSED_API,
        initialNotes: [OPEN_NOTE],
      }),
    );
    expect(html).toContain('زیرنویس‌ها');
    expect(html).toContain('۲');
    expect(html).toContain('تایید');
    expect(html).toContain('گرفتن قفل ایستگاه');
    expect(html).not.toContain('گرفتن دست');
  });

  it('disables approve away from awaiting-approval and asks confirmation only at final', () => {
    const queued = renderToStaticMarkup(
      createElement(StationFrame, {
        station: { ...STATION, state: 'queued' },
        viewerId: 'user-sara',
        language: 'en',
        api: UNUSED_API,
      }),
    );
    expect(queued).toContain('disabled=""');

    const atFinal = renderToStaticMarkup(
      createElement(StationFrame, {
        station: FINAL_STATION,
        viewerId: 'user-sara',
        language: 'en',
        api: UNUSED_API,
      }),
    );
    expect(atFinal).toContain('Approve final');
  });

  it('shows the take-over button only when the other hold has expired', () => {
    const expired = renderToStaticMarkup(
      createElement(StationFrame, {
        station: STATION,
        viewerId: 'user-omar',
        language: 'en',
        api: UNUSED_API,
        initialHold: {
          stationId: STATION.id,
          userId: 'user-sara',
          userName: 'Sara',
          acquiredAt: '2020-01-01T00:00:00.000Z',
          renewedAt: '2020-01-01T00:05:00.000Z',
          expiresAt: '2020-01-01T00:15:00.000Z',
        },
      }),
    );
    expect(expired).toContain('Take over hold');
    expect(expired).toContain('expired');
  });
});
