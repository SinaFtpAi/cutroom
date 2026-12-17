import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Note } from '@cutwright/schema';

import { Player } from '../src/player/Player.js';
import * as playerModule from '../src/player/index.js';
import { Timeline } from '../src/timeline/Timeline.js';
import { RangeNoteForm } from '../src/timeline/RangeNoteForm.js';
import * as timelineModule from '../src/timeline/index.js';

/**
 * Server-rendered player, timeline and range note form (task
 * P10.04): the transport, safe zones, lanes with items at their
 * frame positions, the selection, the playhead, note marks and the
 * range note form are all in the first paint, in both languages.
 * Interactive drag, seek-on-mark-click and the reload round trip are
 * pinned in `e2e/player.spec.ts`.
 */

const RATE_30 = { num: 30, den: 1 } as const;
const TOTAL = 480;

const RANGE_NOTE: Note = {
  id: 'note-1',
  stationId: 'station-captions',
  authorId: 'user-sara',
  scope: 'range',
  startFrame: 120,
  endFrame: 240,
  topic: 'captions',
  text: 'Tighten this line.',
  resolvedByVersionId: null,
  createdAt: '2026-12-14T10:00:00.000Z',
};

describe('player and timeline module barrels', () => {
  it('export the components and the pure helpers', () => {
    expect(playerModule.Player).toBe(Player);
    expect(typeof playerModule.createPlayerState).toBe('function');
    expect(typeof playerModule.rangeFromSeconds).toBe('function');
    expect(timelineModule.Timeline).toBe(Timeline);
    expect(timelineModule.RangeNoteForm).toBe(RangeNoteForm);
    expect(typeof timelineModule.noteMarksForTimeline).toBe('function');
    expect(typeof timelineModule.buildRangeNoteInput).toBe('function');
  });
});

describe('Player render', () => {
  it('shows the frame, the seconds readout, transport, range controls and safe zones', () => {
    const html = renderToStaticMarkup(
      createElement(Player, {
        rate: RATE_30,
        totalFrames: TOTAL,
        language: 'en',
        currentFrame: 120,
        selection: { start: 120, end: 240 },
        showSafeZones: true,
      }),
    );
    expect(html).toContain('data-testid="player"');
    expect(html).toContain('Frame 120');
    expect(html).toContain('4.000 s');
    expect(html).toContain('data-testid="player-step-back"');
    expect(html).toContain('data-testid="player-step-forward"');
    expect(html).toContain('data-testid="player-play-pause"');
    expect(html).toContain('data-testid="player-set-in"');
    expect(html).toContain('data-testid="player-set-out"');
    expect(html).toContain('data-testid="player-clear-range"');
    expect(html).toContain('data-testid="range-start-seconds"');
    expect(html).toContain('value="4.000"');
    expect(html).toContain('value="8.000"');
    expect(html).toContain('data-testid="safe-zone-title-safe"');
    expect(html).toContain('data-testid="safe-zone-action-safe"');
    expect(html).toContain('Frames 120 to 240');
  });

  it('hides safe zones by default and renders a video surface when a source is given', () => {
    const html = renderToStaticMarkup(
      createElement(Player, {
        rate: RATE_30,
        totalFrames: TOTAL,
        language: 'en',
        src: '/proxy.mp4',
      }),
    );
    expect(html).toContain('data-testid="player-video"');
    expect(html).toContain('src="/proxy.mp4"');
    expect(html).not.toContain('safe-zone-title-safe');
    expect(html).toContain('No range selected.');
  });

  it('renders the playhead frame in Persian digits', () => {
    const html = renderToStaticMarkup(
      createElement(Player, {
        rate: RATE_30,
        totalFrames: TOTAL,
        language: 'fa',
        currentFrame: 120,
      }),
    );
    expect(html).toContain('فریم ۱۲۰');
    expect(html).toContain('پخش');
  });
});

