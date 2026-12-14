import { describe, expect, it } from 'vitest';

import {
  DRAFT_DEFAULT_ENCODE_PRESET,
  DRAFT_DEFAULT_HEIGHT_PX,
  FINAL_DEFAULT_ENCODE_PRESET,
  draftSizeForFormat,
  isRenderProfileName,
  mapTimelineMarksAtProfile,
  resolveRenderProfile,
} from '../src/profile.js';
import type { TimelineMark } from '../src/profile.js';

/**
 * Tests for the draft and final render profiles (task P8.08): the draft
 * profile renders at 720p proxy scale with a fast encode and no
 * night-quality engines, the final profile keeps the preset size and
 * encode, and both profiles share the same frame timing, so cut
 * points, caption in and out frames and cue frames are equal between
 * profiles (pixel positions scale, frames never do).
 */

const REEL_FORMAT = { width: 1080, height: 1920 };

describe('resolveRenderProfile', () => {
  it('resolves draft to 720p proxy scale with veryfast and no night-quality engines', () => {
    const profile = resolveRenderProfile('draft', REEL_FORMAT);
    expect(profile.name).toBe('draft');
    expect(profile.height).toBe(DRAFT_DEFAULT_HEIGHT_PX);
    // 1080 * 720/1920 = 405, rounded to the nearest even width for yuv420p.
    expect(profile.width).toBe(406);
    expect(profile.encodePreset).toBe(DRAFT_DEFAULT_ENCODE_PRESET);
    expect(profile.encodePreset).toBe('veryfast');
    expect(profile.useProxyScale).toBe(true);
    expect(profile.allowNightQualityEngines).toBe(false);
  });

  it('resolves final to the full preset size and encode with quality engines allowed', () => {
    const profile = resolveRenderProfile('final', REEL_FORMAT);
    expect(profile.name).toBe('final');
    expect(profile.width).toBe(1080);
    expect(profile.height).toBe(1920);
    expect(profile.encodePreset).toBe(FINAL_DEFAULT_ENCODE_PRESET);
    expect(profile.encodePreset).toBe('slow');
    expect(profile.useProxyScale).toBe(false);
    expect(profile.allowNightQualityEngines).toBe(true);
  });

  it('honours preset render overrides for height and encode presets', () => {
    const preset = {
      draft: { height: 540, encode: 'superfast' as const },
      final: { encode: 'medium' as const },
    };
    const draft = resolveRenderProfile('draft', REEL_FORMAT, preset);
    expect(draft.height).toBe(540);
    // 1080 * 540/1920 = 303.75, rounded to the nearest even width.
    expect(draft.width).toBe(304);
    expect(draft.encodePreset).toBe('superfast');

    const final = resolveRenderProfile('final', REEL_FORMAT, preset);
    expect(final.width).toBe(1080);
    expect(final.encodePreset).toBe('medium');
  });

  it('never upscales a format that is already at or below the draft height', () => {
    expect(draftSizeForFormat({ width: 640, height: 360 })).toEqual({ width: 640, height: 360 });
    expect(draftSizeForFormat({ width: 1066, height: 600 })).toEqual({ width: 1066, height: 600 });
    const profile = resolveRenderProfile('draft', { width: 640, height: 360 });
    expect(profile.width).toBe(640);
    expect(profile.height).toBe(360);
  });

  it('scales landscape formats by height like portrait ones', () => {
    expect(draftSizeForFormat({ width: 3840, height: 2160 })).toEqual({
      width: 1280,
      height: 720,
    });
  });

  it('recognises only the draft and final profile names', () => {
    expect(isRenderProfileName('draft')).toBe(true);
    expect(isRenderProfileName('final')).toBe(true);
    expect(isRenderProfileName('preview')).toBe(false);
    expect(isRenderProfileName('')).toBe(false);
    expect(isRenderProfileName(720)).toBe(false);
    expect(isRenderProfileName(undefined)).toBe(false);
  });
});

describe('mapTimelineMarksAtProfile', () => {
  const marks: TimelineMark[] = [
    { id: 'cut-L02', frame: 0, xPx: 540, yPx: 960 },
    { id: 'caption-in-L02', frame: 12, xPx: 100, yPx: 1700 },
    { id: 'caption-out-L02', frame: 108, xPx: 980, yPx: 1800 },
    { id: 'cue-counter', frame: 240, xPx: 540, yPx: 300 },
  ];

  it('keeps every frame identical between profiles while scaling pixel positions', () => {
    const draft = resolveRenderProfile('draft', REEL_FORMAT);
    const mapped = mapTimelineMarksAtProfile(marks, REEL_FORMAT, draft);
    expect(mapped.map((mark) => mark.frame)).toEqual(marks.map((mark) => mark.frame));
    expect(mapped.map((mark) => mark.id)).toEqual(marks.map((mark) => mark.id));
    // Centre of a 1080x1920 frame maps to the centre of the 406x720 draft.
    expect(mapped[0]).toEqual({ id: 'cut-L02', frame: 0, xPx: 203, yPx: 360 });
    for (const mark of mapped) {
      expect(mark.xPx).toBeLessThanOrEqual(draft.width);
      expect(mark.yPx).toBeLessThanOrEqual(draft.height);
    }
  });

  it('is the identity at final size', () => {
    const final = resolveRenderProfile('final', REEL_FORMAT);
    expect(mapTimelineMarksAtProfile(marks, REEL_FORMAT, final)).toEqual(marks);
  });
});
