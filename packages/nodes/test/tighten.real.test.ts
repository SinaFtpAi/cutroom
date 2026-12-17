import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { measureSilences, speechSpansFromSilences } from '@cutwright/media';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { planTightenedReel } from '../src/tighten.js';

/**
 * Real-world tightening check (task P4.04, `@real`): reel 15's stored
 * tightened voice (`edit/voice.wav`), its kit timeline
 * (`edit/timeline.json`, segments with `f0`/`f1`/`src_in`/shots) and
 * its reel-time words (`edit/words.json`) go through the real
 * planner against speech spans measured on that voice, and the plan
 * must keep every word with every gap inside the preset ranges.
 * This is the task's Done-when: "reel 15 cut keeps all words and its
 * gaps fall in range". The measurement runs in memory and the test
 * writes nothing; fixtures stay under `$CUTWRIGHT_FIXTURES`.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** The kit-tightened voice track of the shipped reel. */
const voicePath = join(reel15Dir, 'edit/voice.wav');
/** The kit timeline document written beside the voice. */
const timelinePath = join(reel15Dir, 'edit/timeline.json');
/** The reel-time words written beside the voice. */
const wordsPath = join(reel15Dir, 'edit/words.json');
/** Whether every reel-15 fixture is on this machine. */
const fixturesPresent = existsSync(voicePath) && existsSync(timelinePath) && existsSync(wordsPath);

/** One stored shot row of the kit timeline document. */
const StoredShotSchema = z.looseObject({
  f0: z.number().int().nonnegative(),
  f1: z.number().int().nonnegative(),
  layout: z.string().nullable().optional(),
  zoom: z.number().nullable().optional(),
});

/** One stored segment row of the kit timeline document. */
const StoredSegmentSchema = z.looseObject({
  id: z.string().min(1),
  f0: z.number().int().nonnegative(),
  f1: z.number().int().nonnegative(),
  speech_frames: z.number().int().nonnegative(),
  gap: z.number().int().nonnegative(),
  src_in: z.number().nonnegative(),
  shots: z.array(StoredShotSchema).default([]),
});

/** The stored kit timeline document (fps, frames, total, segments). */
const StoredTimelineSchema = z.looseObject({
  fps: z.number().positive(),
  frames: z.number().int().positive(),
  segments: z.array(StoredSegmentSchema).min(1),
});

/** One stored reel-time word row of `words.json`. */
const StoredWordSchema = z.looseObject({
  text: z.string().min(1),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  src: z.number().nonnegative(),
});

describe('tighten planner on reel 15 (@real)', () => {
  it.skipIf(!fixturesPresent)('keeps every word with gaps in the preset ranges', async () => {
    const storedTimeline = StoredTimelineSchema.parse(
      JSON.parse(readFileSync(timelinePath, 'utf8')) as unknown,
    );
    const storedWords = z
      .array(StoredWordSchema)
      .parse(JSON.parse(readFileSync(wordsPath, 'utf8')) as unknown);
    const rate = { num: Math.round(storedTimeline.fps), den: 1 };
    const silenceReport = await measureSilences(voicePath, {
      noiseDb: -40,
      minDurationSeconds: 0.12,
    });
    const speechSpans = speechSpansFromSilences(
      silenceReport.spans,
      storedTimeline.frames / rate.num,
    );
    const plan = planTightenedReel({
      rate,
      segments: storedTimeline.segments.map((segment, index) => {
        const previous = storedTimeline.segments[index - 1];
        return {
          id: segment.id,
          reelStartFrame: segment.f0,
          reelEndFrame: segment.f1,
          srcStartFrame: Math.round(segment.src_in * rate.num),
          srcInSeconds: segment.src_in,
          srcOutSeconds: segment.src_in + segment.speech_frames / rate.num,
          // The kit wrote 8-frame gaps at chapter breaks; anything
          // past the act maximum opens a chapter in this mapping.
          chapterBreakBefore: previous !== undefined && previous.gap >= 8,
          shots: segment.shots.map((shot) => ({
            startFrame: Math.round(segment.src_in * rate.num) + (shot.f0 - segment.f0),
            ...(shot.layout === null || shot.layout === undefined ? {} : { layout: shot.layout }),
            ...(shot.zoom === null || shot.zoom === undefined ? {} : { zoom: shot.zoom }),
          })),
        };
      }),
      words: storedWords.map((word) => ({
        text: word.text,
        startSeconds: word.start,
        endSeconds: word.end,
        srcSeconds: word.src,
      })),
      speechSpans,
      gapFrames: { minFrames: 4, maxFrames: 5 },
      chapterGapFrames: { minFrames: 9, maxFrames: 12 },
    });
    // Word count in equals word count out, texts in spoken order.
    expect(plan.words).toHaveLength(storedWords.length);
    expect(plan.words.map((word) => word.text)).toEqual(storedWords.map((word) => word.text));
    // Every realised gap falls inside its preset range.
    for (const gap of plan.gaps) {
      if (gap.kind === 'chapter') {
        expect(gap.frames).toBeGreaterThanOrEqual(9);
        expect(gap.frames).toBeLessThanOrEqual(12);
      } else {
        expect(gap.frames).toBeGreaterThanOrEqual(4);
        expect(gap.frames).toBeLessThanOrEqual(5);
      }
    }
    expect(plan.segments).toHaveLength(storedTimeline.segments.length);
    expect(plan.frames).toBeGreaterThan(0);
  });
});