describe('Timeline render', () => {
  it('shows segments, shots, captions, cues and note marks at their frame percents, plus selection and playhead', () => {
    const html = renderToStaticMarkup(
      createElement(Timeline, {
        totalFrames: TOTAL,
        currentFrame: 120,
        selection: { start: 120, end: 240 },
        language: 'en',
        segments: [{ id: 'seg-1', label: 'Opening', startFrame: 0, endFrame: 120 }],
        shots: [{ id: 'shot-1', label: 'Close-up', startFrame: 120, endFrame: 240 }],
        captions: [{ id: 'cap-1', startFrame: 120, endFrame: 180 }],
        cues: [{ id: 'cue-1', label: 'Title card', startFrame: 96, endFrame: 192 }],
        notes: [RANGE_NOTE],
        onSeekFrame: () => undefined,
        onSelectionChange: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="timeline"');
    expect(html).toContain('Opening');
    expect(html).toContain('Close-up');
    expect(html).toContain('Title card');
    expect(html).toContain('data-testid="timeline-lane-segments"');
    expect(html).toContain('data-testid="timeline-lane-shots"');
    expect(html).toContain('data-testid="timeline-lane-captions"');
    expect(html).toContain('data-testid="timeline-lane-cues"');
    expect(html).toContain('data-testid="timeline-lane-notes"');
    // Frames 120 to 240 of 480 sit at left 25% with width 25%.
    expect(html).toContain('left:25%');
    expect(html).toContain('width:25%');
    expect(html).toContain('data-testid="timeline-selection"');
    expect(html).toContain('data-testid="timeline-playhead"');
    expect(html).toContain('data-testid="note-mark"');
    expect(html).toContain('data-note-id="note-1"');
    expect(html).toContain('data-start-frame="120"');
    expect(html).toContain('data-end-frame="240"');
    expect(html).toContain('Tighten this line.');
    for (const lane of ['segments', 'shots', 'captions', 'cues', 'notes']) {
      expect(html).toContain(`data-testid="lane-toggle-${lane}"`);
    }
  });

  it('hides a toggled-off lane', () => {
    const html = renderToStaticMarkup(
      createElement(Timeline, {
        totalFrames: TOTAL,
        currentFrame: 0,
        language: 'en',
        cues: [{ id: 'cue-1', startFrame: 96, endFrame: 192 }],
        visibleLanes: { segments: true, shots: true, captions: true, cues: false, notes: true },
        onSeekFrame: () => undefined,
        onSelectionChange: () => undefined,
      }),
    );
    expect(html).not.toContain('data-testid="timeline-lane-cues"');
    expect(html).toContain('data-testid="timeline-lane-notes"');
  });

  it('renders lane labels in Persian', () => {
    const html = renderToStaticMarkup(
      createElement(Timeline, {
        totalFrames: TOTAL,
        currentFrame: 0,
        language: 'fa',
        onSeekFrame: () => undefined,
        onSelectionChange: () => undefined,
      }),
    );
    expect(html).toContain('زیرنویس‌ها');
    expect(html).toContain('بخش‌ها');
  });
});

describe('RangeNoteForm render', () => {
  it('asks for a selected range before a note can be written, and disables submit', () => {
    const html = renderToStaticMarkup(
      createElement(RangeNoteForm, {
        language: 'en',
        selection: undefined,
        onSubmitNote: () => Promise.resolve(true),
      }),
    );
    expect(html).toContain('Select a range on the timeline to write a note.');
    expect(html).toContain('data-testid="range-note-submit"');
    expect(html).toContain('disabled=""');
  });

  it('shows the selected frames, a topic select with every topic and the text field', () => {
    const html = renderToStaticMarkup(
      createElement(RangeNoteForm, {
        language: 'en',
        selection: { start: 120, end: 240 },
        onSubmitNote: () => Promise.resolve(true),
      }),
    );
    expect(html).toContain('Frames 120 to 240 selected.');
    expect(html).toContain('data-testid="range-note-topic"');
    expect(html).toContain('value="captions"');
    expect(html).toContain('data-testid="range-note-text"');
  });
});
