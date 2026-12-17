import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { FileLocks } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { CONTACT_SHEET_MEMORY_MB, renderContactSheet } from '../src/sheet.js';
import { pngSize } from './media-helpers.js';

/**
 * Real-world contact sheet check (task P6.07 done-when, `@real`): reel
 * 15's final renders to a labelled contact sheet under the 2 GB peak
 * RSS budget. The sheet runs under the node's 1 GB memory cap through
 * the capped media runner, so a passing render proves the decode and
 * tile pass stayed under the cap; the canvas size is verified from the
 * written PNG.
 */

const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
const reel15Final = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/renders/reel-15-twenty-times-faster-A.mp4',
);
const outputDir = join(homedir(), '.cache/cutwright/real/sheet');

describe('reel 15 contact sheet (@real)', () => {
  it.skipIf(!existsSync(reel15Final))(
    'renders under the 2 GB memory budget',
    async () => {
      mkdirSync(outputDir, { recursive: true });
      const outputPath = join(outputDir, 'reel15-sheet.png');
      const locks = new FileLocks();
      const handle = await locks.acquireHeavy(new AbortController().signal);
      try {
        const result = await renderContactSheet({
          inputPath: reel15Final,
          outputPath,
          frames: [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165],
          columns: 6,
        });
        expect(CONTACT_SHEET_MEMORY_MB).toBeLessThanOrEqual(2048);
        expect(result.memoryMb).toBeLessThanOrEqual(2048);
        expect(result.frames).toHaveLength(12);
        expect(pngSize(outputPath)).toEqual({ width: result.width, height: result.height });
      } finally {
        await handle.release();
      }
    },
    600_000,
  );
});
