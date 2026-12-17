import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FrameServer, buildFrameDecodeArgs } from '../src/frames.js';
import * as mediaIndex from '../src/index.js';
import { probeMedia } from '../src/probe.js';

/**
 * Tests for task P2.05 (LRU frame server).
 *
 * Exactness is proved against an independent sequential decode: the
 * reference hashes come from decoding each synthetic clip once from the
 * start (one ffmpeg pipe, no seeking), so a seek landing one frame early
 * or late changes the hash and fails. The small clip carries burnt-in
 * frame numbers (`drawtext %{n}`) and the colour clip encodes the frame
 * number in a solid gray (`geq lum=20+3*N`, lossless x264), which the
 * tests also read back directly from pixel values. The 4K clip mirrors
 * `tests/fixtures/media/make.sh` `pattern-4k.mp4` parameters and is
 * generated here, in the style of `encode.test.ts`, so the suite stays
 * self-contained; 200 seeded random seeks must match the sequential
 * reference under an explicit memory cap.
 */

const RATE_30: Rate = { num: 30, den: 1 };

const SMALL_WIDTH = 320;
const SMALL_HEIGHT = 240;
const SMALL_FRAME_COUNT = 90;
const COLOUR_WIDTH = 128;
const COLOUR_HEIGHT = 96;
const FOUR_K_WIDTH = 3840;
const FOUR_K_HEIGHT = 2160;
const FOUR_K_FRAME_COUNT = 60;
const ROTATED_WIDTH = 320;
const ROTATED_HEIGHT = 240;
const ROTATED_FRAME_COUNT = 30;

/**
 * Reads the finding code out of a thrown `CutwrightError`.
 *
 * @param error - Value caught from frame server code.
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
 * Returns the error a call threw, for finding-code assertions.
 *
 * @param run - Call expected to throw.
 * @returns The thrown value.
 */
function thrownError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw, but it returned');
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
 * Deterministic PRNG (mulberry32) so the random seeks are reproducible.
 *
 * @param seed - Seed value.
 * @returns A function returning numbers in [0, 1).
 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * SHA-256 hex digest of one decoded frame's RGBA bytes.
 *
 * @param data - Raw RGBA bytes.
 * @returns Lowercase hex digest.
 */
function hashFrameBytes(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Runs one synthetic-media generation command, failing the suite setup
 * with ffmpeg's stderr when it does not succeed.
 *
 * @param args - ffmpeg arguments (never a shell string).
 * @param label - Short name for the generated clip, in failure messages.
 */
function generateClip(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { timeout: 300_000 });
  expect(run.status, `${label} generation failed: ${String(run.stderr)}`).toBe(0);
}

/**
 * Decodes a whole clip sequentially (no seeking) and hashes every frame,
 * giving the independent reference the frame server seeks are checked
 * against. Frames are hashed as they stream past so a 4K reference never
 * holds the clip in memory. The decode passes `-noautorotate`, so for a
 * rotated clip the reference is the coded orientation `DecodedFrame`
 * promises (coded width/height), not ffmpeg's autorotated display size.
 *
 * @param path - Media file to decode.
 * @param width - Coded width in pixels.
 * @param height - Coded height in pixels.
 * @returns One SHA-256 hex digest per decoded frame, in order.
 */
