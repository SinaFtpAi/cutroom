import { CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { planRenderChunks } from '../../src/chunks/plan.js';

/**
 * Behaviour of the F-97 chunk planner (task P8.13): about two second
 * chunks on frame boundaries, starts snapped to a nearby cut, and a
 * contiguous plan that covers the whole timeline exactly once.
 */

/** 30 fps, the synthetic reel's rate. */
const RATE_30 = { num: 30, den: 1 };

describe('planRenderChunks', () => {
  it('splits a 3 s reel into 2 s and 1 s chunks on frame boundaries', () => {
    const chunks = planRenderChunks({ frameCount: 90, frameRate: RATE_30 });
    expect(chunks).toEqual([
      { index: 0, startFrame: 0, endFrame: 60 },
      { index: 1, startFrame: 60, endFrame: 90 },
    ]);
  });

  it('snaps a chunk start to a cut inside the half-second window', () => {
    const chunks = planRenderChunks({
      frameCount: 120,
      frameRate: RATE_30,
      cutFrames: [58],
    });
    expect(chunks.map((chunk) => chunk.startFrame)).toEqual([0, 58]);
  });

  it('chooses the nearer cut and the earlier cut on a tie', () => {
    const nearer = planRenderChunks({
      frameCount: 150,
      frameRate: RATE_30,
      cutFrames: [67, 55],
    });
    expect(nearer[1]?.startFrame).toBe(55);

    const tie = planRenderChunks({
      frameCount: 150,
      frameRate: RATE_30,
      cutFrames: [56, 64],
    });
    expect(tie[1]?.startFrame).toBe(56);
  });

  it('leaves a cut farther than the snap window alone', () => {
    const chunks = planRenderChunks({
      frameCount: 120,
      frameRate: RATE_30,
      cutFrames: [40],
    });
    expect(chunks.map((chunk) => chunk.startFrame)).toEqual([0, 60]);
  });

  it('ignores cuts at frame 0, at the last frame and duplicates', () => {
    const chunks = planRenderChunks({
      frameCount: 120,
      frameRate: RATE_30,
      cutFrames: [0, 120, 59, 59, -4],
    });
    expect(chunks.map((chunk) => chunk.startFrame)).toEqual([0, 59]);
  });

  it('always covers every frame exactly once without overlap', () => {
    const chunks = planRenderChunks({
      frameCount: 257,
      frameRate: { num: 30000, den: 1001 },
      cutFrames: [61, 127, 188],
    });
    expect(chunks[0]?.startFrame).toBe(0);
    expect(chunks[chunks.length - 1]?.endFrame).toBe(257);
    for (let index = 1; index < chunks.length; index += 1) {
      expect(chunks[index]?.startFrame).toBe(chunks[index - 1]?.endFrame);
    }
    for (const chunk of chunks) {
      expect(chunk.endFrame).toBeGreaterThan(chunk.startFrame);
    }
  });

  it('keeps a very short timeline as one chunk', () => {
    expect(planRenderChunks({ frameCount: 7, frameRate: RATE_30 })).toEqual([
      { index: 0, startFrame: 0, endFrame: 7 },
    ]);
  });

  it('rejects a non-positive frame count or a malformed rate', () => {
    expect(() => planRenderChunks({ frameCount: 0, frameRate: RATE_30 })).toThrow(CutwrightError);
    expect(() => planRenderChunks({ frameCount: 10, frameRate: { num: 0, den: 1 } })).toThrow(
      CutwrightError,
    );
    expect(() => planRenderChunks({ frameCount: 10, frameRate: { num: 30.5, den: 1 } })).toThrow(
      CutwrightError,
    );
  });
});
