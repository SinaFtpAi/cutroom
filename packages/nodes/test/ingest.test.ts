import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError, toFrame } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  INGEST_MEMORY_MB,
  IngestParamsSchema,
  SourcesFileSchema,
  assertJoinedAudioDuration,
  assertJoinedFrameCount,
  buildIngestConcatArgs,
  buildIngestCopyArgs,
  createIngestNode,
  ingestNode,
} from '../src/ingest.js';
import type { IngestParams } from '../src/ingest.js';

/**
 * Tests for the `ingest` node kind (task P2.12): probing every source,
 * joining multi-part sources with re-timed `setpts` (never a raw concat,
 * the 13-frame matte lesson), stripping metadata, and writing
 * `sources.json`. Synthetic clips are generated with ffmpeg here; the
 * builder tests pin the exact ffmpeg arguments, and the execute tests
 * prove the joined output frame count equals the sum of its parts by
 * counting packets with ffprobe, independently of the probe math the
 * implementation records.
 */

/** GPS-ish values planted in part A; ingest output must not keep them. */
const GPS_MARKER = '35.6892';
const TITLE_MARKER = 'secret-title';

/** Scratch folder holding the generated clips, removed after the suite. */
let scratchDir = '';
/** First part: 45 frames, BT.709, tone, GPS and title metadata. */
let partA = '';
/** Second part: 30 frames, same shape as part A without the markers. */
let partB = '';
/** Third clip at a different size, for the mismatched-parts refusal. */
let mismatchedClip = '';
/** 24 fps clip, same shape as part A, for the frame-rate-mismatch refusal. */
let rateMismatchClip = '';
/** BT.709 clip carrying a -90 degree display matrix, 30 frames. */
let rotatedClip = '';
/** HLG clip (bt2020 / arib-std-b67), 30 frames, no audio. */
let hlgClip = '';
/** PQ clip (bt2020 / smpte2084), 30 frames, no audio. */
let pqClip = '';
/** Untagged clip (no colour transfer), 30 frames, for the unknown Apple Log verdict. */
let untaggedClip = '';
/** 30-frame video with a 2 s audio tail (finding 7), 440 Hz tone. */
let longTailClip = '';
/** 30-frame video with only 0.4 s of audio (finding 7), 880 Hz tone. */
let shortTailClip = '';

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateClip(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 120_000 });
  expect(run.status, `${label} generation failed: ${run.stderr.slice(-1000)}`).toBe(0);
}

/**
 * Counts decoded video frames with ffprobe's counted-frames entry.
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
function countVideoFrames(path: string): number {
  const run = spawnSync(
    'ffprobe',
    [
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
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return Number.parseInt(run.stdout.trim(), 10);
}

/**
 * Decodes a file's audio to mono 48 kHz signed-16 samples, for the
 * audio-marker checks (finding 7): which tone sounds in a window
 * and whether a window is silent padding.
 *
 * @param path - Media file to decode.
 * @returns The raw little-endian sample bytes.
 */
function decodeAudioSamples(path: string): Buffer {
  const run = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'],
    { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
  );
  expect(run.status, `audio decode failed: ${String(run.stderr)}`).toBe(0);
  return run.stdout;
}

/**
 * Measures one window of decoded samples: RMS amplitude and the
 * dominant frequency estimated from sign changes (a sine tone
 * crosses zero twice per cycle).
 *
 * @param samples - Raw little-endian s16 sample bytes.
 * @param startSeconds - Window start in seconds.
 * @param durationSeconds - Window length in seconds.
 * @returns The window's RMS amplitude and estimated frequency in Hz.
 */
function audioWindowStats(
  samples: Buffer,
  startSeconds: number,
  durationSeconds: number,
): { rms: number; frequencyHz: number } {
  const sampleRateHz = 48_000;
  const startSample = Math.floor(startSeconds * sampleRateHz);
  const sampleCount = Math.floor(durationSeconds * sampleRateHz);
  let sumSquares = 0;
  let crossings = 0;
  let previousSign = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const value = samples.readInt16LE((startSample + index) * 2);
    sumSquares += value * value;
    const sign = value > 0 ? 1 : value < 0 ? -1 : 0;
    if (sign !== 0 && previousSign !== 0 && sign !== previousSign) {
      crossings += 1;
    }
    if (sign !== 0) {
      previousSign = sign;
    }
  }
  return {
    rms: Math.sqrt(sumSquares / sampleCount),
    frequencyHz: (crossings / 2) * (sampleRateHz / sampleCount),
  };
}