function decodeAllFrameHashes(path: string, width: number, height: number): Promise<string[]> {
  const frameBytes = width * height * 4;
  return new Promise<string[]>((resolveHashes, rejectHashes) => {
    const child = spawn(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-noautorotate',
        '-i',
        path,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        '-',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const hashes: string[] = [];
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      while (bufferedBytes >= frameBytes) {
        const joined = Buffer.concat(chunks);
        hashes.push(hashFrameBytes(joined.subarray(0, frameBytes)));
        const remainder = joined.subarray(frameBytes);
        chunks.length = 0;
        if (remainder.length > 0) {
          chunks.push(Buffer.from(remainder));
        }
        bufferedBytes = remainder.length;
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('error', rejectHashes);
    child.on('close', (code: number | null) => {
      if (code === 0) {
        resolveHashes(hashes);
      } else {
        rejectHashes(new Error(`sequential reference decode failed (${String(code)}): ${stderr}`));
      }
    });
  });
}

/**
 * Pauses the test so a decode is genuinely running before an abort.
 *
 * @param milliseconds - Delay in milliseconds.
 * @returns Resolves after the delay.
 */
async function sleepMs(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

/**
 * Finds one monospace font for the burnt-in frame numbers, using the
 * same candidates as `tests/fixtures/media/make.sh`.
 *
 * @returns The first existing font path.
 * @throws {Error} When no candidate font exists on this machine.
 */
function fontFilePath(): string {
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/freefont/FreeSansMono.ttf',
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(
      'no font found for drawtext; install fonts with: sudo apt install fonts-dejavu-core',
    );
  }
  return found;
}

describe('buildFrameDecodeArgs', () => {
  it('4K segment: -threads 2 before and after -i, -noautorotate and -ss before -i, select window, -frames:v, raw RGBA pipe', () => {
    const args = buildFrameDecodeArgs({
      inputPath: '/media/pattern-4k.mp4',
      segmentStartFrame: toFrame(30),
      segmentFrameCount: 6,
      frameRate: RATE_30,
      width: 3840,
      height: 2160,
    });
    const ssIndex = args.indexOf('-ss');
    const inputIndex = args.indexOf('-i');
    expect(ssIndex).toBeGreaterThanOrEqual(0);
    expect(inputIndex).toBeGreaterThan(ssIndex);
    // 30 frames at 30 fps start at 1.000 s; the seek aims 1 ms early so
    // microsecond rounding of the timestamp can never skip that frame.
    expect(args[ssIndex + 1]).toBe('0.999000');
    const noautorotateIndex = args.indexOf('-noautorotate');
    expect(noautorotateIndex).toBeGreaterThanOrEqual(0);
    expect(noautorotateIndex).toBeLessThan(inputIndex);
    expect(hasPair(args, '-threads', '2')).toBe(true);
    // Both the decode-side pair before `-i` and the encode-side pair
    // after it must be present for 4K (C9).
    expect(args.indexOf('-threads')).toBeLessThan(inputIndex);
    expect(args.filter((arg) => arg === '-threads')).toHaveLength(2);
    const outputThreadsIndex = args.indexOf('-threads', inputIndex);
    expect(outputThreadsIndex).toBeGreaterThan(inputIndex);
    expect(hasPair(args.slice(inputIndex), '-threads', '2')).toBe(true);
    expect(hasPair(args, '-frames:v', '6')).toBe(true);
    expect(hasPair(args, '-pix_fmt', 'rgba')).toBe(true);
    expect(hasPair(args, '-f', 'rawvideo')).toBe(true);
    expect(args.at(-1)).toBe('-');
    const filterArg = args[args.indexOf('-vf') + 1] ?? '';
    expect(filterArg).toContain('between(t');
    expect(filterArg).toContain('0.200000');
  });

  it('non-4K segment at frame 0: no -threads, -noautorotate before -i, seek to 0.000000', () => {
    const args = buildFrameDecodeArgs({
      inputPath: '/media/small.mp4',
      segmentStartFrame: toFrame(0),
      segmentFrameCount: 1,
      frameRate: RATE_30,
      width: 320,
      height: 240,
    });
    expect(args).not.toContain('-threads');
    expect(args.indexOf('-noautorotate')).toBeGreaterThanOrEqual(0);
    expect(args.indexOf('-noautorotate')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-ss') + 1]).toBe('0.000000');
    expect(hasPair(args, '-frames:v', '1')).toBe(true);
  });

  it('rejects a zero-length segment with CR-E3002', () => {
    const error = thrownError(() =>
      buildFrameDecodeArgs({
        inputPath: '/media/small.mp4',
        segmentStartFrame: toFrame(0),
        segmentFrameCount: 0,
        frameRate: RATE_30,
        width: 320,
        height: 240,
      }),
    );
    expect(findingCodeOf(error)).toBe('CR-E3002');
  });

  it('is re-exported from the package index', () => {
    expect(mediaIndex.FrameServer).toBe(FrameServer);
    expect(mediaIndex.buildFrameDecodeArgs).toBe(buildFrameDecodeArgs);
  });
});

describe('FrameServer on synthetic clips', () => {
  let scratchDir = '';
  let smallClip = '';
  let colourClip = '';
  let fourKClip = '';
  let rotatedClip = '';
  let toneClip = '';
  let smallReferenceHashes: string[] = [];
  let fourKReferenceHashes: string[] = [];
  let rotatedReferenceHashes: string[] = [];

  beforeAll(async () => {
    scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-frames-'));
    const fontFile = fontFilePath();

    // 320x240 @30, 90 frames, burnt-in frame numbers (the %{n} counter is
    // the generator-side decode index, so sequential position proves which
    // number is burnt into each frame).
    smallClip = join(scratchDir, 'pattern-small.mp4');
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
        'testsrc2=size=320x240:rate=30:duration=3',
        '-vf',
        `drawtext=fontfile=${fontFile}:text=%{n}:fontsize=48:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=8:x=(w-text_w)/2:y=24`,
        '-map',
        '0:v',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '24',
        '-threads',
        '2',
        '-metadata',
        'creation_time=',
        smallClip,
      ],
      'pattern-small',
    );

    // Solid gray per frame: the Y plane is 20+3*N (lossless x264 keeps it
    // exact), neutral chroma, so the decoded RGBA pixel is gray and
    // increases by about 3.5 per frame.
    colourClip = join(scratchDir, 'colour-grey.mp4');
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
        `color=c=black:size=${String(COLOUR_WIDTH)}x${String(COLOUR_HEIGHT)}:rate=30:duration=2`,
        '-vf',
        "format=yuv420p,geq=lum='20+3*N':cb='128':cr='128'",
        '-map',
        '0:v',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '0',
        '-threads',
        '2',
        '-metadata',
        'creation_time=',
        colourClip,
      ],
      'colour-grey',
    );

    // Mirrors the make.sh pattern-4k.mp4 parameters (3840x2160 @30, 2 s,
    // burnt frame numbers, crf 32).
    fourKClip = join(scratchDir, 'pattern-4k.mp4');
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
        'testsrc2=size=3840x2160:rate=30:duration=2',
        '-vf',
        `drawtext=fontfile=${fontFile}:text=%{n}:fontsize=144:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=24:x=(w-text_w)/2:y=96`,
        '-map',
        '0:v',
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
        '-metadata',
        'creation_time=',
        fourKClip,
      ],
      'pattern-4k',
    );

    // Rotated case, mirroring make.sh probe-rotated.mov: current ffmpeg
    // writes a display matrix only from the input `-display_rotation`
    // option during a stream-copy remux (a plain `-metadata rotate` is
    // dropped by the MOV muxer), so encode a scratch MP4 first, then
    // remux it to a MOV carrying a -90 degree display matrix. The coded
    // size stays 320x240 while an autorotating decode would swap it to
    // 240x320, which is exactly the mislabelling `-noautorotate` fixes.
    const rotatedSource = join(scratchDir, 'rotated-src.mp4');
    rotatedClip = join(scratchDir, 'rotated.mov');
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
        `testsrc2=size=${String(ROTATED_WIDTH)}x${String(ROTATED_HEIGHT)}:rate=30:duration=1`,
        '-vf',
        'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
        '-an',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-threads',
        '2',
        '-metadata',
        'creation_time=',
        rotatedSource,
      ],
      'rotated-src',
    );
    generateClip(
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-bitexact',
        '-display_rotation:v:0',
        '-90',
        '-i',
        rotatedSource,
        '-c',
        'copy',
        '-metadata',
        'creation_time=',
        rotatedClip,
      ],
      'rotated',
    );

    toneClip = join(scratchDir, 'tone.wav');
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
        'sine=frequency=440:duration=1:sample_rate=48000',
        '-c:a',
        'pcm_s16le',
        toneClip,
      ],
      'tone',
    );

    smallReferenceHashes = await decodeAllFrameHashes(smallClip, SMALL_WIDTH, SMALL_HEIGHT);
    expect(smallReferenceHashes).toHaveLength(SMALL_FRAME_COUNT);
    expect(new Set(smallReferenceHashes).size).toBe(SMALL_FRAME_COUNT);

    fourKReferenceHashes = await decodeAllFrameHashes(fourKClip, FOUR_K_WIDTH, FOUR_K_HEIGHT);
    expect(fourKReferenceHashes).toHaveLength(FOUR_K_FRAME_COUNT);
    expect(new Set(fourKReferenceHashes).size).toBe(FOUR_K_FRAME_COUNT);

    rotatedReferenceHashes = await decodeAllFrameHashes(rotatedClip, ROTATED_WIDTH, ROTATED_HEIGHT);
    expect(rotatedReferenceHashes).toHaveLength(ROTATED_FRAME_COUNT);
    expect(new Set(rotatedReferenceHashes).size).toBe(ROTATED_FRAME_COUNT);
  }, 300_000);

  afterAll(() => {
    if (scratchDir !== '') {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('open() probes metadata: dimensions, rate, frame count, 4K flag, default memory cap', async () => {
    const server = new FrameServer(smallClip);
    await server.open();
    expect(server.path).toBe(smallClip);
    expect(server.width).toBe(SMALL_WIDTH);
    expect(server.height).toBe(SMALL_HEIGHT);
    expect(server.frameRate).toEqual(RATE_30);
    expect(server.durationFrames).toBe(SMALL_FRAME_COUNT);
    expect(server.isFourK).toBe(false);
    expect(server.memoryMb).toBe(1024);
    expect(server.cacheCapacity).toBe(4);
    expect(server.segmentFrames).toBe(6);
  });

  it('a default-constructed 4K FrameServer uses the 2048 MB default memory cap', async () => {
    const server = new FrameServer(fourKClip);
    await server.open();
    expect(server.isFourK).toBe(true);
    expect(server.memoryMb).toBe(2048);
  });

  it('a rotated clip is served in coded orientation: width, height and pixels match the coded size', async () => {
    // The fixture really carries a -90 degree display matrix, so this
    // test is not vacuous: without `-noautorotate` ffmpeg would decode
    // 240x320 (swapped) while the probed coded size stays 320x240.
    const probe = await probeMedia(rotatedClip);
    expect(probe.rotation).toBe(-90);
    expect(probe.width).toBe(ROTATED_WIDTH);
    expect(probe.height).toBe(ROTATED_HEIGHT);

    const server = new FrameServer(rotatedClip, { cacheCapacity: 2, segmentFrames: 6 });
    await server.open();
    expect(server.width).toBe(ROTATED_WIDTH);
    expect(server.height).toBe(ROTATED_HEIGHT);
    expect(server.durationFrames).toBe(ROTATED_FRAME_COUNT);

    for (const seek of [0, 7, ROTATED_FRAME_COUNT - 1]) {
      const expected = rotatedReferenceHashes[seek];
      if (expected === undefined) {
        throw new Error(`rotated reference hash missing for frame ${String(seek)}`);
      }
      const frame = await server.getFrame(toFrame(seek));
      expect(frame.frame).toBe(seek);
      expect(frame.width).toBe(ROTATED_WIDTH);
      expect(frame.height).toBe(ROTATED_HEIGHT);
      expect(frame.data).toHaveLength(ROTATED_WIDTH * ROTATED_HEIGHT * 4);
      expect(hashFrameBytes(frame.data), `rotated frame ${String(seek)}`).toBe(expected);
    }
  }, 120_000);

  it('burnt-in frame numbers are read back exactly for seeded random seeks', async () => {
    const server = new FrameServer(smallClip, { cacheCapacity: 4, segmentFrames: 6 });
    const random = seededRandom(0xc0ffee);
    const seeks: number[] = [0, 1, SMALL_FRAME_COUNT - 2, SMALL_FRAME_COUNT - 1];
    for (let index = 0; index < 40; index += 1) {
      seeks.push(Math.floor(random() * SMALL_FRAME_COUNT));
    }
    for (const seek of seeks) {
      const expected = smallReferenceHashes[seek];
      if (expected === undefined) {
        throw new Error(`reference hash missing for frame ${String(seek)}`);
      }
      const frame = await server.getFrame(toFrame(seek));
      expect(frame.frame).toBe(seek);
      expect(frame.width).toBe(SMALL_WIDTH);
      expect(frame.height).toBe(SMALL_HEIGHT);
      expect(frame.data).toHaveLength(SMALL_WIDTH * SMALL_HEIGHT * 4);
      expect(hashFrameBytes(frame.data), `frame ${String(seek)}`).toBe(expected);
    }
    expect(server.cacheSize).toBeLessThanOrEqual(4);
  }, 180_000);

  it('deterministic colour pattern: pixel gray encodes the frame number', async () => {
    const server = new FrameServer(colourClip, { cacheCapacity: 4, segmentFrames: 6 });
    const grays = new Map<number, number>();
    for (const frameNumber of [0, 1, 5, 17, 42, 59]) {
      const frame = await server.getFrame(toFrame(frameNumber));
      expect(frame.data).toHaveLength(COLOUR_WIDTH * COLOUR_HEIGHT * 4);
      const red = frame.data[0] ?? -1;
      const green = frame.data[1] ?? -1;
      const blue = frame.data[2] ?? -1;
      expect(frame.data[3]).toBe(255);
      expect(Math.abs(red - green)).toBeLessThanOrEqual(2);
      expect(Math.abs(green - blue)).toBeLessThanOrEqual(2);
      // Limited-range Y of 20+3*N converts to about (Y-16)*255/219 in RGBA.
      const expectedGray = Math.round(((20 + 3 * frameNumber - 16) * 255) / 219);
      expect(red, `gray for frame ${String(frameNumber)}`).toBeGreaterThanOrEqual(expectedGray - 2);
      expect(red, `gray for frame ${String(frameNumber)}`).toBeLessThanOrEqual(expectedGray + 2);
      grays.set(frameNumber, red);
    }
    const gray0 = grays.get(0) ?? -1;
    const gray5 = grays.get(5) ?? -1;
    const gray42 = grays.get(42) ?? -1;
    const gray59 = grays.get(59) ?? -1;
    expect(gray5).toBeGreaterThan(gray0);
    expect(gray42).toBeGreaterThan(gray5 + 100);
    expect(gray59).toBeGreaterThan(gray42);
  }, 120_000);

  it('small LRU evicts old entries cleanly and a hit refreshes recency', async () => {
    const server = new FrameServer(smallClip, { cacheCapacity: 2, segmentFrames: 1 });
    const cached = (): number[] => server.cachedFrames().map((frame) => Number(frame));

    await server.getFrame(toFrame(1));
    await server.getFrame(toFrame(2));
    expect(server.cacheSize).toBe(2);
    expect(cached()).toContain(1);
    expect(cached()).toContain(2);

    // The second insert still holds both; frame 3 evicts the oldest (1).
    await server.getFrame(toFrame(3));
    expect(server.cacheSize).toBe(2);
    expect(cached()).not.toContain(1);
    expect(cached()).toContain(2);
    expect(cached()).toContain(3);

    // Touching frame 2 makes frame 3 the oldest, so frame 4 evicts 3.
    await server.getFrame(toFrame(2));
    await server.getFrame(toFrame(4));
    expect(server.cacheSize).toBe(2);
    expect(cached()).not.toContain(3);
    expect(cached()).toContain(2);
    expect(cached()).toContain(4);

    // An evicted frame decodes again cleanly and still matches.
    const expected = smallReferenceHashes[1];
    if (expected === undefined) {
      throw new Error('reference hash missing for frame 1');
    }
    const frame = await server.getFrame(toFrame(1));
    expect(hashFrameBytes(frame.data)).toBe(expected);
    expect(server.cacheSize).toBeLessThanOrEqual(2);

    server.clearCache();
    expect(server.cacheSize).toBe(0);
    expect(server.cachedFrames()).toEqual([]);
    const afterClear = await server.getFrame(toFrame(1));
    expect(hashFrameBytes(afterClear.data)).toBe(expected);
  }, 120_000);

  it('rejects invalid server options with CR-E3002', () => {
    expect(findingCodeOf(thrownError(() => new FrameServer(smallClip, { cacheCapacity: 0 })))).toBe(
      'CR-E3002',
    );
    expect(findingCodeOf(thrownError(() => new FrameServer(smallClip, { segmentFrames: 0 })))).toBe(
      'CR-E3002',
    );
    expect(findingCodeOf(thrownError(() => new FrameServer(smallClip, { memoryMb: 0 })))).toBe(
      'CR-E3002',
    );
  });

  it('missing file throws CR-E3001, corrupt and audio-only files throw CR-E3002', async () => {
    const missing = new FrameServer(join(scratchDir, 'does-not-exist.mp4'));
    await expect(rejectionCode(missing.getFrame(toFrame(0)))).resolves.toBe('CR-E3001');

    const corruptPath = join(scratchDir, 'not-media.mp4');
    writeFileSync(corruptPath, 'this is not media\n');
    const corrupt = new FrameServer(corruptPath);
    await expect(rejectionCode(corrupt.getFrame(toFrame(0)))).resolves.toBe('CR-E3002');

    const audioOnly = new FrameServer(toneClip);
    await expect(rejectionCode(audioOnly.getFrame(toFrame(0)))).resolves.toBe('CR-E3002');
  }, 120_000);

  it('an out-of-range frame throws CR-E3002 and an aborted signal throws CR-E2001', async () => {
    // Cache capacity covers the whole opening segment, so frame 0 is
    // still in the LRU after the first getFrame.
    const server = new FrameServer(smallClip, { cacheCapacity: 6, segmentFrames: 6 });
    await server.getFrame(toFrame(0));
    expect(server.cachedFrames()).toContain(toFrame(0));

    await expect(rejectionCode(server.getFrame(toFrame(10_000)))).resolves.toBe('CR-E3002');

    const controller = new AbortController();
    controller.abort();
    // The signal is checked before a cached frame is returned, so an
    // already-aborted signal throws CR-E2001 even on a cache hit...
    await expect(
      rejectionCode(server.getFrame(toFrame(0), { signal: controller.signal })),
    ).resolves.toBe('CR-E2001');
    // ...and on the decode path for an uncached frame alike.
    await expect(
      rejectionCode(server.getFrame(toFrame(10), { signal: controller.signal })),
    ).resolves.toBe('CR-E2001');
  }, 120_000);

  it('a decode failure after a successful open throws CR-E2001', async () => {
    const doomedPath = join(scratchDir, 'doomed.mp4');
    copyFileSync(smallClip, doomedPath);
    const server = new FrameServer(doomedPath);
    await server.open();
    // The probe already succeeded; replacing the bytes makes the next
    // segment decode itself fail at the ffmpeg pipe.
    writeFileSync(doomedPath, 'garbage, not media\n');
    await expect(rejectionCode(server.getFrame(toFrame(0)))).resolves.toBe('CR-E2001');
  }, 120_000);

  it('refuses a segment decode when no cap mechanism works (finding 4)', async () => {
    const server = new FrameServer(smallClip, {
      memoryCapProbes: {
        systemdRunScopeWorks: () => Promise.resolve(false),
        prlimitWorks: () => Promise.resolve(false),
      },
    });
    await expect(rejectionCode(server.getFrame(toFrame(0)))).resolves.toBe('CR-E2001');
  }, 120_000);

  it('a segment decode under a tiny memory cap throws CR-E9101', async () => {
    const server = new FrameServer(smallClip, { memoryMb: 16 });
    await expect(rejectionCode(server.getFrame(toFrame(0)))).resolves.toBe('CR-E9101');
  }, 120_000);

  it('aborting a running 4K segment decode throws CR-E2001', async () => {
    const server = new FrameServer(fourKClip, {
      cacheCapacity: 2,
      segmentFrames: 30,
      memoryMb: 2048,
    });
    const controller = new AbortController();
    const promise = server.getFrame(toFrame(45), { signal: controller.signal });
    await sleepMs(300);
    controller.abort();
    await expect(rejectionCode(promise)).resolves.toBe('CR-E2001');
  }, 120_000);

  it('200 random seeks on the 4K fixture return exact frames under the memory cap', async () => {
    const server = new FrameServer(fourKClip, {
      cacheCapacity: 3,
      segmentFrames: 6,
      memoryMb: 2048,
    });
    await server.open();
    expect(server.width).toBe(FOUR_K_WIDTH);
    expect(server.height).toBe(FOUR_K_HEIGHT);
    expect(server.durationFrames).toBe(FOUR_K_FRAME_COUNT);
    expect(server.isFourK).toBe(true);
    expect(server.memoryMb).toBe(2048);

    const random = seededRandom(0x5eed);
    const seeks: number[] = [0, 1, FOUR_K_FRAME_COUNT - 2, FOUR_K_FRAME_COUNT - 1];
    for (let index = 0; index < 200; index += 1) {
      seeks.push(Math.floor(random() * FOUR_K_FRAME_COUNT));
    }
    for (const seek of seeks) {
      const expected = fourKReferenceHashes[seek];
      if (expected === undefined) {
        throw new Error(`4K reference hash missing for frame ${String(seek)}`);
      }
      const frame = await server.getFrame(toFrame(seek));
      expect(frame.frame).toBe(seek);
      expect(frame.data).toHaveLength(FOUR_K_WIDTH * FOUR_K_HEIGHT * 4);
      expect(hashFrameBytes(frame.data), `4K frame ${String(seek)}`).toBe(expected);
    }
    expect(server.cacheSize).toBeLessThanOrEqual(3);
  }, 600_000);
});
