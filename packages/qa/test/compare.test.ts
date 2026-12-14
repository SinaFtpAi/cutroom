import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  COMPARE_MEMORY_MB,
  compareImages,
  compareVideoFrames,
  probeVideoComparison,
} from '../src/compare.js';
import type { CompareCommandRunner } from '../src/compare.js';
import { makeScratchDir, makeSolidPng, makeTestClip, removeScratchDirs } from './media-helpers.js';

/**
 * Tests for frame comparison (task P6.07): the port of Studio's
 * `compare_frames.py` (native pixel digests, exact PTS, format parity,
 * chroma-aligned crops, final-frame hold) and PSNR image comparison for
 * goldens.
 */

const scratchDirs: string[] = [];
let scratch = '';

/**
 * Builds one probe JSON document for a fake ffprobe reply.
 *
 * @param options - Format overrides.
 * @returns JSON text.
 */
function probeJson(
  options: {
    width?: number;
    height?: number;
    pixFmt?: string;
    duration?: string;
    rotation?: number;
    displayMatrix?: string;
    tags?: Record<string, string>;
  } = {},
): string {
  const sideData: Record<string, unknown>[] = [];
  if (options.rotation !== undefined) {
    sideData.push({ rotation: options.rotation });
  }
  if (options.displayMatrix !== undefined) {
    sideData.push({ displaymatrix: options.displayMatrix });
  }
  return JSON.stringify({
    streams: [
      {
        width: options.width ?? 160,
        height: options.height ?? 120,
        pix_fmt: options.pixFmt ?? 'yuv420p',
        sample_aspect_ratio: '1:1',
        color_range: 'tv',
        color_space: 'bt709',
        color_transfer: 'bt709',
        color_primaries: 'bt709',
        field_order: 'progressive',
        start_time: '0.000000',
        duration: options.duration ?? '0.333333',
        ...(sideData.length > 0 ? { side_data_list: sideData } : {}),
        ...(options.tags === undefined ? {} : { tags: options.tags }),
      },
    ],
    format: { duration: options.duration ?? '0.333333', start_time: '0.000000' },
  });
}

/**
 * Builds fake framehash output lines.
 *
 * @param digests - One digest per frame.
 * @param timeBase - Time base text.
 * @param ptsStart - First PTS tick.
 * @returns Framehash muxer stdout.
 */
function frameHashStdout(digests: readonly string[], timeBase = '1/30', ptsStart = 0): string {
  const lines = ['#format: frame checksums', '#version: 2', '#hash: SHA256', `#tb 0: ${timeBase}`];
  digests.forEach((digest, index) => {
    lines.push(`0, ${String(index)}, ${String(ptsStart + index)}, 1, 100, ${digest}`);
  });
  return lines.join('\n');
}

/**
 * Wraps a call expected to throw a CutroomError.
 *
 * @param action - Call expected to throw.
 * @returns The thrown CutroomError.
 */
