import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CutroomError } from '../../../core/src/index.js';
import { buildConcatList, buildSpliceArgs, renderChunked } from '../../src/chunks/splice.js';

/**
 * Argument and orchestration units for the chunk splice (task P8.13,
 * F-97): the ffconcat list escapes paths, the splice stream-copies the
 * picture and encodes the mixed audio once, and a chunked render
 * reports cache reuse without spawning ffmpeg when a test runner is
 * injected.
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

beforeAll(() => {
  scratchDirectory = mkdtempSync(join(tmpdir(), 'cutroom-splice-unit-'));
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

  it('refuses an empty list', () => {
    expect(() => buildConcatList({ chunkPaths: [] })).toThrow(RangeError);
  });
});

describe('buildSpliceArgs', () => {
  it('stream-copies the picture and encodes the audio once', () => {
    const argv = buildSpliceArgs({
      listPath: '/cache/list.ffconcat',
      audioPath: '/cache/mix.wav',
      outputPath: '/out/final.mp4',
    });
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

  it('encodes misses, reuses hits and writes the final output', async () => {
    const calls: string[][] = [];
    const options = {
      sourcePath: join(scratchDirectory, 'source.mp4'),
      audioPath: join(scratchDirectory, 'audio.wav'),
      outputPath: join(scratchDirectory, 'out', 'final.mp4'),
      cacheDirectory: join(scratchDirectory, 'cache'),
      profile: 'draft',
      settings,
      frameRate: { num: 30, den: 1 },
      frameCount: 90,
      layers,
      execute: recordingExecute(calls),
    } as const;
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
      sourcePath: join(scratchDirectory, 'source.mp4'),
      audioPath: join(scratchDirectory, 'audio.wav'),
      outputPath: join(scratchDirectory, 'failed', 'final.mp4'),
      cacheDirectory: join(scratchDirectory, 'failed-cache'),
      profile: 'final',
      settings,
      frameRate: { num: 30, den: 1 },
      frameCount: 90,
      layers,
      execute: () => Promise.reject(new Error('encoder exploded')),
    } as const;
    await expect(renderChunked(failureOptions)).rejects.toBeInstanceOf(CutroomError);
    expect(existsSync(failureOptions.outputPath)).toBe(false);
  });
});
