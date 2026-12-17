import { describe, expect, it } from 'vitest';
import type { Note } from '@cutwright/schema';

import { findMissingKeys } from '../src/i18n/messages.js';
import {
  buildRangeNoteInput,
  dragSelection,
  frameAtPointer,
  frameToPercent,
  noteMarksForTimeline,
  normalizeTimelineItems,
  percentToFrame,
  spanPercent,
  timelineSelectionForKey,
  toggleTimelineLane,
  DEFAULT_TIMELINE_VISIBLE_LANES,
} from '../src/timeline/timeline.js';
import { createPlayerState, playerReducer } from '../src/player/player.js';
import {
  timelineEnglishMessages,
  timelinePersianMessages,
  translateTimeline,
} from '../src/timeline/messages.js';
import type { TimelineItem } from '../src/timeline/types.js';

/**
 * Timeline pure rules (task P10.04): segments, shots, captions and
 * cues on lanes at the edit rate, layer toggles, note marks that seek
 * on click, and the pointer drag that selects a frame range. A note
 * written on frames 120 to 240 must still be on frames 120 to 240
 * after a reload, so every conversion here is integer frames.
 */

const TOTAL = 480;

/**
 * Builds one stored note fixture.
 *
 * @param overrides - Fields to change from the range-note default.
 * @returns The note.
 */
function makeNote(overrides: Partial<Note> = {}): Note {
  return {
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
    ...overrides,
  };
}

describe('timeline item normalization', () => {
  it('sorts items, clamps them to the timeline and drops empty or invalid ones', () => {
    const items: TimelineItem[] = [
      { id: 'late', startFrame: 300, endFrame: 360 },
      { id: 'early', label: 'Opening', startFrame: 0, endFrame: 120 },
      { id: 'empty', startFrame: 200, endFrame: 200 },
      { id: 'overrun', startFrame: 400, endFrame: 9999 },
      { id: 'outside', startFrame: 900, endFrame: 1000 },
      { id: 'fraction', startFrame: 120.9, endFrame: 240.9 },
    ];
    expect(normalizeTimelineItems(items, TOTAL).map((item) => item.id)).toEqual([
      'early',
      'fraction',
      'late',
      'overrun',
    ]);
    expect(normalizeTimelineItems(items, TOTAL).at(-1)).toEqual({
      id: 'overrun',
      startFrame: 400,
      endFrame: 480,
    });
    expect(normalizeTimelineItems([], TOTAL)).toEqual([]);
    expect(normalizeTimelineItems(items, 0)).toEqual([]);
  });
});

describe('frame and percent conversion for lanes', () => {
  it('places a 4.0 to 8.0 second range at 25% to 50% of a 480 frame timeline', () => {
    expect(frameToPercent(120, TOTAL)).toBe(25);
    expect(frameToPercent(240, TOTAL)).toBe(50);
    expect(spanPercent({ start: 120, end: 240 }, TOTAL)).toEqual({ left: 25, width: 25 });
    expect(frameToPercent(120, 0)).toBe(0);
  });

  it('converts a pointer position to a frame with floor and ceil edges, clamped outside', () => {
    // A 480 pixel track over 480 frames: one pixel is one frame.
    expect(frameAtPointer(120, 0, 480, TOTAL, 'floor')).toBe(120);
    expect(frameAtPointer(120.9, 0, 480, TOTAL, 'floor')).toBe(120);
    expect(frameAtPointer(120.1, 0, 480, TOTAL, 'ceil')).toBe(121);
    expect(frameAtPointer(-50, 0, 480, TOTAL, 'floor')).toBe(0);
    expect(frameAtPointer(9999, 0, 480, TOTAL, 'ceil')).toBe(480);
    expect(frameAtPointer(120, 0, 0, TOTAL, 'floor')).toBe(0);
  });

  it('converts percents back to frames with the same edge rules', () => {
    expect(percentToFrame(25, TOTAL, 'floor')).toBe(120);
    expect(percentToFrame(50, TOTAL, 'ceil')).toBe(240);
    expect(percentToFrame(150, TOTAL, 'floor')).toBe(480);
  });

  it('builds an ordered one-frame-minimum selection from a drag in either direction', () => {
    expect(dragSelection(120.2, 239.8, TOTAL)).toEqual({ start: 120, end: 240 });
    expect(dragSelection(239.8, 120.2, TOTAL)).toEqual({ start: 120, end: 240 });
    expect(dragSelection(120, 120, TOTAL)).toEqual({ start: 120, end: 121 });
    expect(dragSelection(479, 479, TOTAL)).toEqual({ start: 479, end: 480 });
    expect(dragSelection(9999, 9999, TOTAL)).toEqual({ start: 479, end: 480 });
    expect(dragSelection(120, 240, 0)).toBeUndefined();
  });
});

