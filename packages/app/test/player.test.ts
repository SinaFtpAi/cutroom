import { describe, expect, it } from 'vitest';

import { findMissingKeys } from '../src/i18n/messages.js';
import {
  playerEnglishMessages,
  playerPersianMessages,
  translatePlayer,
} from '../src/player/messages.js';
import {
  createPlayerState,
  frameLabel,
  playerRangeLabel,
  playerReducer,
  playerShortcutForKey,
  resolvePlaybackFrame,
  SAFE_ZONE_GUIDES,
  secondsLabel,
} from '../src/player/player.js';
import {
  clampFrame,
  frameToSeconds,
  normalizeFrameRange,
  parseEditRate,
  rangeFromSeconds,
  secondsToFrame,
} from '../src/player/rate.js';
import type { EditRate } from '../src/player/types.js';

/**
 * Frame-accurate player core (task P10.04): the edit rate is rational,
 * seconds exist only at the edges, and 4.0 to 8.0 seconds at 30 fps
 * stores frames 120 to 240 (end exclusive). These tests pin the rate
 * conversions, the selection, frame stepping, range playback and the
 * keyboard shortcuts before the React player renders them.
 */

const RATE_30: EditRate = { num: 30, den: 1 };
const RATE_NTSC: EditRate = { num: 30000, den: 1001 };

describe('edit rate parsing and conversions', () => {
  it('parses a rational rate at the boundary and refuses malformed rates', () => {
    expect(parseEditRate({ num: 30, den: 1 })).toEqual({ num: 30, den: 1 });
    expect(parseEditRate({ num: 30000, den: 1001 })).toEqual({ num: 30000, den: 1001 });
    expect(parseEditRate({ num: 0, den: 1 })).toBeUndefined();
    expect(parseEditRate({ num: 30 })).toBeUndefined();
    expect(parseEditRate({ num: 29.97, den: 1 })).toBeUndefined();
    expect(parseEditRate('30')).toBeUndefined();
    expect(parseEditRate(null)).toBeUndefined();
  });

  it('stores a 4.0 to 8.0 second selection as frames 120 to 240 at 30 fps', () => {
    expect(rangeFromSeconds(4.0, 8.0, RATE_30, 900)).toEqual({ start: 120, end: 240 });
    expect(secondsToFrame(4.0, RATE_30, 'floor')).toBe(120);
    expect(secondsToFrame(8.0, RATE_30, 'ceil')).toBe(240);
  });

  it('uses the exact NTSC rate instead of a rounded 29.97 float', () => {
    // 4 seconds at 30000/1001 is frame 119.88: floor 119, ceil 120.
    expect(secondsToFrame(4.0, RATE_NTSC, 'floor')).toBe(119);
    expect(rangeFromSeconds(4.0, 8.0, RATE_NTSC, 900)).toEqual({ start: 119, end: 240 });
    expect(frameToSeconds(119, RATE_NTSC)).toBeCloseTo(3.9703, 3);
  });

  it('round-trips an exact frame time without dropping a frame to float error', () => {
    const threeSeconds = frameToSeconds(90, RATE_30);
    expect(threeSeconds).toBe(3);
    expect(secondsToFrame(threeSeconds ?? -1, RATE_30, 'floor')).toBe(90);
  });

  it('refuses negative, NaN and infinite seconds and frames', () => {
    expect(secondsToFrame(-1, RATE_30, 'floor')).toBeUndefined();
    expect(secondsToFrame(Number.NaN, RATE_30, 'floor')).toBeUndefined();
    expect(secondsToFrame(Number.POSITIVE_INFINITY, RATE_30, 'floor')).toBeUndefined();
    expect(frameToSeconds(-1, RATE_30)).toBeUndefined();
    expect(frameToSeconds(1.5, RATE_30)).toBeUndefined();
  });

  it('clamps and normalizes frame ranges, dropping empty or out-of-timeline ones', () => {
    expect(clampFrame(9999, 900)).toBe(899);
    expect(clampFrame(-5, 900)).toBe(0);
    expect(clampFrame(12.9, 900)).toBe(12);
    expect(normalizeFrameRange(120.7, 240.2, 900)).toEqual({ start: 120, end: 240 });
    expect(normalizeFrameRange(240, 120, 900)).toBeUndefined();
    expect(normalizeFrameRange(900, 1200, 900)).toBeUndefined();
    expect(normalizeFrameRange(0, 1200, 900)).toEqual({ start: 0, end: 900 });
    expect(rangeFromSeconds(8.0, 4.0, RATE_30, 900)).toBeUndefined();
  });
});

