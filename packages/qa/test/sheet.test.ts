import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CONTACT_SHEET_MEMORY_MB,
  DEFAULT_SHEET_FONT_FILE,
  buildContactSheetArgs,
  renderContactSheet,
} from '../src/sheet.js';
import type { SheetCommandRunner } from '../src/sheet.js';
import { makeScratchDir, makeTestClip, pngSize, removeScratchDirs } from './media-helpers.js';

/**
 * Tests for contact sheets (task P6.07, F-55): frame-labelled sheet
 * layout, one-decoder streamed FFmpeg filter chain, memory cap and
 * atomic PNG output.
 */

const scratchDirs: string[] = [];
let scratch = '';
let clip = '';

beforeAll(() => {
  scratch = makeScratchDir('sheet');
  scratchDirs.push(scratch);
  clip = makeTestClip(join(scratch, 'clip.mp4'), { duration: 0.4 });
}, 120_000);

afterAll(() => {
  removeScratchDirs(scratchDirs);
});

/**
 * Reads one RGB pixel from a PNG or a selected video frame at absolute
 * coordinates, so sheet tests can prove the actual tile order.
 *
 * @param inputPath - PNG or video file accepted by FFmpeg.
 * @param x - Pixel column from the left.
 * @param y - Pixel row from the top.
 * @param frame - Optional zero-based decoded video frame to select first.
 * @returns Red, green and blue channel values.
 */
function readPixel(
  inputPath: string,
  x: number,
  y: number,
  frame?: number,
): [number, number, number] {
  const filters = [
    ...(frame === undefined ? [] : [`select=eq(n\\,${String(frame)})`]),
    // Convert first so a 1x1 crop on yuv420p is not rounded down to zero.
    'format=rgb24',
    `crop=1:1:${String(x)}:${String(y)}`,
  ].join(',');
  const result = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-vf',
      filters,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { timeout: 60_000 },
  );
  if (result.status !== 0) {
    throw new Error(`Could not sample a pixel from ${inputPath}: ${result.stderr.toString()}`);
  }
  return [result.stdout[0] ?? 0, result.stdout[1] ?? 0, result.stdout[2] ?? 0];
}

/**
 * Asserts two RGB triples are within the codec and colour-conversion
 * rounding tolerance.
 *
 * @param actual - Sampled RGB triple.
 * @param expected - Reference RGB triple.
 */
function expectColourClose(actual: readonly number[], expected: readonly number[]): void {
  for (let channel = 0; channel < 3; channel += 1) {
    expect(Math.abs((actual[channel] ?? 0) - (expected[channel] ?? 0))).toBeLessThanOrEqual(8);
  }
}

/**
 * Wraps a call expected to throw a CutwrightError.
 *
 * @param action - Async call expected to throw.
 * @returns The thrown CutwrightError.
 */