describe('note marks', () => {
  it('maps range notes to their frames and frame notes to one frame, skipping frameless scopes', () => {
    const marks = noteMarksForTimeline(
      [
        makeNote(),
        makeNote({
          id: 'note-frame',
          scope: 'frame',
          startFrame: 60,
          endFrame: undefined,
          text: 'Check this frame.',
        }),
        makeNote({
          id: 'note-station',
          scope: 'station',
          startFrame: undefined,
          endFrame: undefined,
        }),
        makeNote({
          id: 'note-resolved',
          startFrame: 300,
          endFrame: 360,
          resolvedByVersionId: 'version-2',
        }),
        makeNote({ id: 'note-outside', startFrame: 900, endFrame: 1000 }),
      ],
      TOTAL,
    );
    expect(marks).toEqual([
      {
        noteId: 'note-frame',
        startFrame: 60,
        endFrame: 61,
        resolved: false,
        text: 'Check this frame.',
      },
      {
        noteId: 'note-1',
        startFrame: 120,
        endFrame: 240,
        resolved: false,
        text: 'Tighten this line.',
      },
      expect.objectContaining({ noteId: 'note-resolved', resolved: true }),
    ]);
  });

  it('keeps a stored range note on the same frames it was written with', () => {
    const [mark] = noteMarksForTimeline([makeNote()], TOTAL);
    expect(mark?.startFrame).toBe(120);
    expect(mark?.endFrame).toBe(240);
  });
});

describe('range note input', () => {
  it('builds a validated range note with topic and trimmed text', () => {
    expect(buildRangeNoteInput({ start: 120, end: 240 }, 'captions', '  Tighten it. ')).toEqual({
      scope: 'range',
      startFrame: 120,
      endFrame: 240,
      topic: 'captions',
      text: 'Tighten it.',
    });
    expect(buildRangeNoteInput({ start: 120, end: 240 }, undefined, 'No topic.')).toEqual({
      scope: 'range',
      startFrame: 120,
      endFrame: 240,
      text: 'No topic.',
    });
  });

  it('refuses blank text and an empty or inverted range', () => {
    expect(buildRangeNoteInput({ start: 120, end: 240 }, 'cut', '   ')).toBeUndefined();
    expect(buildRangeNoteInput({ start: 240, end: 240 }, 'cut', 'Empty.')).toBeUndefined();
    expect(buildRangeNoteInput({ start: 240, end: 120 }, 'cut', 'Inverted.')).toBeUndefined();
    expect(buildRangeNoteInput(undefined, 'cut', 'Nothing selected.')).toBeUndefined();
  });
});

describe('layer toggles', () => {
  it('shows every lane by default and flips one lane without touching the others', () => {
    expect(DEFAULT_TIMELINE_VISIBLE_LANES).toEqual({
      segments: true,
      shots: true,
      captions: true,
      cues: true,
      notes: true,
    });
    const hidden = toggleTimelineLane(DEFAULT_TIMELINE_VISIBLE_LANES, 'cues');
    expect(hidden.cues).toBe(false);
    expect(hidden.captions).toBe(true);
    expect(toggleTimelineLane(hidden, 'cues').cues).toBe(true);
  });
});

