import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildConcatList, buildSpliceArgs, renderChunked } from '../../src/chunks/splice.js';

/**
 * Argument and orchestration units for the chunk splice (task P8.13,
 * F-97): the ffconcat list escapes paths, the splice stream-copies the
 * picture and bounds the audio at the exact timeline, bad input throws
 * a registered finding, and a chunked render reports cache reuse
 * without spawning ffmpeg when a test runner is injected.
 */

/** Scratch directory for this suite. */
let scratchDirectory = '';
/** Fake per-frame hashes for the caption layer. */
const layers = {
  captions: Array.from({ length: 90 }, (_unused, frame) =>
    createHash('sha256')
      .update(`frame-${String(frame)}`)
      .digest('hex'),
  ),
};
/** Encoder settings shared by the orchestration tests. */
const settings = {
  width: 360,
  height: 640,
  crf: 18,
  preset: 'veryfast',
  pixelFormat: 'yuv420p',
} as const;
/** Tool versions every chunk key folds in. */
const tools = { ffmpeg: '6.1.1', x264: 'core 164 r3107' } as const;

beforeAll(() => {
  scratchDirectory = mkdtempSync(join(tmpdir(), 'cutwright-splice-unit-'));
});

afterAll(() => {
  rmSync(scratchDirectory, { recursive: true, force: true });
});

describe('buildConcatList', () => {
  it('writes the ffconcat header and one quoted file line per chunk', () => {
    expect(buildConcatList({ chunkPaths: ['/a/one.mp4', '/a/two.mp4'] })).toBe(
      "ffconcat version 1.0\nfile '/a/one.mp4'\nfile '/a/two.mp4'\n",
    );
  });

  it('escapes a single quote inside a path', () => {
    expect(buildConcatList({ chunkPaths: ["/a/o'brien.mp4"] })).toContain(
      "file '/a/o'\\''brien.mp4'",
    );
  });

  it('refuses an empty list with a registered finding', () => {
    expect(() => buildConcatList({ chunkPaths: [] })).toThrow(CutwrightError);
    try {
      buildConcatList({ chunkPaths: [] });
    } catch (error) {
      expect((error as CutwrightError).finding.code).toBe('CR-E4102');
    }
  });
});

describe('buildSpliceArgs', () => {
  const argv = buildSpliceArgs({
    listPath: '/cache/list.ffconcat',
    audioPath: '/cache/mix.wav',
    outputPath: '/out/final.mp4',
    durationSeconds: 3,
  });

  it('stream-copies the picture and encodes the audio once', () => {
    expect(argv).toContain('concat');
    expect(argv[argv.indexOf('-safe') + 1]).toBe('0');
    expect(argv[argv.indexOf('-c:v') + 1]).toBe('copy');
    expect(argv[argv.indexOf('-c:a') + 1]).toBe('aac');
    expect(argv[argv.indexOf('-b:a') + 1]).toBe('320k');
    expect(argv[argv.indexOf('-ar') + 1]).toBe('48000');
    expect(argv[argv.indexOf('-ac') + 1]).toBe('2');
    expect(argv[argv.indexOf('-movflags') + 1]).toBe('+faststart');
    expect(argv[argv.length - 1]).toBe('/out/final.mp4');
  });

  it('bounds the audio at the timeline instead of truncating with -shortest', () => {
    // Finding 8: `-shortest` let a short mix cut the copied picture.
    expect(argv).not.toContain('-shortest');
    expect(argv[argv.indexOf('-af') + 1]).toBe('apad');
    expect(argv[argv.indexOf('-t') + 1]).toBe('3.000000');
  });

  it('refuses a non-positive timeline duration', () => {
    expect(() =>
      buildSpliceArgs({
        listPath: '/cache/list.ffconcat',
        audioPath: '/cache/mix.wav',
        outputPath: '/out/final.mp4',
        durationSeconds: 0,
      }),
    ).toThrow(CutwrightError);
  });
});