async function expectCutroomError(
  action: Promise<unknown> | (() => unknown),
): Promise<CutroomError> {
  try {
    await (typeof action === 'function' ? action() : action);
  } catch (error) {
    if (error instanceof CutroomError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a CutroomError to be thrown');
}

let clipA = '';
let clipB = '';
let clipDifferentSize = '';
let redPng = '';
let bluePng = '';
let redCopyPng = '';

beforeAll(() => {
  scratch = makeScratchDir('compare');
  scratchDirs.push(scratch);
  clipA = makeTestClip(join(scratch, 'a.mp4'));
  clipB = makeTestClip(join(scratch, 'b.mp4'), { filter: 'hue=h=90' });
  clipDifferentSize = makeTestClip(join(scratch, 'small.mp4'), { width: 80, height: 60 });
  redPng = makeSolidPng(join(scratch, 'red.png'), 'red');
  redCopyPng = makeSolidPng(join(scratch, 'red-copy.png'), 'red');
  bluePng = makeSolidPng(join(scratch, 'blue.png'), 'blue');
}, 120_000);

afterAll(() => {
  removeScratchDirs(scratchDirs);
});

describe('probeVideoComparison', () => {
  it('reads format metadata and stream end from a real clip', async () => {
    const probe = await probeVideoComparison(clipA);
    expect(probe.format).toMatchObject({
      width: 160,
      height: 120,
      pixelFormat: 'yuv420p',
      sampleAspectRatio: '1:1',
      rotation: 0,
      displayMatrix: 'identity',
    });
    expect(probe.format.colorPrimaries).toBeTruthy();
    expect(probe.streamEnd).not.toBeNull();
  });

  it('throws CR-E3001 for a missing file', async () => {
    const error = await expectCutroomError(probeVideoComparison(join(scratch, 'missing.mp4')));
    expect(error.finding.code).toBe('CR-E3001');
  });

  it('normalises rotation, non-identity display matrix and legacy tags', async () => {
    const matrix = '65536,0,0;0,65536,0;0,0,1073741824';
    const rotationRunner: CompareCommandRunner = () =>
      Promise.resolve({
        stdout: probeJson({ rotation: -90, displayMatrix: matrix }),
        stderr: '',
      });
    const rotated = await probeVideoComparison(clipA, { runner: rotationRunner });
    expect(rotated.format.rotation).toBe(270);
    expect(rotated.format.displayMatrix).toBe('identity');

    const tagRunner: CompareCommandRunner = () =>
      Promise.resolve({
        stdout: probeJson({ tags: { rotate: '180' } }),
        stderr: '',
      });
    const tagged = await probeVideoComparison(clipA, { runner: tagRunner });
    expect(tagged.format.rotation).toBe(180);

    const nonIdentity = '00000000: 1 0 0\n00000000: 0 1 0\n00000000: 0 0 1073741824';
    const matrixRunner: CompareCommandRunner = () =>
      Promise.resolve({
        stdout: probeJson({ displayMatrix: nonIdentity }),
        stderr: '',
      });
    const matrixProbe = await probeVideoComparison(clipA, { runner: matrixRunner });
    expect(matrixProbe.format.displayMatrix).toBe('1,0,0;0,1,0;0,0,1073741824');
  });

  it('throws CR-E3002 for invalid or empty ffprobe output', async () => {
    const invalidJson = await expectCutroomError(
      probeVideoComparison(clipA, {
        runner: () => Promise.resolve({ stdout: 'not json', stderr: '' }),
      }),
    );
    expect(invalidJson.finding.code).toBe('CR-E3002');

    const noStream = await expectCutroomError(
      probeVideoComparison(clipA, {
        runner: () => Promise.resolve({ stdout: JSON.stringify({ streams: [] }), stderr: '' }),
      }),
    );
    expect(noStream.finding.code).toBe('CR-E3002');

    const noFormat = await expectCutroomError(
      probeVideoComparison(clipA, {
        runner: () =>
          Promise.resolve({
            stdout: JSON.stringify({ streams: [{ width: 160, height: 120 }] }),
            stderr: '',
          }),
      }),
    );
    expect(noFormat.finding.code).toBe('CR-E3002');
  });
});

describe('compareVideoFrames', () => {
  it('passes identical files on pixels and exact PTS', async () => {
    const result = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipA,
      startFrame: 2,
      frames: 3,
    });
    expect(result.ok).toBe(true);
    expect(result.mismatches).toBe(0);
    expect(result.startFrame).toBe(2);
    expect(result.frameCount).toBe(3);
    expect(result.frames.map((frame) => frame.index)).toEqual([2, 3, 4]);
    for (const frame of result.frames) {
      expect(frame.pixelsMatch).toBe(true);
      expect(frame.ptsMatch).toBe(true);
      expect(frame.baselinePts).toBe(frame.candidatePts);
    }
    expect(result.finalFrameHold.baseline).toContain('n/a (partial slice)');
  });

  it('reports pixel differences while PTS still matches', async () => {
    const result = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipB,
      frames: 2,
    });
    expect(result.ok).toBe(false);
    expect(result.mismatches).toBe(2);
    expect(result.frames.every((frame) => !frame.pixelsMatch && frame.ptsMatch)).toBe(true);
  });

  it('reports PTS differences from a fake framehash stream and full-end hold', async () => {
    const probe = probeJson({ duration: '0.1' });
    const runner: CompareCommandRunner = (command, args) => {
      if (command === 'ffprobe') {
        return Promise.resolve({ stdout: probe, stderr: '' });
      }
      const candidate = args.includes(clipB);
      return Promise.resolve({
        stdout: frameHashStdout(['aa', 'bb'], '1/30', candidate ? 1 : 0),
        stderr: '',
      });
    };
    const result = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipB,
      frames: 2,
      runner,
    });
    expect(result.ok).toBe(false);
    expect(result.frames[0]?.ptsMatch).toBe(false);
    expect(result.frames[0]?.baselinePts).toBe('0');
    expect(result.frames[0]?.candidatePts).toBe('1/30');
    expect(result.finalFrameHold.baseline).toContain('1/15s');
  });

  it('compares a chroma-aligned crop and refuses bad or misaligned crops', async () => {
    const cropped = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipA,
      frames: 1,
      crop: { x: 0, y: 0, width: 32, height: 32 },
    });
    expect(cropped.ok).toBe(true);

    const outside = await expectCutroomError(
      compareVideoFrames({
        baselinePath: clipA,
        candidatePath: clipA,
        frames: 1,
        crop: { x: 150, y: 0, width: 32, height: 32 },
      }),
    );
    expect(outside.finding.code).toBe('CR-E3002');

    const misaligned = await expectCutroomError(
      compareVideoFrames({
        baselinePath: clipA,
        candidatePath: clipA,
        frames: 1,
        crop: { x: 1, y: 0, width: 32, height: 32 },
      }),
    );
    expect(misaligned.finding.code).toBe('CR-E3002');
    expect(misaligned.finding.message).toContain('align');
  });

  it('refuses format differences and invalid ranges', async () => {
    const differing = await expectCutroomError(
      compareVideoFrames({
        baselinePath: clipA,
        candidatePath: clipDifferentSize,
        frames: 1,
      }),
    );
    expect(differing.finding.code).toBe('CR-E3002');
    expect(differing.finding.message).toContain('Video formats differ');

    const badStart = await expectCutroomError(
      compareVideoFrames({ baselinePath: clipA, candidatePath: clipA, startFrame: -1, frames: 1 }),
    );
    expect(badStart.finding.code).toBe('CR-E3002');

    const badCount = await expectCutroomError(
      compareVideoFrames({ baselinePath: clipA, candidatePath: clipA, frames: 0 }),
    );
    expect(badCount.finding.code).toBe('CR-E3002');

    const tooMany = await expectCutroomError(
      compareVideoFrames({ baselinePath: clipA, candidatePath: clipA, frames: 500 }),
    );
    expect(tooMany.finding.code).toBe('CR-E3002');
  });

  it('wraps command failures as CR-E3002 and keeps memory-limit errors', async () => {
    const failing: CompareCommandRunner = () => Promise.reject(new Error('ffprobe exploded'));
    const wrapped = await expectCutroomError(probeVideoComparison(clipA, { runner: failing }));
    expect(wrapped.finding.code).toBe('CR-E3002');

    const oom: CompareCommandRunner = () =>
      Promise.reject(
        new CutroomError({ code: 'CR-E9101', severity: 'error', message: 'oom', hint: 'raise' }),
      );
    const kept = await expectCutroomError(probeVideoComparison(clipA, { runner: oom }));
    expect(kept.finding.code).toBe('CR-E9101');
  });

  it('defaults the memory cap to COMPARE_MEMORY_MB', async () => {
    const runner: CompareCommandRunner = (_command, _args, options) => {
      expect(options.memoryMb).toBe(COMPARE_MEMORY_MB);
      return Promise.resolve({ stdout: probeJson(), stderr: '' });
    };
    await probeVideoComparison(clipA, { runner });
  });

  it('reports a missing framehash record as CR-E3002', async () => {
    writeFileSync(join(scratch, 'unused.txt'), 'x');
    const runner: CompareCommandRunner = (command) =>
      Promise.resolve({
        stdout: command === 'ffprobe' ? probeJson() : '#tb 0: 1/30\n0, 0, not-a-number, 1, 10, aa',
        stderr: '',
      });
    const error = await expectCutroomError(
      compareVideoFrames({ baselinePath: clipA, candidatePath: clipA, frames: 1, runner }),
    );
    expect(error.finding.code).toBe('CR-E3002');
  });
});

