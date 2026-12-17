/**
 * PSNR image comparison for browser-path golden stills.
 */
import { existsSync } from 'node:fs';

import {
  COMPARE_MEMORY_MB,
  compareFailure,
  defaultCompareRunner,
  runCompareCommand,
} from './shared.js';
import type { CompareImagesOptions, ImageCompareResult } from './shared.js';

/**
 * Measures the average PSNR in decibels between two same-size images and
 * judges it against a floor (45 dB for browser-path goldens per
 * `plan/testing.md` section 3). Identical pictures report `Infinity`.
 * Runs past 50 lines because input checks, FFmpeg invocation and summary
 * parsing share the same option and error context.
 *
 * @param options - Image paths, floor and optional runner/cap/signal.
 * @returns The measured PSNR and threshold verdict.
 * @throws {CutwrightError} CR-E3001 for a missing file; CR-E3002 when the
 *   images cannot be compared or FFmpeg reports no PSNR summary.
 */
export async function compareImages(options: CompareImagesOptions): Promise<ImageCompareResult> {
  if (!Number.isFinite(options.minPsnrDb)) {
    throw compareFailure(
      'CR-E3002',
      `Invalid PSNR threshold ${String(options.minPsnrDb)}: it must be a finite number.`,
      'Pass a finite decibel threshold such as 45.',
      { minPsnrDb: options.minPsnrDb },
    );
  }
  for (const filePath of [options.baselinePath, options.candidatePath]) {
    if (!existsSync(filePath)) {
      throw compareFailure(
        'CR-E3001',
        `Image file not found: ${filePath}.`,
        'Check the path and that the image file exists, then try again.',
        { path: filePath },
      );
    }
  }
  const runner = options.runner ?? defaultCompareRunner;
  const memoryMb = options.memoryMb ?? COMPARE_MEMORY_MB;
  const args = [
    '-nostdin',
    '-hide_banner',
    '-i',
    options.baselinePath,
    '-i',
    options.candidatePath,
    '-filter_complex',
    '[0:v][1:v]psnr',
    '-frames:v',
    '1',
    '-f',
    'null',
    '-',
  ];
  const output = await runCompareCommand(runner, 'ffmpeg', args, {
    memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    inputPath: options.baselinePath,
  });
  const summary = `${output.stdout}\n${output.stderr}`;
  let averageText: string | undefined;
  for (const match of summary.matchAll(/average:([0-9.]+|inf)/g)) {
    averageText = match[1];
  }
  if (averageText === undefined) {
    throw compareFailure(
      'CR-E3002',
      `ffmpeg psnr produced no summary for ${options.baselinePath} vs ${options.candidatePath}.`,
      'Check that both files are readable images of the same size, then try again.',
      {
        baselinePath: options.baselinePath,
        candidatePath: options.candidatePath,
        stderr: output.stderr.slice(-500),
      },
    );
  }
  const psnrDb = averageText === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(averageText);
  return {
    ok: psnrDb >= options.minPsnrDb,
    psnrDb,
    minPsnrDb: options.minPsnrDb,
    baselinePath: options.baselinePath,
    candidatePath: options.candidatePath,
  };
}
