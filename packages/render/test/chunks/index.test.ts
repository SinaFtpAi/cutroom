import { describe, expect, it } from 'vitest';

import { planRenderChunks } from '../../src/index.js';

/**
 * The render package's public surface exports the chunk engine (task
 * P8.13, F-97), so callers outside the package never reach into a deep
 * file.
 */
describe('@cutwright/render chunk exports', () => {
  it('exports the chunk planner from the package index', () => {
    expect(planRenderChunks({ frameCount: 30, frameRate: { num: 30, den: 1 } })).toEqual([
      { index: 0, startFrame: 0, endFrame: 30 },
    ]);
  });
});