describe('compareImages', () => {
  it('reports Infinity for identical stills and passes any floor', async () => {
    const result = await compareImages({
      baselinePath: redPng,
      candidatePath: redCopyPng,
      minPsnrDb: 45,
    });
    expect(result.ok).toBe(true);
    expect(result.psnrDb).toBe(Number.POSITIVE_INFINITY);
  });

  it('measures finite PSNR for different stills and applies the floor', async () => {
    const strict = await compareImages({
      baselinePath: redPng,
      candidatePath: bluePng,
      minPsnrDb: 45,
    });
    expect(strict.ok).toBe(false);
    expect(Number.isFinite(strict.psnrDb)).toBe(true);
    expect(strict.psnrDb).toBeLessThan(45);

    const lenient = await compareImages({
      baselinePath: redPng,
      candidatePath: bluePng,
      minPsnrDb: strict.psnrDb - 1,
    });
    expect(lenient.ok).toBe(true);
  });

  it('refuses missing stills and bad thresholds', async () => {
    const missing = await expectCutroomError(
      compareImages({
        baselinePath: join(scratch, 'missing.png'),
        candidatePath: redPng,
        minPsnrDb: 45,
      }),
    );
    expect(missing.finding.code).toBe('CR-E3001');

    const badThreshold = await expectCutroomError(
      compareImages({ baselinePath: redPng, candidatePath: redPng, minPsnrDb: Number.NaN }),
    );
    expect(badThreshold.finding.code).toBe('CR-E3002');
  });

  it('throws CR-E3002 when ffmpeg produces no PSNR summary', async () => {
    const runner: CompareCommandRunner = () =>
      Promise.resolve({ stdout: '', stderr: 'no summary' });
    const error = await expectCutroomError(
      compareImages({ baselinePath: redPng, candidatePath: redPng, minPsnrDb: 45, runner }),
    );
    expect(error.finding.code).toBe('CR-E3002');
  });

  it('reads the last PSNR average from summary output', async () => {
    const runner: CompareCommandRunner = () =>
      Promise.resolve({ stdout: '', stderr: 'average:10 average:50.5' });
    const result = await compareImages({
      baselinePath: redPng,
      candidatePath: redPng,
      minPsnrDb: 45,
      runner,
    });
    expect(result.psnrDb).toBe(50.5);
    expect(result.ok).toBe(true);
  });
});

describe('compare parity with compare_frames.py (@real-ish local)', () => {
  const pythonTool = '/home/sina/projects/studio/system/studio/tools/compare_frames.py';
  it.skipIf(!existsSync(pythonTool))('matches the Python verdict on synthetic clips', async () => {
    const { spawnSync } = await import('node:child_process');
    const python = spawnSync('python3', [pythonTool, '--frames', '2', clipA, clipA], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(python.status).toBe(0);
    const result = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipA,
      frames: 2,
    });
    expect(result.ok).toBe(python.status === 0);
  });
});