async function expectCutwrightError(action: Promise<unknown>): Promise<CutwrightError> {
  try {
    await action;
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a CutwrightError to be thrown');
}

describe('buildContactSheetArgs', () => {
  const baseOptions = {
    inputPath: '/in/final.mp4',
    outputPath: '/out/sheet.tmp.png',
    frames: [1, 4, 8],
    columns: 2,
    tileWidth: 80,
    tileHeight: 60,
    labelHeight: 24,
    labelFontSize: 14,
    padding: 8,
    margin: 8,
    backgroundColor: '0x111111',
    labelColor: 'white',
    fontFile: DEFAULT_SHEET_FONT_FILE,
    inputWidth: 160,
    inputHeight: 120,
  };

  it('builds one-input scale-label-select-tile FFmpeg arguments', () => {
    const args = buildContactSheetArgs(baseOptions);
    expect(args.filter((arg) => arg === '-i')).toHaveLength(1);
    expect(args[args.indexOf('-i') + 1]).toBe('/in/final.mp4');
    const filter = args[args.indexOf('-vf') + 1] ?? '';
    expect(filter).toContain('scale=80:60');
    expect(filter).toContain("text='f %{n}'");
    expect(filter).toContain("select='eq(n\\,1)+eq(n\\,4)+eq(n\\,8)'");
    expect(filter).toContain('tile=2x2:padding=8:margin=8');
    expect(args).toContain('-frames:v');
    expect(args.at(-1)).toBe('/out/sheet.tmp.png');
    expect(args.filter((arg) => arg === '-threads')).toHaveLength(0);
  });

  it('caps input and output threads for 4K sources', () => {
    const args = buildContactSheetArgs({
      ...baseOptions,
      inputWidth: 3840,
      inputHeight: 2160,
    });
    expect(args.filter((arg) => arg === '-threads')).toHaveLength(2);
  });
});

describe('renderContactSheet', () => {
  it('renders a labelled sheet with the expected grid canvas', async () => {
    const outputPath = join(scratch, 'sheet', 'reel15-sheet.png');
    const result = await renderContactSheet({
      inputPath: clip,
      outputPath,
      frames: [1, 4, 8],
      columns: 2,
      tileWidth: 80,
      tileHeight: 60,
      labelHeight: 24,
      labelFontSize: 14,
      padding: 8,
    });
    expect(result).toMatchObject({
      path: outputPath,
      frames: [1, 4, 8],
      columns: 2,
      rows: 2,
      tileWidth: 80,
      tileHeight: 60,
      labelHeight: 24,
      width: 184,
      height: 192,
      memoryMb: CONTACT_SHEET_MEMORY_MB,
    });
    expect(CONTACT_SHEET_MEMORY_MB).toBeLessThanOrEqual(2048);
    expect(existsSync(outputPath)).toBe(true);
    expect(pngSize(outputPath)).toEqual({ width: 184, height: 192 });
    expect(readdirSync(join(scratch, 'sheet')).filter((name) => name.includes('.tmp.'))).toEqual(
      [],
    );
  });

  it('derives tile height from the source aspect when omitted', async () => {
    const result = await renderContactSheet({
      inputPath: clip,
      outputPath: join(scratch, 'sheet', 'aspect.png'),
      frames: [0, 2],
      tileWidth: 80,
    });
    expect(result.tileHeight).toBe(60);
    expect(pngSize(result.path)).toEqual({ width: result.width, height: result.height });
  });

  it('drops duplicates, sorts frames ascending and burns that tile order', async () => {
    const result = await renderContactSheet({
      inputPath: clip,
      outputPath: join(scratch, 'sheet', 'dedupe.png'),
      frames: [2, 0, 2],
      columns: 2,
      tileWidth: 160,
      tileHeight: 120,
      labelHeight: 20,
      labelFontSize: 12,
      padding: 8,
      margin: 8,
    });
    expect(result.frames).toEqual([0, 2]);
    expect(result.rows).toBe(1);
    const firstTilePixel = readPixel(result.path, 8 + 80, 8 + 60);
    const secondTilePixel = readPixel(result.path, 8 + 160 + 8 + 80, 8 + 60);
    expectColourClose(firstTilePixel, readPixel(clip, 80, 60, 0));
    expectColourClose(secondTilePixel, readPixel(clip, 80, 60, 2));
  });

  it('refuses bad options, missing font and out-of-range frames', async () => {
    const empty = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'bad.png'),
        frames: [],
      }),
    );
    expect(empty.finding.code).toBe('CR-E1104');

    const badColumns = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'bad.png'),
        frames: [0],
        columns: 0,
      }),
    );
    expect(badColumns.finding.code).toBe('CR-E1104');

    const badPadding = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'bad.png'),
        frames: [0],
        padding: -1,
      }),
    );
    expect(badPadding.finding.code).toBe('CR-E1104');

    const badMemory = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'bad.png'),
        frames: [0],
        memoryMb: 0,
      }),
    );
    expect(badMemory.finding.code).toBe('CR-E1104');

    const missingFont = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'bad.png'),
        frames: [0],
        fontFile: join(scratch, 'missing.ttf'),
      }),
    );
    expect(missingFont.finding.code).toBe('CR-E8002');

    const pastEnd = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'bad.png'),
        frames: [500],
      }),
    );
    expect(pastEnd.finding.code).toBe('CR-E1104');

    const missingInput = await expectCutwrightError(
      renderContactSheet({
        inputPath: join(scratch, 'nope.mp4'),
        outputPath: join(scratch, 'bad.png'),
        frames: [0],
      }),
    );
    expect(missingInput.finding.code).toBe('CR-E3001');
  });

  it('wraps runner failures as CR-E3002 and keeps CR-E9101', async () => {
    const failing: SheetCommandRunner = () => Promise.reject(new Error('ffmpeg exploded'));
    const wrapped = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'sheet', 'fail.png'),
        frames: [0],
        runner: failing,
      }),
    );
    expect(wrapped.finding.code).toBe('CR-E3002');

    const oom: SheetCommandRunner = () =>
      Promise.reject(
        new CutwrightError({ code: 'CR-E9101', severity: 'error', message: 'oom', hint: 'raise' }),
      );
    const kept = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'sheet', 'oom.png'),
        frames: [0],
        runner: oom,
      }),
    );
    expect(kept.finding.code).toBe('CR-E9101');
  });

  it('rejects a non-PNG temp output and cleans it up', async () => {
    const fakeWrite: SheetCommandRunner = (_command, args) => {
      writeFileSync(args.at(-1) ?? '', 'not a png');
      return Promise.resolve();
    };
    const error = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'sheet', 'not-png.png'),
        frames: [1],
        runner: fakeWrite,
      }),
    );
    expect(error.finding.code).toBe('CR-E4303');
    expect(existsSync(join(scratch, 'sheet', 'not-png.png'))).toBe(false);
    expect(readdirSync(join(scratch, 'sheet')).filter((name) => name.includes('.tmp.'))).toEqual(
      [],
    );
  });

  it('reports an unreadable sheet header as CR-E4303', async () => {
    const noWrite: SheetCommandRunner = () => Promise.resolve();
    const error = await expectCutwrightError(
      renderContactSheet({
        inputPath: clip,
        outputPath: join(scratch, 'sheet', 'missing-temp.png'),
        frames: [1],
        runner: noWrite,
      }),
    );
    expect(error.finding.code).toBe('CR-E4303');
  });

  it('exports constants for the default font and layout', () => {
    expect(existsSync(DEFAULT_SHEET_FONT_FILE)).toBe(true);
    expect(readFileSync(DEFAULT_SHEET_FONT_FILE).length).toBeGreaterThan(0);
  });
});
