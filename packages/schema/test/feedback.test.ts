import { describe, expect, it } from 'vitest';

import {
  FEEDBACK_EVENT_KINDS,
  FEEDBACK_EVENT_OUTCOMES,
  FeedbackEventKindSchema,
  FeedbackEventOutcomeSchema,
  FeedbackEventRangeSchema,
  FeedbackEventSchema,
} from '../src/index.js';
import type { FeedbackEvent } from '../src/index.js';

/** A full valid feedback event (architecture section 11) for schema tests. */
const fullEvent: FeedbackEvent = {
  id: '11111111-2222-4333-8444-555555555555',
  edit: 'reels/demo',
  formatId: 'sina/reel',
  station: 'takes',
  kind: 'note',
  authorId: 'sina',
  range: { startFrame: 90, endFrame: 150 },
  topic: 'opening line',
  text: 'The first take reads clearer.',
  responseDiff: { lineId: 'L01', takeId: 'take-2' },
  outcome: 'pending',
  at: '2026-12-14T10:00:00.000Z',
  pushedAt: '2026-12-14T11:00:00.000Z',
};

/** A minimal valid feedback event: only the required fields are set. */
const minimalEvent: FeedbackEvent = {
  id: 'event-1',
  kind: 'approve',
  at: '2026-12-14T10:00:00.000Z',
};

describe('feedback event schema (P7.10, architecture section 11)', () => {
  it('lists the feedback event kinds of section 11', () => {
    expect(FEEDBACK_EVENT_KINDS).toEqual(['note', 'direct-change', 'redo', 'approve']);
    for (const kind of FEEDBACK_EVENT_KINDS) {
      expect(FeedbackEventKindSchema.safeParse(kind).success).toBe(true);
    }
    expect(FeedbackEventKindSchema.safeParse('shrug').success).toBe(false);
  });

  it('lists the feedback event outcomes of section 11', () => {
    expect(FEEDBACK_EVENT_OUTCOMES).toEqual(['approved-next', 'changed-again', 'pending']);
    for (const outcome of FEEDBACK_EVENT_OUTCOMES) {
      expect(FeedbackEventOutcomeSchema.safeParse(outcome).success).toBe(true);
    }
    expect(FeedbackEventOutcomeSchema.safeParse('oops').success).toBe(false);
  });

  it('parses a full event and a minimal event', () => {
    expect(FeedbackEventSchema.parse(fullEvent)).toEqual(fullEvent);
    expect(FeedbackEventSchema.parse(minimalEvent)).toEqual(minimalEvent);
  });

  it('accepts every non-note kind with no text, and a note with text', () => {
    for (const kind of FEEDBACK_EVENT_KINDS) {
      const event: FeedbackEvent =
        kind === 'note'
          ? { ...minimalEvent, kind, text: 'A note in words.' }
          : { ...minimalEvent, kind };
      expect(FeedbackEventSchema.safeParse(event).success).toBe(true);
    }
  });

  it('rejects a note with no text or with blank text', () => {
    const withoutText: Record<string, unknown> = { ...fullEvent };
    delete withoutText.text;
    expect(FeedbackEventSchema.safeParse(withoutText).success).toBe(false);
    expect(FeedbackEventSchema.safeParse({ ...fullEvent, text: '   ' }).success).toBe(false);
    expect(FeedbackEventSchema.safeParse({ ...fullEvent, text: '' }).success).toBe(false);
    expect(FeedbackEventSchema.safeParse({ ...minimalEvent, kind: 'note' }).success).toBe(false);
  });

  it('rejects whitespace-only text on any kind, even when text is optional', () => {
    for (const kind of FEEDBACK_EVENT_KINDS) {
      expect(FeedbackEventSchema.safeParse({ ...minimalEvent, kind, text: '  \t ' }).success).toBe(
        false,
      );
    }
  });

  it('rejects malformed events', () => {
    const baseNote: FeedbackEvent = { ...fullEvent };
    const badEvents: unknown[] = [
      { ...baseNote, id: '' },
      { ...baseNote, edit: '' },
      { ...baseNote, formatId: '' },
      { ...baseNote, station: '' },
      { ...baseNote, kind: 'shrug' },
      { ...baseNote, authorId: '' },
      { ...baseNote, topic: '' },
      { ...baseNote, responseDiff: [] },
      { ...baseNote, responseDiff: null },
      { ...baseNote, outcome: 'oops' },
      { ...baseNote, at: '' },
      { ...baseNote, pushedAt: '' },
      { ...baseNote, surprise: true },
      { ...baseNote, id: undefined },
      { ...baseNote, kind: undefined },
      { ...baseNote, at: undefined },
    ];
    for (const badEvent of badEvents) {
      expect(FeedbackEventSchema.safeParse(badEvent).success).toBe(false);
    }
  });

  it('parses a range with both ends and with either single end', () => {
    expect(FeedbackEventRangeSchema.parse({ startFrame: 90, endFrame: 150 })).toEqual({
      startFrame: 90,
      endFrame: 150,
    });
    expect(FeedbackEventRangeSchema.parse({ startFrame: 90 })).toEqual({ startFrame: 90 });
    expect(FeedbackEventRangeSchema.parse({ endFrame: 150 })).toEqual({ endFrame: 150 });
    expect(FeedbackEventRangeSchema.parse({ startFrame: 90, endFrame: 90 })).toEqual({
      startFrame: 90,
      endFrame: 90,
    });
    expect(FeedbackEventSchema.safeParse({ ...fullEvent, range: { startFrame: 90 } }).success).toBe(
      true,
    );
  });

  it('rejects an empty range, a reversed range, and bad frames', () => {
    const badRanges: unknown[] = [
      {},
      { startFrame: 200, endFrame: 100 },
      { startFrame: -1 },
      { endFrame: -1 },
      { startFrame: 1.5 },
      { endFrame: 1.5 },
      { startFrame: '90' },
      { startFrame: 90, surprise: true },
    ];
    for (const badRange of badRanges) {
      expect(FeedbackEventRangeSchema.safeParse(badRange).success).toBe(false);
      expect(FeedbackEventSchema.safeParse({ ...fullEvent, range: badRange }).success).toBe(false);
    }
  });
});