/**
 * Reads one ffprobe JSON document as text for marker checks.
 *
 * @param path - Media file to inspect.
 * @returns Raw ffprobe JSON text.
 */
function ffprobeJsonText(path: string): string {
  const run = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path],
    {
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return run.stdout;
}

/**
 * Asserts the planted GPS and title markers survive nowhere in a file.
 *
 * @param path - Media file whose ffprobe JSON is checked.
 */
function expectMetadataStripped(path: string): void {
  const jsonText = ffprobeJsonText(path);
  expect(jsonText).not.toContain(GPS_MARKER);
  expect(jsonText).not.toContain(TITLE_MARKER);
  expect(jsonText).not.toContain('"location"');
}

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @returns The asset.
 */
function fileAsset(path: string): Asset {
  return {
    key: 'source-key',
    type: 'video',
    path,
    sha256: 'a'.repeat(64),
    bytes: 1,
    producedBy: { node: 'external', kind: 'ingest', kindVersion: '0', inputs: [] },
  };
}

/**
 * Runs a builder expected to throw and returns its finding code.
 *
 * @param run - Builder call expected to throw a `CutwrightError`.
 * @returns The finding code on the thrown error.
 */
function thrownFindingCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the builder to throw, but it returned');
}

/**
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Already-parsed ingest params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its tmp and out folders and recorded findings.
 */
function makeContext(
  params: IngestParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<IngestParams>; findings: Finding[]; tmpDir: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-ingest-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<IngestParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, findings, tmpDir, outDir };
}

/**
 * Reads and boundary-parses the `sources.json` a run wrote. Nodes write
 * under `tmpDir`; the executor publishes into `outDir` after success.
 *
 * @param tmpDir - Temporary output folder of the run.
 * @returns The parsed sources document.
 */
function readSources(tmpDir: string) {
  return SourcesFileSchema.parse(
    JSON.parse(readFileSync(join(tmpDir, 'sources.json'), 'utf8')) as unknown,
  );
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-ingest-'));
  const bt709 = 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';
  partA = join(scratchDir, 'part-a.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1.5:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-vf',
      bt709,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-metadata',
      `location=+${GPS_MARKER}+051.3890/`,
      '-metadata:s:v:0',
      `title=${TITLE_MARKER}`,
      partA,
    ],
    'part-a',
  );
  partB = join(scratchDir, 'part-b.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=550:duration=1:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-vf',
      bt709,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      partB,
    ],
    'part-b',
  );
  mismatchedClip = join(scratchDir, 'mismatched.mp4');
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
      'testsrc2=size=640x360:rate=30:duration=0.5',
      '-vf',
      bt709,
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      mismatchedClip,
    ],
    'mismatched',
  );
  rateMismatchClip = join(scratchDir, 'rate-mismatch.mp4');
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
      'testsrc2=size=320x240:rate=24:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:duration=1:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-vf',
      bt709,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      rateMismatchClip,
    ],
    'rate-mismatch',
  );
  // Rotated case follows tests/fixtures/media/make.sh: current ffmpeg
  // writes a display matrix only from an input -display_rotation during
  // a stream-copy remux to MOV.
  const rotationScratch = join(scratchDir, 'rotation-scratch.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1',
      '-vf',
      bt709,
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-threads',
      '2',
      rotationScratch,
    ],
    'rotation-scratch',
  );
  rotatedClip = join(scratchDir, 'rotated.mov');
  generateClip(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-display_rotation:v:0',
      '-90',
      '-i',
      rotationScratch,
      '-c',
      'copy',
      rotatedClip,
    ],
    'rotated',
  );
  rmSync(rotationScratch, { force: true });
  hlgClip = join(scratchDir, 'hlg.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1',
      '-vf',
      'setparams=range=tv:color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc,format=yuv420p10le',
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p10le',
      hlgClip,
    ],
    'hlg',
  );
  pqClip = join(scratchDir, 'pq.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1',
      '-vf',
      'setparams=range=tv:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le',
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p10le',
      pqClip,
    ],
    'pq',
  );
  // No setparams and no colour options: ffprobe reports no transfer, so
  // the Apple Log verdict stays unknown (the media probe test's recipe).
  untaggedClip = join(scratchDir, 'untagged.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1',
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-metadata',
      'creation_time=',
      untaggedClip,
    ],
    'untagged',
  );
  // Skewed-audio parts for finding 7: the picture is 1 s in both, the
  // first part's audio runs 1 s long and the second's stops after 0.4 s.
  longTailClip = join(scratchDir, 'long-tail.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-vf',
      bt709,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      longTailClip,
    ],
    'long-tail',
  );
  shortTailClip = join(scratchDir, 'short-tail.mp4');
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
      'testsrc2=size=320x240:rate=30:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=0.4:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-vf',
      bt709,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      shortTailClip,
    ],
    'short-tail',
  );
}, 180_000);

