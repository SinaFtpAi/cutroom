import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildEncodeArgs, encodeMedia, isFourKInput } from '../src/encode.js';
import type { EncodeOptions } from '../src/encode.js';
import { probeMedia } from '../src/probe.js';

/**
 * Tests for task P2.04 (ffmpeg encode presets and frame-exact rules).
 *
 * Pure builder tests pin the exact ffmpeg arguments of every preset
 * (`master`, `delivery`, `alpha`, `intermediate-pcm`), the universal
 * `-frames:v N` plus matching `-t` pair, and the 4K `-threads 2` rule.
 * Integration tests encode synthetic clips generated here and prove the
 * behaviour end to end: counted frames are exact, a frame-count mismatch
 * throws `CR-E3101` and leaves no output behind, delivery strips GPS
 * metadata and writes `moov` before `mdat`, and VP9 alpha keeps its
 * alpha plane (read back through the libvpx decoder, because ffmpeg's
 * native VP9 decoder hides the alpha plane behind `yuv420p`).
 */

const RATE_30: Rate = { num: 30, den: 1 };
const RATE_NTSC_29_97: Rate = { num: 30000, den: 1001 };

/** GPS-ish values planted in the AV input; delivery output must not keep them. */
const GPS_MARKER = '35.6892';
const TITLE_MARKER = 'secret-title';

/**
 * Reads the finding code out of a thrown `CutwrightError`.
 *
 * @param error - Value caught from encode code.
 * @returns The finding code, or a description of why none was found.
 */
function findingCodeOf(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('finding' in error)) {
    return `no finding on: ${String(error)}`;
  }
  const findingValue: unknown = error.finding;
  if (typeof findingValue !== 'object' || findingValue === null || !('code' in findingValue)) {
    return 'finding without a code';
  }
  const codeValue: unknown = findingValue.code;
  return typeof codeValue === 'string' ? codeValue : 'finding code is not a string';
}

/**
 * Awaits a promise expected to reject and returns its finding code.
 *
 * @param promise - Promise under test.
 * @returns The thrown finding code.
 */
async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return findingCodeOf(error);
  }
  throw new Error('expected the promise to reject, but it resolved');
}

/**
 * Tests whether an argument list contains two neighbouring entries.
 *
 * @param args - ffmpeg arguments to search.
 * @param first - First entry of the pair.
 * @param second - Entry that must directly follow the first.
 * @returns True when the pair occurs adjacently.
 */
function hasPair(args: readonly string[], first: string, second: string): boolean {
  return args.some((arg, index) => arg === first && args[index + 1] === second);
}

/**
 * Outcome of one finished child process, captured for assertion messages.
 */
interface ProcessTextResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs a command to completion collecting text output, so failures can
 * show the tool's own stderr tail.
 *
 * @param command - Program name, for example `ffprobe`.
 * @param args - Argument list (never a shell string).
 * @returns Exit code and captured stdout/stderr text.
 */
