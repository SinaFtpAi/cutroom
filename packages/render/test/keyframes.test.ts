import { describe, expect, it } from 'vitest';

import { CutwrightError } from '../../core/src/index.js';
import { holdRunsForKeyframes, keyframeForFrame, planFrontKeyframes } from '../src/keyframes.js';

/**
 * Front-layer keyframe optimisation (task P5.09 part b): the front
 * layer shows caption words, so its picture can only change on a
 * frame where a word starts or ends (or a front cue mounts or
 * unmounts). These tests pin the planner: unique change frames
 * inside the timeline, hold runs that tile it exactly, and the
 * frame-to-keyframe lookup the compositor holds frames by.
 */
describe('planFrontKeyframes', () => {
  it('collects unique word and cue change frames inside the timeline', () => {
    const keyframes = planFrontKeyframes({
      totalFrames: 300,
      words: [
        { startFrame: 210, endFrame: 225 },
        { startFrame: 225, endFrame: 240 },
        { startFrame: 210, endFrame: 225 },
      ],
      cueRanges: [{ startFrame: 200, endFrame: 290 }],
    });
    expect(keyframes).toEqual([0, 200, 210, 225, 240, 290]);
  });

  it('always includes frame 0 and clamps changes at the timeline end', () => {
    expect(
      planFrontKeyframes({
        totalFrames: 100,
        words: [{ startFrame: 90, endFrame: 100 }],
      }),
    ).toEqual([0, 90]);
    expect(planFrontKeyframes({ totalFrames: 60 })).toEqual([0]);
  });

  it('rejects a non-positive timeline and reversed word ranges', () => {
    expect(() => planFrontKeyframes({ totalFrames: 0 })).toThrow(CutwrightError);
    expect(() =>
      planFrontKeyframes({
        totalFrames: 100,
        words: [{ startFrame: 50, endFrame: 40 }],
      }),
    ).toThrow(CutwrightError);
    expect(() =>
      planFrontKeyframes({
        totalFrames: 100,
        words: [{ startFrame: -1, endFrame: 10 }],
      }),
    ).toThrow(CutwrightError);
    expect(() =>
      planFrontKeyframes({
        totalFrames: 100,
        words: [{ startFrame: 10.5, endFrame: 20 }],
      }),
    ).toThrow(CutwrightError);
  });
});

describe('holdRunsForKeyframes and keyframeForFrame', () => {
  it('tiles the timeline with hold runs ending at each next keyframe', () => {
    const runs = holdRunsForKeyframes([0, 30, 90], 120);
    expect(runs).toEqual([
      { keyframeFrame: 0, startFrame: 0, endFrame: 30 },
      { keyframeFrame: 30, startFrame: 30, endFrame: 90 },
      { keyframeFrame: 90, startFrame: 90, endFrame: 120 },
    ]);
    const covered = runs.reduce((sum, run) => sum + (run.endFrame - run.startFrame), 0);
    expect(covered).toBe(120);
  });

  it('holds each frame from the greatest keyframe at or before it', () => {
    const keyframes = [0, 30, 90];
    expect(keyframeForFrame(keyframes, 0)).toBe(0);
    expect(keyframeForFrame(keyframes, 29)).toBe(0);
    expect(keyframeForFrame(keyframes, 30)).toBe(30);
    expect(keyframeForFrame(keyframes, 89)).toBe(30);
    expect(keyframeForFrame(keyframes, 500)).toBe(90);
  });

  it('rejects empty, unsorted, or out-of-timeline keyframe plans', () => {
    expect(() => holdRunsForKeyframes([], 100)).toThrow(CutwrightError);
    expect(() => holdRunsForKeyframes([30, 0], 100)).toThrow(CutwrightError);
    expect(() => holdRunsForKeyframes([0, 0], 100)).toThrow(CutwrightError);
    expect(() => holdRunsForKeyframes([0, 100], 100)).toThrow(CutwrightError);
    expect(() => holdRunsForKeyframes([0], 0)).toThrow(CutwrightError);
    expect(() => keyframeForFrame([], 10)).toThrow(CutwrightError);
    expect(() => keyframeForFrame([10, 20], 5)).toThrow(CutwrightError);
  });
});
