import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  STILLS_MEMORY_MB,
  buildStillExtractionArgs,
  captureStills,
  planStills,
} from '../src/stills.js';
import type { StillCommandRunner } from '../src/stills.js';
import { makeScratchDir, makeTestClip, removeScratchDirs } from './media-helpers.js';

/**
 * Tests for review stills (task P6.07, F-55): still planning at cuts
 * (f-1 and f), anchors, the 0.5 s interval and custom times, plus
 * memory-capped atomic PNG extraction.
 */

const scratchDirs: string[] = [];
let scratch = '';
let clip = '';

beforeAll(() => {
  scratch = makeScratchDir('stills');
  scratchDirs.push(scratch);
  clip = makeTestClip(join(scratch, 'clip.mp4'), { duration: 0.4 });
}, 120_000);

afterAll(() => {
  removeScratchDirs(scratchDirs);
});

/**
 * Wraps a call expected to throw a CutwrightError.
 *
 * @param action - Call expected to throw.
 * @returns The thrown CutwrightError.
 */
function expectCutwrightError(action: () => unknown): CutwrightError {
  try {
    action();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a CutwrightError to be thrown');
}

describe('planStills', () => {
  it('plans cuts at f-1 and f, anchors, the 0.5 s grid and custom times', () => {
    const planned = planStills({
      rate: { num: 30, den: 1 },
      durationFrames: 61,
      cuts: [30, { frame: 60, name: 'L03' }],
      anchors: [{ frame: 10, name: 'intro' }, 30],
      everySeconds: 0.5,
      custom: [{ seconds: 1 }, { frame: 7 }],
    });
    expect(planned.map((still) => still.frame)).toEqual([0, 7, 10, 15, 29, 30, 45, 59, 60]);
    const frame30 = planned.find((still) => still.frame === 30);
    expect(frame30?.seconds).toBe(1);
    expect(frame30?.labels).toEqual(
      expect.arrayContaining(['cut:30:at', 'anchor:30', 'every:0.5s', 'custom:1s']),
    );
    const frame29 = planned.find((still) => still.frame === 29);
    expect(frame29?.labels).toEqual(['cut:30:before']);
    const frame59 = planned.find((still) => still.frame === 59);
    expect(frame59?.labels).toEqual(['cut:L03:before']);
    const frame60 = planned.find((still) => still.frame === 60);
    expect(frame60?.labels).toEqual(expect.arrayContaining(['cut:L03:at', 'every:0.5s']));
    const frame0 = planned.find((still) => still.frame === 0);
    expect(frame0?.labels).toEqual(['every:0.5s']);
  });

  it('keeps a cut at frame 0 as the single at-cut still', () => {
    const planned = planStills({
      rate: { num: 30, den: 1 },
      durationFrames: 10,
      cuts: [0],
    });
    expect(planned).toEqual([{ frame: 0, seconds: 0, labels: ['cut:0:at'] }]);
  });

  it('returns an empty plan when no still source is given', () => {
    expect(planStills({ rate: { num: 30, den: 1 }, durationFrames: 10 })).toEqual([]);
  });

  it('refuses invalid durations, frames and intervals with CR-E1104', () => {
    const badDuration = expectCutwrightError(() =>
      planStills({ rate: { num: 30, den: 1 }, durationFrames: 0 }),
    );
    expect(badDuration.finding.code).toBe('CR-E1104');

    const badCut = expectCutwrightError(() =>
      planStills({ rate: { num: 30, den: 1 }, durationFrames: 10, cuts: [10] }),
    );
    expect(badCut.finding.code).toBe('CR-E1104');

    const badAnchor = expectCutwrightError(() =>
      planStills({ rate: { num: 30, den: 1 }, durationFrames: 10, anchors: [{ frame: -1 }] }),
    );
    expect(badAnchor.finding.code).toBe('CR-E1104');

    const zeroInterval = expectCutwrightError(() =>
      planStills({ rate: { num: 30, den: 1 }, durationFrames: 10, everySeconds: 0 }),
    );
    expect(zeroInterval.finding.code).toBe('CR-E1104');

    const tinyInterval = expectCutwrightError(() =>
      planStills({ rate: { num: 30, den: 1 }, durationFrames: 10, everySeconds: 0.001 }),
    );
    expect(tinyInterval.finding.code).toBe('CR-E1104');

    const negativeTime = expectCutwrightError(() =>
      planStills({ rate: { num: 30, den: 1 }, durationFrames: 10, custom: [{ seconds: -1 }] }),
    );
    expect(negativeTime.finding.code).toBe('CR-E1104');

    const pastEnd = expectCutwrightError(() =>
      planStills({ rate: { num: 30, den: 1 }, durationFrames: 10, custom: [{ seconds: 5 }] }),
    );
    expect(pastEnd.finding.code).toBe('CR-E1104');
  });
});

describe('buildStillExtractionArgs', () => {
  it('builds a single-frame select extraction without 4K caps', () => {
    const args = buildStillExtractionArgs({
      inputPath: '/in/final.mp4',
      outputPath: '/out/still-5.png',
      frame: 5,
      width: 1080,
      height: 1920,
    });
    expect(args).toContain('-i');
    expect(args[args.indexOf('-i') + 1]).toBe('/in/final.mp4');
    expect(args[args.indexOf('-vf') + 1]).toBe("select='eq(n\\,5)'");
    expect(args).toContain('-frames:v');
    expect(args.at(-1)).toBe('/out/still-5.png');
    expect(args.filter((arg) => arg === '-threads')).toHaveLength(0);
  });

  it('caps input and output threads for a 4K source', () => {
    const args = buildStillExtractionArgs({
      inputPath: '/in/4k.mp4',
      outputPath: '/out/still-0.png',
      frame: 0,
      width: 3840,
      height: 2160,
    });
    expect(args.filter((arg) => arg === '-threads')).toHaveLength(2);
  });
});

describe('captureStills', () => {
  it('extracts deduplicated sorted PNG stills atomically', async () => {
    const outDir = join(scratch, 'stills-out');
    const captured = await captureStills({
      inputPath: clip,
      outputDir: outDir,
      frames: [3, 1, 3],
    });
    expect(captured.map((still) => still.frame)).toEqual([1, 3]);
    expect(captured.map((still) => still.path)).toEqual([
      join(outDir, 'still-1.png'),
      join(outDir, 'still-3.png'),
    ]);
    expect(captured[0]?.seconds).toBeCloseTo(1 / 30, 6);
    for (const still of captured) {
      expect(existsSync(still.path)).toBe(true);
      expect(still.bytes).toBeGreaterThan(0);
      const header = readFileSync(still.path).subarray(0, 4);
      expect(header.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    }
    expect(readdirSync(outDir).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  it('returns no stills for an empty frame list', async () => {
    expect(
      await captureStills({
        inputPath: clip,
        outputDir: join(scratch, 'empty-out'),
        frames: [],
      }),
    ).toEqual([]);
  });

  it('refuses out-of-range frames with CR-E1104', async () => {
    let thrown: CutwrightError | undefined;
    try {
      await captureStills({ inputPath: clip, outputDir: join(scratch, 'bad-frame'), frames: [99] });
    } catch (error) {
      thrown = error instanceof CutwrightError ? error : undefined;
    }
    expect(thrown?.finding.code).toBe('CR-E1104');
  });

  it('wraps runner failures as CR-E3002 and leaves no partial output', async () => {
    const outDir = join(scratch, 'failing-out');
    const runner: StillCommandRunner = () => Promise.reject(new Error('ffmpeg exploded'));
    let thrown: CutwrightError | undefined;
    try {
      await captureStills({ inputPath: clip, outputDir: outDir, frames: [0], runner });
    } catch (error) {
      thrown = error instanceof CutwrightError ? error : undefined;
    }
    expect(thrown?.finding.code).toBe('CR-E3002');
    expect(existsSync(join(outDir, 'still-0.png'))).toBe(false);
    expect(readdirSync(outDir).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  it('keeps memory-cap kills as CR-E9101', async () => {
    const runner: StillCommandRunner = () =>
      Promise.reject(
        new CutwrightError({ code: 'CR-E9101', severity: 'error', message: 'oom', hint: 'raise' }),
      );
    let thrown: CutwrightError | undefined;
    try {
      await captureStills({
        inputPath: clip,
        outputDir: join(scratch, 'oom-out'),
        frames: [0],
        runner,
      });
    } catch (error) {
      thrown = error instanceof CutwrightError ? error : undefined;
    }
    expect(thrown?.finding.code).toBe('CR-E9101');
  });

  it('reports a failed output rename as CR-E4303', async () => {
    const outDir = join(scratch, 'rename-fail-out');
    // The fake runner succeeds without writing the temp file, so the
    // rename into the final name fails with a filesystem error.
    const runner: StillCommandRunner = () => Promise.resolve();
    let thrown: CutwrightError | undefined;
    try {
      await captureStills({ inputPath: clip, outputDir: outDir, frames: [0], runner });
    } catch (error) {
      thrown = error instanceof CutwrightError ? error : undefined;
    }
    expect(thrown?.finding.code).toBe('CR-E4303');
  });
});

describe('STILLS_MEMORY_MB', () => {
  it('stays under the 2 GB sheet/stills memory rule', () => {
    expect(STILLS_MEMORY_MB).toBeLessThanOrEqual(2048);
  });
});