describe('renderChunked orchestration', () => {
  /**
   * Fake ffmpeg that records the argument lists and creates the output
   * file each command names, so cache and report logic run without a
   * real encode.
   */
  function recordingExecute(calls: string[][]): (argv: readonly string[]) => Promise<void> {
    return (argv) => {
      calls.push([...argv]);
      const outputPath = argv[argv.length - 1];
      if (outputPath !== undefined) {
        writeFileSync(outputPath, 'fake media');
      }
      return Promise.resolve();
    };
  }

  /**
   * Base options every orchestration case shares. Built per test so the
   * scratch directory from `beforeAll` is already set.
   *
   * @returns Fresh options pointing into the suite scratch directory.
   */
  function baseOptions(): {
    sourcePath: string;
    audioPath: string;
    outputPath: string;
    cacheDirectory: string;
    profile: string;
    settings: typeof settings;
    frameRate: { num: number; den: number };
    frameCount: number;
    layers: typeof layers;
    tools: typeof tools;
    memoryMb: number;
  } {
    return {
      sourcePath: join(scratchDirectory, 'source.mp4'),
      audioPath: join(scratchDirectory, 'audio.wav'),
      outputPath: join(scratchDirectory, 'out', 'final.mp4'),
      cacheDirectory: join(scratchDirectory, 'cache'),
      profile: 'draft',
      settings,
      frameRate: { num: 30, den: 1 },
      frameCount: 90,
      layers,
      tools,
      memoryMb: 2048,
    };
  }

  it('encodes misses, reuses hits and writes the final output', async () => {
    const calls: string[][] = [];
    const options = {
      ...baseOptions(),
      execute: recordingExecute(calls),
      verify: () => Promise.resolve(),
    };
    const first = await renderChunked(options);
    expect(first.rebuiltChunks).toEqual([0, 1]);
    expect(existsSync(options.outputPath)).toBe(true);
    // Two chunk encodes and one splice.
    expect(calls).toHaveLength(3);

    const second = await renderChunked(options);
    expect(second.rebuiltChunks).toEqual([]);
    expect(second.reusedChunks).toEqual([0, 1]);
    // Only the splice runs on a fully warm cache.
    expect(calls).toHaveLength(4);
  });

  it('removes the staging file and the final path when an encode fails', async () => {
    const failureOptions = {
      ...baseOptions(),
      outputPath: join(scratchDirectory, 'failed', 'final.mp4'),
      cacheDirectory: join(scratchDirectory, 'failed-cache'),
      profile: 'final',
      execute: () => Promise.reject(new Error('encoder exploded')),
    };
    await expect(renderChunked(failureOptions)).rejects.toBeInstanceOf(CutwrightError);
    expect(existsSync(failureOptions.outputPath)).toBe(false);
  });

  it('requires a memory cap before it spawns anything', async () => {
    // Finding 6: no chunk process may run uncapped (constitution C9).
    const uncapped = { ...baseOptions(), memoryMb: 0 };
    await expect(renderChunked(uncapped)).rejects.toMatchObject({ finding: { code: 'CR-E4102' } });
  });

  it('refuses an already-aborted run with CR-E4306 without spawning', async () => {
    // Finding 3: an abort is not a frame count mismatch.
    const controller = new AbortController();
    controller.abort();
    const calls: string[][] = [];
    await expect(
      renderChunked({
        ...baseOptions(),
        signal: controller.signal,
        execute: recordingExecute(calls),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E4306' } });
    expect(calls).toHaveLength(0);
  });

  it('maps an abort during an encode to CR-E4306', async () => {
    const controller = new AbortController();
    await expect(
      renderChunked({
        ...baseOptions(),
        signal: controller.signal,
        execute: () => {
          controller.abort();
          return Promise.reject(new Error('killed'));
        },
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E4306' } });
  });

  it('reports a failed ffmpeg as CR-E2001, never as a frame count mismatch', async () => {
    // Finding 3: CR-E3101 means a probed count mismatch, so a process
    // failure must keep the media runner's CR-E2001 code.
    await expect(
      renderChunked({
        ...baseOptions(),
        sourcePath: join(scratchDirectory, 'missing-source.mp4'),
        outputPath: join(scratchDirectory, 'missing', 'final.mp4'),
        cacheDirectory: join(scratchDirectory, 'missing-cache'),
        profile: 'final',
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E2001' } });
  });
});