describe('player state, stepping and range selection', () => {
  it('starts at frame 0 paused, and seeks and steps one frame at a time clamped to the timeline', () => {
    const initial = createPlayerState({ rate: RATE_30, totalFrames: 900 });
    expect(initial.currentFrame).toBe(0);
    expect(initial.playing).toBe(false);
    expect(initial.selection).toBeUndefined();

    const stepped = playerReducer(initial, { type: 'step', delta: 1 });
    expect(stepped.currentFrame).toBe(1);
    expect(playerReducer(stepped, { type: 'step', delta: -1 }).currentFrame).toBe(0);
    expect(playerReducer(stepped, { type: 'step', delta: -10 }).currentFrame).toBe(0);
    expect(playerReducer(initial, { type: 'seek', frame: 99999 }).currentFrame).toBe(899);
    expect(playerReducer(initial, { type: 'seek', frame: 120 }).currentFrame).toBe(120);
  });

  it('stepping pauses playback, because a stepped frame must stay still', () => {
    const playing = playerReducer(createPlayerState({ rate: RATE_30, totalFrames: 900 }), {
      type: 'play',
    });
    expect(playing.playing).toBe(true);
    const stepped = playerReducer(playing, { type: 'step', delta: 1 });
    expect(stepped.playing).toBe(false);
  });

  it('sets the range start and end from the current frame, widening past a crossed end', () => {
    let state = playerReducer(createPlayerState({ rate: RATE_30, totalFrames: 900 }), {
      type: 'seek',
      frame: 120,
    });
    state = playerReducer(state, { type: 'setIn' });
    expect(state.selection).toEqual({ start: 120, end: 121 });
    state = playerReducer(state, { type: 'seek', frame: 239 });
    state = playerReducer(state, { type: 'setOut' });
    expect(state.selection).toEqual({ start: 120, end: 240 });
    // Setting the start past the end widens the end by one frame, never inverts it.
    state = playerReducer(state, { type: 'seek', frame: 300 });
    state = playerReducer(state, { type: 'setIn' });
    expect(state.selection).toEqual({ start: 300, end: 301 });
    state = playerReducer(state, { type: 'clearSelection' });
    expect(state.selection).toBeUndefined();
  });

  it('clamps state when the timeline length changes', () => {
    let state = createPlayerState({
      rate: RATE_30,
      totalFrames: 900,
      currentFrame: 800,
      selection: { start: 120, end: 240 },
    });
    state = playerReducer(state, { type: 'setTotalFrames', totalFrames: 200 });
    expect(state.currentFrame).toBe(199);
    expect(state.selection).toEqual({ start: 120, end: 200 });
    state = playerReducer(state, { type: 'setTotalFrames', totalFrames: 100 });
    expect(state.currentFrame).toBe(99);
    expect(state.selection).toBeUndefined();
  });
});

describe('range playback', () => {
  it('loops back to the range start when loop is on and playback reaches the exclusive end', () => {
    const state = createPlayerState({
      rate: RATE_30,
      totalFrames: 900,
      currentFrame: 239,
      selection: { start: 120, end: 240 },
      loopSelection: true,
      playing: true,
    });
    expect(resolvePlaybackFrame(state, 240)).toEqual({ frame: 120, playing: true });
    expect(resolvePlaybackFrame(state, 200)).toEqual({ frame: 200, playing: true });
  });

  it('loops when the selection ends at the timeline end, where clamping hides arrival at the exclusive end', () => {
    // Arrival at frame 480 clamps to 479, so the plain end branch
    // never fires; the timeline-end selection must still loop.
    const looping = createPlayerState({
      rate: RATE_30,
      totalFrames: 480,
      currentFrame: 479,
      selection: { start: 120, end: 480 },
      loopSelection: true,
      playing: true,
    });
    expect(resolvePlaybackFrame(looping, 480)).toEqual({ frame: 120, playing: true });
    const stopping = createPlayerState({
      rate: RATE_30,
      totalFrames: 480,
      currentFrame: 479,
      selection: { start: 120, end: 480 },
      playing: true,
    });
    expect(resolvePlaybackFrame(stopping, 480)).toEqual({ frame: 479, playing: false });
  });

  it('stops on the last range frame when loop is off', () => {
    const state = createPlayerState({
      rate: RATE_30,
      totalFrames: 900,
      currentFrame: 239,
      selection: { start: 120, end: 240 },
      playing: true,
    });
    expect(resolvePlaybackFrame(state, 240)).toEqual({ frame: 239, playing: false });
  });

  it('stops on the last timeline frame and leaves paused playback alone', () => {
    const state = createPlayerState({
      rate: RATE_30,
      totalFrames: 900,
      currentFrame: 899,
      playing: true,
    });
    expect(resolvePlaybackFrame(state, 899)).toEqual({ frame: 899, playing: false });
    const paused = createPlayerState({ rate: RATE_30, totalFrames: 900, currentFrame: 899 });
    expect(resolvePlaybackFrame(paused, 899)).toEqual({ frame: 899, playing: false });
  });
});

