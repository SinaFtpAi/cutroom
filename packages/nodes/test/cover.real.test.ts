import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CutroomError, FileLocks } from '@cutroom/core';
import { compareImages } from '@cutroom/qa';
import { describe, expect, it } from 'vitest';

import { CoverParamsSchema, createCoverNode } from '../src/cover.js';

/**
 * Real-world cover rebuild (task P6.07 done-when, `@real`): rebuilds
 * reel 15's cover from frame 60 of the variant A final with the
 * `covers/title` block and the reel's title text, then compares the
 * rebuilt 1080x1920 PNG with the stored `renders/cover.png` at a PSNR
 * floor so a layout regression fails loudly.
 */

const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
const reel15Final = join(reel15Dir, 'renders/reel-15-twenty-times-faster-A.mp4');
const storedCover = join(reel15Dir, 'renders/cover.png');
const outputDir = join(homedir(), '.cache/cutroom/real/cover');
const MIN_COVER_PSNR_DB = 14;

describe('reel 15 cover rebuild (@real)', () => {
  it.skipIf(!existsSync(reel15Final) || !existsSync(storedCover))(
    'rebuilds the cover from frame 60 with the cover block',
    async () => {
      mkdirSync(outputDir, { recursive: true });
      const scratch = mkdtempSync(join(outputDir, 'run-'));
      try {
        const tmpDir = join(scratch, 'tmp');
        const outDir = join(scratch, 'out');
        mkdirSync(tmpDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        const silent = (): void => undefined;
        const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
          Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
        const locks = new FileLocks();
        const heavy = await locks.acquireHeavy(new AbortController().signal);
        try {
          const node = createCoverNode();
          const params = CoverParamsSchema.parse({
            frame: 60,
            vars: {
              title_line1: 'بیست برابر سریع‌تر،',
              title_line2: 'همون سرور',
              highlight: 'بیست برابر',
              accent: '#34D399',
            },
            rendersDir: outputDir,
            fileName: 'reel15-cover.png',
          });
          let coverPath = '';
          try {
            const result = await node.execute({
              params,
              inputs: {
                video: {
                  key: 'video-key',
                  type: 'video',
                  path: reel15Final,
                  sha256: 'a'.repeat(64),
                  bytes: 1,
                  producedBy: { node: 'encode', kind: 'encode', kindVersion: '1', inputs: [] },
                },
              },
              tmpDir,
              outDir,
              rate: { num: 30, den: 1 },
              log: { debug: silent, info: silent, warn: silent, error: silent },
              signal: new AbortController().signal,
              findings: { add: silent },
              locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
            });
            coverPath = result.cover.path;
          } catch (error) {
            if (error instanceof CutroomError) {
              throw new Error(
                `cover rebuild failed: ${error.finding.code} ${error.finding.message}`,
              );
            }
            throw error;
          }
          const header = readFileSync(coverPath);
          expect(header.readUInt32BE(16)).toBe(1080);
          expect(header.readUInt32BE(20)).toBe(1920);
          const comparison = await compareImages({
            baselinePath: storedCover,
            candidatePath: join(outputDir, 'reel15-cover.png'),
            minPsnrDb: MIN_COVER_PSNR_DB,
          });
          expect(
            comparison.ok,
            `rebuilt reel 15 cover PSNR ${String(comparison.psnrDb)} dB vs stored cover`,
          ).toBe(true);
        } finally {
          await heavy.release();
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    600_000,
  );
});