describe('timeline keyboard selection', () => {
  it('sets the range start and end at the playhead with I and O', () => {
    expect(
      timelineSelectionForKey(
        { key: 'i' },
        { currentFrame: 120, totalFrames: 480, selection: undefined },
      ),
    ).toEqual({ handled: true, selection: { start: 120, end: 121 } });
    expect(
      timelineSelectionForKey(
        { key: 'o' },
        { currentFrame: 240, totalFrames: 480, selection: { start: 120, end: 121 } },
      ),
    ).toEqual({ handled: true, selection: { start: 120, end: 241 } });
  });

  it('moves the near edge instead of inverting and ignores fields and other keys', () => {
    expect(
      timelineSelectionForKey(
        { key: 'i' },
        { currentFrame: 300, totalFrames: 480, selection: { start: 120, end: 240 } },
      ),
    ).toEqual({ handled: true, selection: { start: 300, end: 301 } });
    expect(
      timelineSelectionForKey(
        { key: 'o' },
        { currentFrame: 50, totalFrames: 480, selection: { start: 120, end: 240 } },
      ),
    ).toEqual({ handled: true, selection: { start: 50, end: 51 } });
    expect(
      timelineSelectionForKey(
        { key: 'i', targetIsField: true },
        { currentFrame: 120, totalFrames: 480 },
      ),
    ).toEqual({ handled: false });
    expect(
      timelineSelectionForKey({ key: 'i', ctrlKey: true }, { currentFrame: 120, totalFrames: 480 }),
    ).toEqual({ handled: false });
    expect(timelineSelectionForKey({ key: 'x' }, { currentFrame: 120, totalFrames: 480 })).toEqual({
      handled: false,
    });
  });

  it('ignores a held key, like the player shortcut map', () => {
    expect(
      timelineSelectionForKey(
        { key: 'i', repeat: true },
        { currentFrame: 120, totalFrames: 480, selection: { start: 10, end: 20 } },
      ),
    ).toEqual({ handled: false });
    expect(
      timelineSelectionForKey({ key: 'o', repeat: true }, { currentFrame: 120, totalFrames: 480 }),
    ).toEqual({ handled: false });
  });

  it('clears the selection on an empty timeline, like the player set-in and set-out', () => {
    const stale = { start: 10, end: 20 };
    expect(
      timelineSelectionForKey({ key: 'i' }, { currentFrame: 0, totalFrames: 0, selection: stale }),
    ).toEqual({
      handled: true,
      selection: undefined,
    });
    expect(
      timelineSelectionForKey({ key: 'o' }, { currentFrame: 0, totalFrames: 0, selection: stale }),
    ).toEqual({
      handled: true,
      selection: undefined,
    });
    // The player semantics being mirrored: set-in on an empty timeline
    // leaves no selection at all.
    const emptyState = createPlayerState({
      rate: { num: 30, den: 1 },
      totalFrames: 0,
      currentFrame: 0,
    });
    expect(playerReducer(emptyState, { type: 'setIn' }).selection).toBeUndefined();
    expect(playerReducer(emptyState, { type: 'setOut' }).selection).toBeUndefined();
  });

  it('matches the player set-in and set-out selection for the same playhead', () => {
    const rate = { num: 30, den: 1 } as const;
    const contexts = [
      { currentFrame: 120, selection: { start: 10, end: 20 } },
      { currentFrame: 15, selection: { start: 10, end: 20 } },
      { currentFrame: 5, selection: { start: 10, end: 20 } },
      { currentFrame: 240, selection: undefined },
    ];
    for (const context of contexts) {
      const state = createPlayerState({
        rate,
        totalFrames: TOTAL,
        currentFrame: context.currentFrame,
        selection: context.selection,
      });
      expect(timelineSelectionForKey({ key: 'i' }, { ...context, totalFrames: TOTAL })).toEqual({
        handled: true,
        selection: playerReducer(state, { type: 'setIn' }).selection,
      });
      expect(timelineSelectionForKey({ key: 'o' }, { ...context, totalFrames: TOTAL })).toEqual({
        handled: true,
        selection: playerReducer(state, { type: 'setOut' }).selection,
      });
    }
  });
});

describe('timeline message catalogues', () => {
  it('have the same keys in English and Persian, with no em or en dash', () => {
    expect(findMissingKeys(timelineEnglishMessages, timelinePersianMessages)).toEqual([]);
    for (const text of [
      ...Object.values(timelineEnglishMessages),
      ...Object.values(timelinePersianMessages),
    ]) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
    expect(translateTimeline('fa', 'timeline.lane.captions')).toBe('زیرنویس‌ها');
    expect(translateTimeline('en', 'timeline.noteSaveFailedTitle')).toBe('That did not work.');
    expect(translateTimeline('en', 'timeline.noteSaveFailedHint')).toBe(
      'Your note was not saved. Check the connection and try again.',
    );
    expect(translateTimeline('fa', 'timeline.noteSaveFailedTitle')).toBe('انجام نشد.');
    expect(translateTimeline('fa', 'timeline.noteSaveFailedHint')).toBe(
      'یادداشت شما ذخیره نشد. اتصال را بررسی کنید و دوباره تلاش کنید.',
    );
  });
});