afterAll(() => {
  if (scratchDir !== '') {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

describe('ingest node kind (P2.12)', () => {
  it('declares the kind shape with heavy 4K resources', () => {
    expect(ingestNode.kind).toBe('ingest');
    expect(ingestNode.inputs).toEqual({ source: 'video' });
    expect(ingestNode.outputs).toEqual({ video: 'video', sources: 'json' });
    expect(ingestNode.deterministic).toBe(true);
    expect(ingestNode.resources).toEqual({
      heavy: true,
      memoryMb: INGEST_MEMORY_MB,
      decoders4k: 1,
    });
    expect(createIngestNode().kind).toBe('ingest');
  });

  it('defaults sourceId to A and rejects malformed params', () => {
    expect(IngestParamsSchema.parse({ path: '/media/clip.mov' })).toEqual({
      sourceId: 'A',
      path: '/media/clip.mov',
    });
    expect(
      IngestParamsSchema.parse({
        sourceId: 'B',
        parts: ['/media/one.mov', '/media/two.mov'],
        rate: { num: 30, den: 1 },
      }),
    ).toEqual({
      sourceId: 'B',
      parts: ['/media/one.mov', '/media/two.mov'],
      rate: { num: 30, den: 1 },
    });
    expect(() => IngestParamsSchema.parse({ parts: [] })).toThrow();
    expect(() => IngestParamsSchema.parse({ sourceId: '' })).toThrow();
    expect(() => IngestParamsSchema.parse({ rate: { num: 0, den: 1 } })).toThrow();
    expect(() => IngestParamsSchema.parse({ bogus: true })).toThrow();
  });

  it('copy args strip all metadata and copy both streams', () => {
    const args = buildIngestCopyArgs({
      inputPath: '/media/in.mp4',
      outputPath: '/media/out.mp4',
      hasAudio: true,
    });
    expect(args).toContain('-c');
    expect(args).toContain('copy');
    expect(args).toContain('0:v:0');
    expect(args).toContain('0:a:0');
    expect(args).toContain('-map_metadata');
    expect(args).toContain('-map_chapters');
    expect(args).not.toContain('-frames:v');
    const silent = buildIngestCopyArgs({
      inputPath: '/media/in.mp4',
      outputPath: '/media/out.mp4',
      hasAudio: false,
    });
    expect(silent).not.toContain('0:a:0');
  });

  it('concat args re-time every part with setpts and limit frames exactly', () => {
    const args = buildIngestConcatArgs({
      partPaths: ['/media/one.mp4', '/media/two.mp4'],
      outputPath: '/media/joined.mov',
      frameCount: toFrame(75),
      rate: { num: 30, den: 1 },
      hasAudio: true,
      threads: null,
    });
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).toContain('setpts=N/(30*TB)');
    expect(graph).toContain('asetpts=PTS-STARTPTS');
    expect(graph).toContain('concat=n=2:v=1:a=1');
    expect(args).toContain('-crf');
    expect(args).toContain('-map_metadata');
    const framesIndex = args.indexOf('-frames:v');
    expect(args[framesIndex + 1]).toBe('75');
    const durationIndex = args.indexOf('-t');
    expect(args[durationIndex + 1]).toBe('2.500000');
    expect(args).not.toContain('-threads');

    const ntsc = buildIngestConcatArgs({
      partPaths: ['/media/one.mp4', '/media/two.mp4'],
      outputPath: '/media/joined.mov',
      frameCount: toFrame(75),
      rate: { num: 30000, den: 1001 },
      hasAudio: false,
      threads: 2,
    });
    const ntscGraph = ntsc[ntsc.indexOf('-filter_complex') + 1];
    expect(ntscGraph).toContain('setpts=N/((30000/1001)*TB)');
    expect(ntscGraph).toContain('concat=n=2:v=1:a=0');
    expect(ntsc).toContain('-threads');
  });

  it('rejects empty and zero-frame concat jobs with registered codes', () => {
    expect(
      thrownFindingCode(() =>
        buildIngestConcatArgs({
          partPaths: [],
          outputPath: '/media/joined.mov',
          frameCount: toFrame(75),
          rate: { num: 30, den: 1 },
          hasAudio: false,
          threads: null,
        }),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildIngestConcatArgs({
          partPaths: ['/media/one.mp4'],
          outputPath: '/media/joined.mov',
          frameCount: toFrame(0),
          rate: { num: 30, den: 1 },
          hasAudio: false,
          threads: null,
        }),
      ),
    ).toBe('CR-E3101');
  });

  it('concat args trim and pad each part audio to its frame-derived duration (finding 7)', () => {
    const args = buildIngestConcatArgs({
      partPaths: ['/media/one.mp4', '/media/two.mp4'],
      outputPath: '/media/joined.mov',
      frameCount: toFrame(75),
      rate: { num: 30, den: 1 },
      hasAudio: true,
      partFrameCounts: [45, 30],
      threads: null,
    });
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).toContain('[0:a]asetpts=PTS-STARTPTS,atrim=end=1.5,apad=whole_dur=1.500000[a0]');
    expect(graph).toContain('[1:a]asetpts=PTS-STARTPTS,atrim=end=1,apad=whole_dur=1.000000[a1]');

    const uncounted = buildIngestConcatArgs({
      partPaths: ['/media/one.mp4', '/media/two.mp4'],
      outputPath: '/media/joined.mov',
      frameCount: toFrame(75),
      rate: { num: 30, den: 1 },
      hasAudio: true,
      threads: null,
    });
    const uncountedGraph = uncounted[uncounted.indexOf('-filter_complex') + 1];
    expect(uncountedGraph).not.toContain('apad');

    expect(
      thrownFindingCode(() =>
        buildIngestConcatArgs({
          partPaths: ['/media/one.mp4', '/media/two.mp4'],
          outputPath: '/media/joined.mov',
          frameCount: toFrame(75),
          rate: { num: 30, den: 1 },
          hasAudio: true,
          partFrameCounts: [45],
          threads: null,
        }),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildIngestConcatArgs({
          partPaths: ['/media/one.mp4', '/media/two.mp4'],
          outputPath: '/media/joined.mov',
          frameCount: toFrame(75),
          rate: { num: 30, den: 1 },
          hasAudio: true,
          partFrameCounts: [45, 0],
          threads: null,
        }),
      ),
    ).toBe('CR-E3003');
  });

  it('cacheInputHashes hashes every params-named file in join order (finding 5)', async () => {
    const sha256Of = (path: string): string =>
      createHash('sha256').update(readFileSync(path)).digest('hex');

    const partsParams = IngestParamsSchema.parse({ sourceId: 'A', parts: [partA, partB] });
    await expect(ingestNode.cacheInputHashes?.(partsParams, {})).resolves.toEqual([
      sha256Of(partA),
      sha256Of(partB),
    ]);

    const pathParams = IngestParamsSchema.parse({ sourceId: 'A', path: partA });
    await expect(ingestNode.cacheInputHashes?.(pathParams, {})).resolves.toEqual([sha256Of(partA)]);

    const assetOnlyParams = IngestParamsSchema.parse({ sourceId: 'A' });
    await expect(
      ingestNode.cacheInputHashes?.(assetOnlyParams, { source: fileAsset(partA) }),
    ).resolves.toEqual([]);
  });

  it('ingests a single source by metadata-stripping copy and writes sources.json', async () => {
    const params = IngestParamsSchema.parse({ sourceId: 'A', path: partA });
    const { ctx, findings, tmpDir, outDir } = makeContext(params, { source: fileAsset(partA) });

    const assets = await ingestNode.execute(ctx);

    expect(assets.video.type).toBe('video');
    expect(assets.video.path).toBe(join(tmpDir, 'video.mp4'));
    expect(countVideoFrames(assets.video.path)).toBe(45);
    expectMetadataStripped(assets.video.path);
    expect(assets.sources.type).toBe('json');
    expect(assets.sources.path).toBe(join(tmpDir, 'sources.json'));
    // Nodes write under tmpDir; the executor publishes into outDir.
    expect(readdirSync(outDir)).toEqual([]);

    const document = readSources(tmpDir);
    expect(document.version).toBe(1);
    expect(document.sources).toHaveLength(1);
    const source = document.sources[0];
    expect(source?.id).toBe('A');
    expect(source?.path).toBe('video.mp4');
    expect(source?.frames).toBe(45);
    expect(source?.rate).toEqual({ num: 30, den: 1 });
    expect(source?.rotation).toBe(0);
    expect(source?.color).toEqual({
      primaries: 'bt709',
      transfer: 'bt709',
      space: 'bt709',
      range: 'tv',
    });
    expect(source?.hdr).toBe('none');
    expect(source?.appleLog).toBe('not-apple-log');
    expect(source?.parts).toHaveLength(1);
    expect(source?.parts[0]?.frames).toBe(45);
    expect(source?.parts[0]?.path).toBe(partA);
    expect(findings).toEqual([]);
  }, 120_000);

  it('falls back to the source asset when no path param is given', async () => {
    const params = IngestParamsSchema.parse({ sourceId: 'B' });
    const { ctx, tmpDir } = makeContext(params, { source: fileAsset(partA) });

    const assets = await ingestNode.execute(ctx);

    expect(countVideoFrames(assets.video.path)).toBe(45);
    expect(readSources(tmpDir).sources[0]?.id).toBe('B');
  }, 120_000);

  it('records rotation from a display-matrix source', async () => {
    const params = IngestParamsSchema.parse({ sourceId: 'A', path: rotatedClip });
    const { ctx, tmpDir } = makeContext(params, { source: fileAsset(rotatedClip) });

    const assets = await ingestNode.execute(ctx);

    expect(countVideoFrames(assets.video.path)).toBe(30);
    const source = readSources(tmpDir).sources[0];
    expect(source?.rotation).toBe(-90);
    expect(source?.frames).toBe(30);
  }, 120_000);

  it('records HLG; a known HLG transfer rules Apple Log out', async () => {
    const params = IngestParamsSchema.parse({ sourceId: 'A', path: hlgClip });
    const { ctx, findings, tmpDir } = makeContext(params, { source: fileAsset(hlgClip) });

    await ingestNode.execute(ctx);

    const source = readSources(tmpDir).sources[0];
    expect(source?.hdr).toBe('hlg');
    // `arib-std-b67` is a known non-log transfer, so the probe verdict is
    // `not-apple-log` with no info finding (see the media probe contract).
    expect(source?.appleLog).toBe('not-apple-log');
    expect(source?.color.primaries).toBe('bt2020');
    expect(findings).toEqual([]);
  }, 120_000);

  it('records PQ from a smpte2084 transfer', async () => {
    const params = IngestParamsSchema.parse({ sourceId: 'A', path: pqClip });
    const { ctx, findings, tmpDir } = makeContext(params, { source: fileAsset(pqClip) });

    await ingestNode.execute(ctx);

    const source = readSources(tmpDir).sources[0];
    expect(source?.hdr).toBe('pq');
    expect(source?.color).toEqual({
      primaries: 'bt2020',
      transfer: 'smpte2084',
      space: 'bt2020nc',
      range: 'tv',
    });
    expect(source?.appleLog).toBe('not-apple-log');
    expect(findings).toEqual([]);
  }, 120_000);

  it('records unknown Apple Log and forwards the CR-I3001 info finding', async () => {
    const params = IngestParamsSchema.parse({ sourceId: 'A', path: untaggedClip });
    const { ctx, findings, tmpDir } = makeContext(params, { source: fileAsset(untaggedClip) });

    await ingestNode.execute(ctx);

    const source = readSources(tmpDir).sources[0];
    expect(source?.hdr).toBe('none');
    expect(source?.appleLog).toBe('unknown');
    expect(source?.color.transfer).toBeNull();
    expect(findings.map((finding) => finding.code)).toEqual(['CR-I3001']);
    expect(findings[0]?.severity).toBe('info');
  }, 120_000);

  it('joins multi-part sources frame-exactly: joined frames = sum of parts', async () => {
    const params = IngestParamsSchema.parse({
      sourceId: 'A',
      parts: [partA, partB],
      rate: { num: 30, den: 1 },
    });
    const { ctx, tmpDir, outDir } = makeContext(params, { source: fileAsset(partA) });

    const assets = await ingestNode.execute(ctx);

    const partFrames = countVideoFrames(partA) + countVideoFrames(partB);
    expect(partFrames).toBe(75);
    expect(countVideoFrames(assets.video.path)).toBe(partFrames);
    expect(assets.video.path).toBe(join(tmpDir, 'video.mov'));
    expectMetadataStripped(assets.video.path);
    expect(readdirSync(outDir)).toEqual([]);

    const source = readSources(tmpDir).sources[0];
    expect(source?.path).toBe('video.mov');
    expect(source?.frames).toBe(75);
    expect(source?.frames).toBe(partFrames);
    expect(source?.parts.map((part) => part.frames)).toEqual([45, 30]);
    expect(source?.rate).toEqual({ num: 30, den: 1 });
  }, 180_000);

  it('throws CR-E3002 naming both rates when parts disagree on frame rate', async () => {
    const params = IngestParamsSchema.parse({
      sourceId: 'A',
      parts: [partA, rateMismatchClip],
      rate: { num: 30, den: 1 },
    });
    const { ctx, tmpDir, outDir } = makeContext(params, { source: fileAsset(partA) });

    const error = await ingestNode.execute(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CutwrightError);
    const failure = (error as CutwrightError).finding;
    expect(failure.code).toBe('CR-E3002');
    expect(failure.message).toContain('30/1');
    expect(failure.message).toContain('24/1');
    expect(failure.data).toMatchObject({ field: 'frame rate', firstRate: { num: 30, den: 1 } });
    expect(readdirSync(tmpDir)).toEqual([]);
    expect(readdirSync(outDir)).toEqual([]);
  }, 60_000);

  it('throws CR-E3002 when the declared output rate disagrees with the parts', async () => {
    const params = IngestParamsSchema.parse({
      sourceId: 'A',
      parts: [partA, partB],
      rate: { num: 24, den: 1 },
    });
    const { ctx, tmpDir } = makeContext(params, { source: fileAsset(partA) });

    const error = await ingestNode.execute(ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CutwrightError);
    const failure = (error as CutwrightError).finding;
    expect(failure.code).toBe('CR-E3002');
    expect(failure.message).toContain('30/1');
    expect(failure.message).toContain('24/1');
    expect(failure.data).toMatchObject({
      field: 'frame rate',
      expectedRate: { num: 24, den: 1 },
      actualRate: { num: 30, den: 1 },
    });
    expect(readdirSync(tmpDir)).toEqual([]);
  }, 60_000);

  it('asserts the joined frame count, throwing CR-E3101 on any mismatch', () => {
    expect(() => {
      assertJoinedFrameCount('/media/video.mov', 75, 75);
    }).not.toThrow();

    let error: unknown;
    try {
      assertJoinedFrameCount('/media/video.mov', 75, 74);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CutwrightError);
    const failure = (error as CutwrightError).finding;
    expect(failure.code).toBe('CR-E3101');
    expect(failure.message).toContain('expected 75 frames');
    expect(failure.message).toContain('got 74');
    expect(failure.data).toMatchObject({
      outputPath: '/media/video.mov',
      expectedFrameCount: 75,
      actualFrameCount: 74,
    });
  });

  it('asserts the joined audio duration, throwing CR-E3101 on a shifted tail (finding 7)', () => {
    expect(() => {
      assertJoinedAudioDuration('/media/video.mov', 2.5, 2.51, 0.04);
    }).not.toThrow();

    for (const actual of [3.5, null]) {
      let error: unknown;
      try {
        assertJoinedAudioDuration('/media/video.mov', 2.5, actual, 0.04);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CutwrightError);
      expect((error as CutwrightError).finding.code).toBe('CR-E3101');
      expect((error as CutwrightError).finding.data).toMatchObject({
        outputPath: '/media/video.mov',
        expectedDurationSeconds: 2.5,
        actualDurationSeconds: actual,
      });
    }
  });

  it('joins skewed-audio parts on their picture boundaries: trimmed tail, padded short part (finding 7)', async () => {
    const params = IngestParamsSchema.parse({
      sourceId: 'A',
      parts: [longTailClip, shortTailClip],
      rate: { num: 30, den: 1 },
    });
    const { ctx, tmpDir } = makeContext(params, { source: fileAsset(longTailClip) });

    const assets = await ingestNode.execute(ctx);

    expect(countVideoFrames(assets.video.path)).toBe(60);
    expect(readSources(tmpDir).sources[0]?.parts.map((part) => part.frames)).toEqual([30, 30]);

    const joined = await probeMedia(assets.video.path);
    expect(joined.durationSeconds).toBeCloseTo(2, 1);
    expect(joined.audio?.durationSeconds).toBeCloseTo(2, 1);

    // Audio markers: at 1.05 s the second part's 880 Hz tone must
    // already be sounding (the first part's 440 Hz tail was trimmed
    // at its 1 s picture boundary), and at 1.7 s the second part's
    // short audio (ended at 1.4 s) must be silence padding.
    const samples = decodeAudioSamples(assets.video.path);
    const secondPart = audioWindowStats(samples, 1.05, 0.3);
    expect(secondPart.frequencyHz).toBeGreaterThan(800);
    expect(secondPart.frequencyHz).toBeLessThan(960);
    expect(secondPart.rms).toBeGreaterThan(1000);
    const paddedTail = audioWindowStats(samples, 1.7, 0.25);
    expect(paddedTail.rms).toBeLessThan(500);
  }, 180_000);

  it('throws CR-E3001 for a missing source and leaves no output behind', async () => {
    const missing = join(scratchDir, 'does-not-exist.mp4');
    const params = IngestParamsSchema.parse({ sourceId: 'A', path: missing });
    const { ctx, tmpDir, outDir } = makeContext(params, { source: fileAsset(missing) });

    await expect(ingestNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3001' },
    });
    expect(readdirSync(tmpDir)).toEqual([]);
    expect(readdirSync(outDir)).toEqual([]);
    expect(existsSync(join(tmpDir, 'video.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3002 for a corrupt source file', async () => {
    const corrupt = join(scratchDir, 'corrupt.mp4');
    writeFileSync(corrupt, 'this is not media');
    const params = IngestParamsSchema.parse({ sourceId: 'A', path: corrupt });
    const { ctx, tmpDir, outDir } = makeContext(params, { source: fileAsset(corrupt) });

    await expect(ingestNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
    expect(readdirSync(tmpDir)).toEqual([]);
    expect(readdirSync(outDir)).toEqual([]);
  }, 60_000);

  it('throws CR-E3002 when parts disagree on size and leaves no output', async () => {
    const params = IngestParamsSchema.parse({
      sourceId: 'A',
      parts: [partA, mismatchedClip],
      rate: { num: 30, den: 1 },
    });
    const { ctx, tmpDir, outDir } = makeContext(params, { source: fileAsset(partA) });

    await expect(ingestNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
    expect(readdirSync(tmpDir)).toEqual([]);
    expect(readdirSync(outDir)).toEqual([]);
  }, 60_000);

  it('throws CR-E2001 when no source is given at all', async () => {
    const params = IngestParamsSchema.parse({ sourceId: 'A' });
    const { ctx } = makeContext(params, {});

    await expect(ingestNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);
});