describe('safe zones and labels', () => {
  it('declares action-safe and title-safe guides inside the frame', () => {
    expect(SAFE_ZONE_GUIDES).toEqual([
      { kind: 'action-safe', insetPercent: 3.5 },
      { kind: 'title-safe', insetPercent: 5 },
    ]);
  });

  it('labels frames and seconds in the language digits', () => {
    expect(frameLabel(120, 'en')).toBe('Frame 120');
    expect(frameLabel(120, 'fa')).toContain('۱۲۰');
    expect(playerRangeLabel({ start: 120, end: 240 }, 'en')).toBe('Frames 120 to 240');
    expect(secondsLabel(120, RATE_30, 'en')).toBe('4.000 s');
  });
});

describe('player message catalogues', () => {
  it('have the same keys in English and Persian, with no em or en dash', () => {
    expect(findMissingKeys(playerEnglishMessages, playerPersianMessages)).toEqual([]);
    for (const text of [
      ...Object.values(playerEnglishMessages),
      ...Object.values(playerPersianMessages),
    ]) {
      expect(text).not.toContain('—');
      expect(text).not.toContain('–');
    }
    expect(translatePlayer('fa', 'player.play')).toBe('پخش');
    expect(translatePlayer('en', 'player.rangeSecondsInvalid')).toBe(
      'Range start must be before range end.',
    );
    expect(translatePlayer('en', 'player.rangeSecondsInvalidHint')).toBe(
      'Enter both times in seconds.',
    );
    expect(translatePlayer('fa', 'player.rangeSecondsInvalid')).toBe(
      'آغاز بازه باید پیش از پایان بازه باشد.',
    );
    expect(translatePlayer('fa', 'player.rangeSecondsInvalidHint')).toBe(
      'هر دو زمان را بر حسب ثانیه وارد کنید.',
    );
  });
});

describe('player keyboard shortcuts', () => {
  it('maps space and arrow keys, with shift for ten frames, and I and O for the range', () => {
    expect(playerShortcutForKey({ key: ' ' })).toBe('togglePlay');
    expect(playerShortcutForKey({ key: 'ArrowRight' })).toBe('stepForward');
    expect(playerShortcutForKey({ key: 'ArrowLeft' })).toBe('stepBack');
    expect(playerShortcutForKey({ key: 'ArrowRight', shiftKey: true })).toBe('stepForwardLarge');
    expect(playerShortcutForKey({ key: 'ArrowLeft', shiftKey: true })).toBe('stepBackLarge');
    expect(playerShortcutForKey({ key: 'i' })).toBe('setIn');
    expect(playerShortcutForKey({ key: 'o' })).toBe('setOut');
  });

  it('never fires while typing in a field or with a modifier held', () => {
    expect(playerShortcutForKey({ key: ' ', targetIsField: true })).toBeUndefined();
    expect(playerShortcutForKey({ key: 'ArrowRight', targetIsField: true })).toBeUndefined();
    expect(playerShortcutForKey({ key: 'ArrowRight', ctrlKey: true })).toBeUndefined();
    expect(playerShortcutForKey({ key: 'ArrowRight', repeat: true })).toBeUndefined();
    expect(playerShortcutForKey({ key: 'x' })).toBeUndefined();
  });
});
