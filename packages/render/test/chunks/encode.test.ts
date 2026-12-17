import { CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { buildChunkEncodeArgs, seamFramesForChunks } from '../../src/chunks/encode.js';
import type { ChunkEncodeSettings } from '../../src/chunks/encode.js';

/**
 * Closed-GOP chunk encoder arguments (task P8.13, F-97): every chunk
 * starts with a forced IDR, carries no scene-cut or open-GOP
 * keyframes, drops audio, and stops on the exact frame count.
 */

const settings: ChunkEncodeSettings = {
  width: 1080,
  height: 1920,
  crf: 18,
  preset: 'veryfast',
  pixelFormat: 'yuv420p',
};

/**
 * Reads the value after one flag in an ffmpeg argument list.
 *
 * @param argv - Argument list.
 * @param flag - Flag to look for.
 * @returns The following argument, or undefined.
 */
function valueAfter(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv[index + 1];
}

describe('buildChunkEncodeArgs', () => {
  const argv = buildChunkEncodeArgs({
    inputPath: '/tmp/source.mp4',
    outputPath: '/tmp/chunk.mp4',
    range: { index: 1, startFrame: 60, endFrame: 90 },
    frameRate: { num: 30, den: 1 },
    settings,
  });

  it('seeks to the chunk start and encodes exactly the chunk frames', () => {
    expect(valueAfter(argv, '-ss')).toBe('2.000000');
    expect(valueAfter(argv, '-frames:v')).toBe('30');
    expect(valueAfter(argv, '-r')).toBe('30/1');
    expect(argv[argv.length - 1]).toBe('/tmp/chunk.mp4');
  });

  it('forces an IDR at frame 0 and disables every other keyframe', () => {
    expect(valueAfter(argv, '-force_key_frames')).toBe('expr:eq(n,0)');
    expect(valueAfter(argv, '-g')).toBe('30');
    expect(valueAfter(argv, '-keyint_min')).toBe('30');
    expect(valueAfter(argv, '-sc_threshold')).toBe('0');
    expect(valueAfter(argv, '-x264-params')).toBe('open-gop=0:scenecut=0');
  });

  it('keeps the chunk video-only and strips source metadata', () => {
    expect(argv).toContain('-an');
    expect(argv).not.toContain('0:a:0');
    expect(valueAfter(argv, '-map_metadata')).toBe('-1');
    expect(valueAfter(argv, '-map_chapters')).toBe('-1');
    expect(valueAfter(argv, '-c:v')).toBe('libx264');
    expect(valueAfter(argv, '-crf')).toBe('18');
    expect(valueAfter(argv, '-pix_fmt')).toBe('yuv420p');
  });

  it('scales the chunk to the profile canvas so a draft encode is never the source size', () => {
    // Finding 7: a draft profile over a final-size source must encode at
    // the profile size; the filter pins width and height explicitly.
    const draft = buildChunkEncodeArgs({
      inputPath: '/tmp/source.mp4',
      outputPath: '/tmp/chunk.mp4',
      range: { index: 0, startFrame: 0, endFrame: 30 },
      frameRate: { num: 30, den: 1 },
      settings: { ...settings, width: 540, height: 960 },
    });
    expect(valueAfter(draft, '-vf')).toContain('scale=540:960');
  });

  it('stamps the BT.709 delivery colour tags export QA checks', () => {
    // The spliced final must pass the export QA colour checks
    // (bt709 primaries/transfer/space, tv range): the media delivery
    // preset stamps them with setparams plus output colour flags, so
    // chunked encodes stamp the same pair or QA fails on every chunk.
    expect(valueAfter(argv, '-vf')).toContain(
      'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
    );
    expect(valueAfter(argv, '-color_primaries')).toBe('bt709');
    expect(valueAfter(argv, '-color_trc')).toBe('bt709');
    expect(valueAfter(argv, '-colorspace')).toBe('bt709');
    expect(valueAfter(argv, '-color_range')).toBe('tv');
    expect(valueAfter(argv, '-profile:v')).toBe('high');
  });

  it('caps a 4K chunk at two threads', () => {
    const fourK = buildChunkEncodeArgs({
      inputPath: '/tmp/source.mp4',
      outputPath: '/tmp/chunk.mp4',
      range: { index: 0, startFrame: 0, endFrame: 30 },
      frameRate: { num: 30, den: 1 },
      settings: { ...settings, width: 3840, height: 2160 },
    });
    expect(valueAfter(fourK, '-threads')).toBe('2');
    expect(valueAfter(argv, '-threads')).toBeUndefined();
  });

  it('converts a 29.97 start frame to microseconds', () => {
    const ntsc = buildChunkEncodeArgs({
      inputPath: '/tmp/source.mp4',
      outputPath: '/tmp/chunk.mp4',
      range: { index: 1, startFrame: 60, endFrame: 90 },
      frameRate: { num: 30000, den: 1001 },
      settings,
    });
    // 60 frames at 30000/1001 fps is 2.002 s.
    expect(valueAfter(ntsc, '-ss')).toBe('2.002000');
  });

  it('rejects an empty range, a negative start and malformed settings', () => {
    expect(() =>
      buildChunkEncodeArgs({
        inputPath: 'in',
        outputPath: 'out',
        range: { index: 0, startFrame: 10, endFrame: 10 },
        frameRate: { num: 30, den: 1 },
        settings,
      }),
    ).toThrow(CutwrightError);
    expect(() =>
      buildChunkEncodeArgs({
        inputPath: 'in',
        outputPath: 'out',
        range: { index: 0, startFrame: -1, endFrame: 10 },
        frameRate: { num: 30, den: 1 },
        settings,
      }),
    ).toThrow(CutwrightError);
    expect(() =>
      buildChunkEncodeArgs({
        inputPath: 'in',
        outputPath: 'out',
        range: { index: 0, startFrame: 0, endFrame: 10 },
        frameRate: { num: 30, den: 1 },
        settings: { ...settings, crf: 99 },
      }),
    ).toThrow(CutwrightError);
  });
});

describe('seamFramesForChunks', () => {
  it('lists both seam neighbours and clamps to the timeline', () => {
    expect(
      seamFramesForChunks(
        [
          { index: 0, startFrame: 0, endFrame: 60 },
          { index: 1, startFrame: 60, endFrame: 90 },
        ],
        90,
      ),
    ).toEqual([59, 60, 61]);
    expect(
      seamFramesForChunks(
        [
          { index: 0, startFrame: 0, endFrame: 89 },
          { index: 1, startFrame: 89, endFrame: 90 },
        ],
        90,
      ),
    ).toEqual([88, 89]);
  });
});
