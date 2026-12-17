import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Shared synthetic-media helpers for the P6.07 QA suites (stills,
 * contact sheets, frame compare): tiny clips built with the system
 * FFmpeg so tests exercise the real tool contracts without fixtures.
 */

/**
 * Creates a fresh scratch folder.
 *
 * @param label - Folder prefix for debugging.
 * @returns The folder path.
 */
export function makeScratchDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `cutwright-qa-${label}-`));
}

/**
 * Removes scratch folders created by a suite.
 *
 * @param directories - Folders to remove.
 */
export function removeScratchDirs(directories: string[]): void {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Runs FFmpeg for synthetic fixture generation, failing loudly.
 *
 * @param args - FFmpeg arguments without the executable.
 * @param label - Short label for failure messages.
 */
export function runFfmpeg(args: readonly string[], label: string): void {
  const result = spawnSync(
    'ffmpeg',
    ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args],
    {
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed generating ${label}: ${result.stderr}`);
  }
}

/**
 * Generates one small H.264 test-pattern clip.
 *
 * @param outputPath - File to write.
 * @param options - Size, rate, duration and optional filter.
 * @returns The output path.
 */
export function makeTestClip(
  outputPath: string,
  options: {
    width?: number;
    height?: number;
    rate?: number;
    duration?: number;
    filter?: string;
    source?: string;
  } = {},
): string {
  const width = options.width ?? 160;
  const height = options.height ?? 120;
  const rate = options.rate ?? 30;
  const duration = options.duration ?? 0.4;
  const source =
    options.source ??
    `testsrc2=size=${String(width)}x${String(height)}:rate=${String(rate)}:duration=${String(duration)}`;
  const args = ['-f', 'lavfi', '-i', source];
  if (options.filter !== undefined) {
    args.push('-vf', options.filter);
  }
  args.push(
    '-map',
    '0:v',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'veryfast',
    '-crf',
    '26',
    '-threads',
    '2',
    '-metadata',
    'creation_time=',
    outputPath,
  );
  runFfmpeg(args, outputPath);
  return outputPath;
}

/**
 * Generates one solid-colour PNG still.
 *
 * @param outputPath - PNG file to write.
 * @param colour - FFmpeg colour name or value.
 * @param width - Image width.
 * @param height - Image height.
 * @returns The output path.
 */
export function makeSolidPng(outputPath: string, colour: string, width = 64, height = 48): string {
  runFfmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      `color=c=${colour}:size=${String(width)}x${String(height)}`,
      '-frames:v',
      '1',
      outputPath,
    ],
    outputPath,
  );
  return outputPath;
}

/**
 * Reads a PNG's width and height from its IHDR chunk.
 *
 * @param pngPath - PNG file path.
 * @returns Width and height in pixels.
 */
export function pngSize(pngPath: string): { width: number; height: number } {
  const bytes = readFileSync(pngPath);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