function runTextProcess(command: string, args: readonly string[]): Promise<ProcessTextResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on('error', rejectRun);
    child.on('close', (code: number | null) => {
      resolveRun({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

/**
 * Runs a command whose stdout is binary (raw RGBA frames).
 *
 * @param command - Program name, for example `ffmpeg`.
 * @param args - Argument list (never a shell string).
 * @returns Exit code and captured stdout bytes.
 */
function runBinaryProcess(
  command: string,
  args: readonly string[],
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on('error', rejectRun);
    child.on('close', (code: number | null) => {
      resolveRun({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

/**
 * Counts decoded video frames with ffprobe's counted-frames entry: an
 * exact count independent of the header-derived count in `probeMedia`.
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
async function countVideoFrames(path: string): Promise<number> {
  const result = await runTextProcess('ffprobe', [
    '-v',
    'error',
    '-count_frames',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=nb_read_frames',
    '-of',
    'csv=p=0',
    path,
  ]);
  expect(result.code, `ffprobe failed: ${result.stderr.slice(-1000)}`).toBe(0);
  return Number.parseInt(result.stdout.trim(), 10);
}

/**
 * Runs one synthetic-media generation command, failing the suite setup
 * with ffmpeg's stderr when it does not succeed.
 *
 * @param args - ffmpeg arguments (never a shell string).
 * @param label - Short name for the generated clip, in failure messages.
 */
function generateClip(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { timeout: 120_000 });
  expect(run.status, `${label} generation failed: ${String(run.stderr)}`).toBe(0);
}

describe('buildEncodeArgs preset arguments', () => {
  const base = {
    inputPath: '/media/in.mp4',
    outputPath: '/media/out.mp4',
    frameCount: toFrame(45),
    inputWidth: 320,
    inputHeight: 240,
  };

  it('master: libx264 crf 12, yuv420p, GOP of one second, frames plus matching -t', () => {
    const args = buildEncodeArgs({
      ...base,
      preset: 'master',
      frameRate: RATE_30,
      hasVideo: true,
      hasAudio: false,
    });
    expect(hasPair(args, '-c:v', 'libx264')).toBe(true);
    expect(hasPair(args, '-crf', '12')).toBe(true);
    expect(hasPair(args, '-pix_fmt', 'yuv420p')).toBe(true);
    expect(hasPair(args, '-g', '30')).toBe(true);
    expect(hasPair(args, '-frames:v', '45')).toBe(true);
    expect(hasPair(args, '-t', '1.500000')).toBe(true);
    expect(hasPair(args, '-r', '30/1')).toBe(true);
    expect(hasPair(args, '-map_metadata', '-1')).toBe(true);
    expect(hasPair(args, '-map', '0:v:0')).toBe(true);
    expect(args).not.toContain('-threads');
  });

  it('master GOP follows the rate: NTSC 29.97 still gets a 30-frame GOP and a 3.003 s -t', () => {
    const args = buildEncodeArgs({
      ...base,
      preset: 'master',
      frameCount: toFrame(90),
      frameRate: RATE_NTSC_29_97,
      hasVideo: true,
      hasAudio: false,
    });
    expect(hasPair(args, '-g', '30')).toBe(true);
    expect(hasPair(args, '-frames:v', '90')).toBe(true);
    expect(hasPair(args, '-t', '3.003000')).toBe(true);
  });

  it('delivery: x264 crf 18 high profile, BT.709 tags, faststart, AAC 320k fast 48 kHz stereo, metadata stripped', () => {
    const args = buildEncodeArgs({
      ...base,
      preset: 'delivery',
      frameRate: RATE_30,
      hasVideo: true,
      hasAudio: true,
    });
    expect(hasPair(args, '-c:v', 'libx264')).toBe(true);
    expect(hasPair(args, '-profile:v', 'high')).toBe(true);
    expect(hasPair(args, '-crf', '18')).toBe(true);
    expect(hasPair(args, '-color_primaries', 'bt709')).toBe(true);
    expect(hasPair(args, '-color_trc', 'bt709')).toBe(true);
    expect(hasPair(args, '-colorspace', 'bt709')).toBe(true);
    expect(hasPair(args, '-color_range', 'tv')).toBe(true);
    expect(
      hasPair(
        args,
        '-vf',
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
      ),
    ).toBe(true);
    expect(hasPair(args, '-movflags', '+faststart')).toBe(true);
    expect(hasPair(args, '-c:a', 'aac')).toBe(true);
    expect(hasPair(args, '-b:a', '320k')).toBe(true);
    expect(hasPair(args, '-aac_coder', 'fast')).toBe(true);
    expect(hasPair(args, '-ar', '48000')).toBe(true);
    expect(hasPair(args, '-ac', '2')).toBe(true);
    expect(hasPair(args, '-map_metadata', '-1')).toBe(true);
    expect(hasPair(args, '-frames:v', '45')).toBe(true);
    expect(hasPair(args, '-t', '1.500000')).toBe(true);
  });

  it('alpha: VP9 yuva420p crf 20 with -auto-alt-ref 0 and no audio', () => {
    const args = buildEncodeArgs({
      ...base,
      preset: 'alpha',
      frameRate: RATE_30,
      hasVideo: true,
      hasAudio: true,
    });
    expect(hasPair(args, '-c:v', 'libvpx-vp9')).toBe(true);
    expect(hasPair(args, '-pix_fmt', 'yuva420p')).toBe(true);
    expect(hasPair(args, '-crf', '20')).toBe(true);
    expect(hasPair(args, '-auto-alt-ref', '0')).toBe(true);
    expect(args).toContain('-an');
    expect(hasPair(args, '-frames:v', '45')).toBe(true);
    expect(hasPair(args, '-t', '1.500000')).toBe(true);
  });

  it('intermediate-pcm: pcm_f32le audio, with video kept at master quality when present', () => {
    const withVideo = buildEncodeArgs({
      ...base,
      preset: 'intermediate-pcm',
      frameRate: RATE_30,
      hasVideo: true,
      hasAudio: true,
    });
    expect(hasPair(withVideo, '-c:a', 'pcm_f32le')).toBe(true);
    expect(hasPair(withVideo, '-c:v', 'libx264')).toBe(true);
    expect(hasPair(withVideo, '-frames:v', '45')).toBe(true);
    expect(hasPair(withVideo, '-t', '1.500000')).toBe(true);

    const audioOnly = buildEncodeArgs({
      ...base,
      preset: 'intermediate-pcm',
      frameRate: RATE_30,
      hasVideo: false,
      hasAudio: true,
    });
    expect(hasPair(audioOnly, '-c:a', 'pcm_f32le')).toBe(true);
    expect(audioOnly).not.toContain('-c:v');
    expect(audioOnly).not.toContain('-r');
    expect(hasPair(audioOnly, '-frames:v', '45')).toBe(true);
    expect(hasPair(audioOnly, '-t', '1.500000')).toBe(true);
  });

  it('4K inputs (3840 wide or 2160 tall) get -threads 2; smaller inputs do not', () => {
    const wide = buildEncodeArgs({
      ...base,
      preset: 'master',
      frameRate: RATE_30,
      hasVideo: true,
      hasAudio: false,
      inputWidth: 3840,
      inputHeight: 720,
    });
    expect(hasPair(wide, '-threads', '2')).toBe(true);
    const tall = buildEncodeArgs({
      ...base,
      preset: 'master',
      frameRate: RATE_30,
      hasVideo: true,
      hasAudio: false,
      inputWidth: 1280,
      inputHeight: 2160,
    });
    expect(hasPair(tall, '-threads', '2')).toBe(true);
    const justUnder = buildEncodeArgs({
      ...base,
      preset: 'master',
      frameRate: RATE_30,
      hasVideo: true,
      hasAudio: false,
      inputWidth: 3839,
      inputHeight: 2159,
    });
    expect(justUnder).not.toContain('-threads');

    expect(isFourKInput(3840, 720)).toBe(true);
    expect(isFourKInput(1280, 2160)).toBe(true);
    expect(isFourKInput(null, 2160)).toBe(true);
    expect(isFourKInput(3839, 2159)).toBe(false);
    expect(isFourKInput(null, null)).toBe(false);
  });

  it('rejects a zero frame count and streams a preset cannot use, with CR-E3101', () => {
    const zeroError = (): unknown => {
      try {
        buildEncodeArgs({
          ...base,
          preset: 'master',
          frameCount: toFrame(0),
          frameRate: RATE_30,
          hasVideo: true,
          hasAudio: false,
        });
      } catch (error) {
        return error;
      }
      throw new Error('expected buildEncodeArgs to throw for a zero frame count');
    };
    expect(findingCodeOf(zeroError())).toBe('CR-E3101');

    const noVideo = (): unknown => {
      try {
        buildEncodeArgs({
          ...base,
          preset: 'alpha',
          frameRate: RATE_30,
          hasVideo: false,
          hasAudio: true,
        });
      } catch (error) {
        return error;
      }
      throw new Error('expected buildEncodeArgs to throw for alpha without video');
    };
    expect(findingCodeOf(noVideo())).toBe('CR-E3101');

    const noAudio = (): unknown => {
      try {
        buildEncodeArgs({
          ...base,
          preset: 'intermediate-pcm',
          frameRate: RATE_30,
          hasVideo: true,
          hasAudio: false,
        });
      } catch (error) {
        return error;
      }
      throw new Error('expected buildEncodeArgs to throw for intermediate-pcm without audio');
    };
    expect(findingCodeOf(noAudio())).toBe('CR-E3101');
  });
});

describe('encodeMedia on synthetic media', () => {
  let scratchDir = '';
  let avClip = '';
  let toneClip = '';
  let alphaClip = '';
  let fourKClip = '';

  beforeAll(() => {
    scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-encode-'));

    // 60 frames of 320x240 @30 with mono tone, carrying GPS location and
    // stream title metadata that delivery must strip.
    avClip = join(scratchDir, 'av-source.mp4');
    generateClip(
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x240:rate=30:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2:sample_rate=48000',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-metadata',
        `location=+${GPS_MARKER}+051.3890/`,
        '-metadata:s:v:0',
        `title=${TITLE_MARKER}`,
        avClip,
      ],
      'av-source',
    );

    toneClip = join(scratchDir, 'tone-source.wav');
    generateClip(
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2:sample_rate=48000',
        '-c:a',
        'pcm_s16le',
        toneClip,
      ],
      'tone-source',
    );

    // Semi-transparent red (alpha 128 of 255) in ProRes 4444: a container
    // whose native decoder exposes the alpha plane to the encoder.
    alphaClip = join(scratchDir, 'alpha-source.mov');
    generateClip(
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=0xFF000080:size=128x72:rate=30:duration=1,format=yuva444p10le',
        '-c:v',
        'prores_ks',
        '-profile:v',
        '4',
        alphaClip,
      ],
      'alpha-source',
    );

    fourKClip = join(scratchDir, 'fourk-source.mp4');
    generateClip(
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=3840x2160:rate=30:duration=0.5',
        '-an',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '32',
        '-threads',
        '2',
        fourKClip,
      ],
      'fourk-source',
    );
  }, 180_000);

  afterAll(() => {
    if (scratchDir !== '') {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('master: exact counted frame count, yuv420p, both frame limits in argv', async () => {
    const outputPath = join(scratchDir, 'master-out.mp4');
    const result = await encodeMedia({
      inputPath: avClip,
      outputPath,
      preset: 'master',
      frameCount: toFrame(45),
      frameRate: RATE_30,
      memoryMb: 4096,
    });
    expect(result.expectedFrameCount).toBe(45);
    expect(result.actualFrameCount).toBe(45);
    expect(result.durationSeconds).toBeCloseTo(1.5, 6);
    expect(hasPair(result.argv, '-frames:v', '45')).toBe(true);
    expect(hasPair(result.argv, '-t', '1.500000')).toBe(true);
    await expect(countVideoFrames(outputPath)).resolves.toBe(45);
    const probe = await probeMedia(outputPath);
    expect(probe.video?.codecName).toBe('h264');
    expect(probe.video?.pixelFormat).toBe('yuv420p');
    expect(readdirSync(scratchDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  }, 60_000);

  it('delivery: exact frames, BT.709 tags, AAC 48 kHz stereo, faststart, no GPS metadata', async () => {
    const outputPath = join(scratchDir, 'delivery-out.mp4');
    const result = await encodeMedia({
      inputPath: avClip,
      outputPath,
      preset: 'delivery',
      frameCount: toFrame(45),
      frameRate: RATE_30,
      memoryMb: 4096,
    });
    expect(result.actualFrameCount).toBe(45);
    await expect(countVideoFrames(outputPath)).resolves.toBe(45);

    const probe = await probeMedia(outputPath);
    expect(probe.color).toEqual({
      primaries: 'bt709',
      transfer: 'bt709',
      space: 'bt709',
      range: 'tv',
    });
    expect(probe.audio?.codecName).toBe('aac');
    expect(probe.audio?.sampleRate).toBe(48000);
    expect(probe.audio?.channels).toBe(2);

    // faststart moves the moov atom ahead of the media data.
    const bytes = await readFile(outputPath);
    expect(bytes.indexOf('moov')).toBeGreaterThanOrEqual(0);
    expect(bytes.indexOf('moov')).toBeLessThan(bytes.indexOf('mdat'));

    const rawProbe = await runTextProcess('ffprobe', [
      '-v',
      'error',
      '-show_format',
      '-show_streams',
      '-of',
      'json',
      outputPath,
    ]);
    expect(rawProbe.code).toBe(0);
    expect(rawProbe.stdout).not.toContain(GPS_MARKER);
    expect(rawProbe.stdout).not.toContain(TITLE_MARKER);
    expect(rawProbe.stdout).not.toContain('"location"');
  }, 60_000);

  it('alpha: VP9 keeps a real alpha plane (alpha_mode=1, decoded alpha near 128, not 255)', async () => {
    const outputPath = join(scratchDir, 'alpha-out.webm');
    const result = await encodeMedia({
      inputPath: alphaClip,
      outputPath,
      preset: 'alpha',
      frameCount: toFrame(30),
      frameRate: RATE_30,
      memoryMb: 4096,
    });
    expect(result.actualFrameCount).toBe(30);
    await expect(countVideoFrames(outputPath)).resolves.toBe(30);

    const tags = await runTextProcess('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=pix_fmt:stream_tags=alpha_mode',
      '-of',
      'default=nw=1',
      outputPath,
    ]);
    expect(tags.code, `ffprobe failed: ${tags.stderr.slice(-1000)}`).toBe(0);
    expect(tags.stdout).toContain('alpha_mode=1');

    // Decode with libvpx (the native decoder hides VP9 alpha as yuv420p)
    // and read the first pixel's alpha byte out of raw RGBA.
    const frame = await runBinaryProcess('ffmpeg', [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-c:v',
      'libvpx-vp9',
      '-i',
      outputPath,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-',
    ]);
    expect(frame.code, `ffmpeg decode failed: ${frame.stderr.slice(-1000)}`).toBe(0);
    expect(frame.stdout.length).toBeGreaterThanOrEqual(4);
    const firstAlpha = frame.stdout[3];
    expect(firstAlpha).toBeDefined();
    expect(firstAlpha ?? 255).toBeGreaterThan(110);
    expect(firstAlpha ?? 255).toBeLessThan(146);
  }, 60_000);

  it('intermediate-pcm with video: pcm_f32le audio and exact frames', async () => {
    const outputPath = join(scratchDir, 'pcm-av-out.mov');
    const result = await encodeMedia({
      inputPath: avClip,
      outputPath,
      preset: 'intermediate-pcm',
      frameCount: toFrame(45),
      frameRate: RATE_30,
      memoryMb: 4096,
    });
    expect(result.actualFrameCount).toBe(45);
    await expect(countVideoFrames(outputPath)).resolves.toBe(45);
    const probe = await probeMedia(outputPath);
    expect(probe.audio?.codecName).toBe('pcm_f32le');
  }, 60_000);

  it('intermediate-pcm audio-only: pcm_f32le at exactly the expected duration', async () => {
    const outputPath = join(scratchDir, 'pcm-audio-out.wav');
    const result = await encodeMedia({
      inputPath: toneClip,
      outputPath,
      preset: 'intermediate-pcm',
      frameCount: toFrame(30),
      frameRate: RATE_30,
      memoryMb: 4096,
    });
    expect(result.actualFrameCount).toBe(30);
    expect(result.durationSeconds).toBeCloseTo(1, 6);
    const probe = await probeMedia(outputPath);
    expect(probe.video).toBeNull();
    expect(probe.audio?.codecName).toBe('pcm_f32le');
    expect(probe.durationSeconds).toBeCloseTo(1, 3);
  }, 60_000);

  it('converts the output rate explicitly: 24 frames at 24 fps from the 30 fps source span 1 second (finding 6)', async () => {
    const outputPath = join(scratchDir, 'rate24-out.mp4');
    const result = await encodeMedia({
      inputPath: avClip,
      outputPath,
      preset: 'master',
      frameCount: toFrame(24),
      frameRate: { num: 24, den: 1 },
      memoryMb: 4096,
    });
    expect(result.actualFrameCount).toBe(24);
    expect(result.durationSeconds).toBeCloseTo(1, 6);
    expect(hasPair(result.argv, '-r', '24/1')).toBe(true);
    await expect(countVideoFrames(outputPath)).resolves.toBe(24);
    const probe = await probeMedia(outputPath);
    expect(probe.frameRate).toEqual({ num: 24, den: 1 });
    expect(probe.durationSeconds).toBeCloseTo(1, 2);
  }, 60_000);

  it('rejects an encode with no memory cap before spawning (finding 4)', async () => {
    const outputPath = join(scratchDir, 'nocap-out.mp4');
    const withoutCap = {
      inputPath: avClip,
      outputPath,
      preset: 'master',
      frameCount: toFrame(30),
      frameRate: RATE_30,
    } as unknown as EncodeOptions;
    await expect(rejectionCode(encodeMedia(withoutCap))).resolves.toBe('CR-E4305');
    expect(existsSync(outputPath)).toBe(false);
  }, 60_000);

  it('frame count mismatch throws CR-E3101 and leaves no output or temp file', async () => {
    const outputPath = join(scratchDir, 'mismatch-out.mp4');
    const promise = encodeMedia({
      inputPath: avClip,
      outputPath,
      preset: 'master',
      frameCount: toFrame(90),
      frameRate: RATE_30,
      memoryMb: 4096,
    });
    await expect(promise).rejects.toMatchObject({
      finding: {
        code: 'CR-E3101',
        data: { expectedFrameCount: 90, actualFrameCount: 60 },
      },
    });
    expect(await rejectionCode(promise)).toBe('CR-E3101');
    expect(existsSync(outputPath)).toBe(false);
    expect(readdirSync(scratchDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  }, 60_000);

  it('a real 4K encode reports -threads 2 and exact frames', async () => {
    const outputPath = join(scratchDir, 'fourk-out.mp4');
    const result = await encodeMedia({
      inputPath: fourKClip,
      outputPath,
      preset: 'master',
      frameCount: toFrame(15),
      frameRate: RATE_30,
      memoryMb: 4096,
    });
    expect(result.threads).toBe(2);
    expect(hasPair(result.argv, '-threads', '2')).toBe(true);
    expect(result.actualFrameCount).toBe(15);
    await expect(countVideoFrames(outputPath)).resolves.toBe(15);
  }, 120_000);

  it('missing input throws CR-E3001 naming the path and creates no output', async () => {
    const missingPath = join(scratchDir, 'does-not-exist.mp4');
    const outputPath = join(scratchDir, 'missing-out.mp4');
    const code = await rejectionCode(
      encodeMedia({
        inputPath: missingPath,
        outputPath,
        preset: 'master',
        frameCount: toFrame(30),
        frameRate: RATE_30,
        memoryMb: 4096,
      }),
    );
    expect(code).toBe('CR-E3001');
    expect(existsSync(outputPath)).toBe(false);
  }, 60_000);

  it('an already-aborted signal throws CR-E3002 and creates no output', async () => {
    const controller = new AbortController();
    controller.abort();
    const outputPath = join(scratchDir, 'aborted-out.mp4');
    const code = await rejectionCode(
      encodeMedia({
        inputPath: avClip,
        outputPath,
        preset: 'master',
        frameCount: toFrame(30),
        frameRate: RATE_30,
        memoryMb: 4096,
        signal: controller.signal,
      }),
    );
    expect(code).toBe('CR-E3002');
    expect(existsSync(outputPath)).toBe(false);
  }, 60_000);
});
