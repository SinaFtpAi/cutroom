import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';

import {
  SFX_MEMORY_MB as INDEX_SFX_MEMORY_MB,
  SfxParamsSchema as IndexSfxParamsSchema,
  buildSfxArgs as indexBuildSfxArgs,
  createSfxNode as indexCreateSfxNode,
  findPeakSample as indexFindPeakSample,
  isSoundCredited as indexIsSoundCredited,
  measureSfxPeak as indexMeasureSfxPeak,
  resolveSfxAnchorFrame as indexResolveSfxAnchorFrame,
  resolveSfxSoundFile as indexResolveSfxSoundFile,
  sfxNode as indexSfxNode,
  sfxPlacementForPeak as indexSfxPlacementForPeak,
} from '../src/index.js';
import {
  SFX_MEMORY_MB,
  SfxParamsSchema,
  assertSfxOutput,
  buildSfxArgs,
  createSfxNode,
  findPeakSample,
  isSoundCredited,
  measureSfxPeak,
  resolveSfxAnchorFrame,
  resolveSfxSoundFile,
  sfxNode,
  sfxPlacementForPeak,
} from '../src/sfx.js';
import type { SfxParams } from '../src/sfx.js';

/**
 * Tests for the `sfx` node kind (task P6.03): anchored sound-effect cues
 * resolved from the workspace `sound/sfx/` library (with its credits
 * file), placed by each sample's measured peak rather than its file
 * start, at gains in decibels. The placement proof runs the real node
 * on synthetic fixtures and reads the placed peak back out of the
 * decoded output, so the 1 ms claim is measured, not assumed.
 */

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Silent-audio video: 320x240 at 30 fps for 3 seconds (90 frames). */
let silentVideo = '';
/** Library folder holding the generated click sample and its credits. */
let libraryDir = '';
/** Click sample: 0.3 s silence, a 50 ms 1 kHz burst at 0.9, then silence. */
let clickSample = '';

/** Frame rate of every fixture, frames per second. */
const FIXTURE_FPS = 30;
/** Exact number of frames every fixture video holds. */
const FIXTURE_FRAME_COUNT = 90;

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateMedia(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 120_000 });
  expect(run.status, `${label} generation failed: ${run.stderr.slice(-1000)}`).toBe(0);
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-sfx-'));
  silentVideo = join(scratchDir, 'silent.mp4');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=30:d=3',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'pcm_s16le',
      '-shortest',
      silentVideo,
    ],
    'silent video',
  );
  libraryDir = join(scratchDir, 'sound', 'sfx');
  mkdirSync(join(libraryDir, 'bank'), { recursive: true });
  clickSample = join(libraryDir, 'bank', 'click-soft.wav');
  generateMedia(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=mono:d=0.3',
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=0.9*sin(2*PI*1000*t):d=0.05:s=48000:c=mono',
      '-filter_complex',
      '[0:a][1:a]concat=n=2:v=0:a=1,apad=whole_dur=1[out]',
      '-map',
      '[out]',
      '-c:a',
      'pcm_s16le',
      clickSample,
    ],
    'click sample',
  );
  writeFileSync(
    join(libraryDir, 'credits.txt'),
    'click-soft: fixture click made locally, no licence needed\n',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

/** Per-test temp folders for node runs and library fixtures. */
let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-sfx-case-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @returns The asset.
 */
function videoAsset(path: string): Asset {
  return {
    key: 'video-asset-key',
    type: 'video',
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'composite', kind: 'composite', kindVersion: '1', inputs: [] },
  };
}

/**
 * Fake locks that resolve immediately, for node contexts in tests.
 */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds a node context with captured logs and findings.
 *
 * @param params - Validated sfx params for the context.
 * @param inputs - Input assets keyed by port name.
 * @returns The context plus the arrays its sinks fill.
 */
function fakeContext(
  params: SfxParams,
  inputs: Record<string, Asset>,
): { context: NodeContext<SfxParams>; logs: string[]; findings: Finding[] } {
  const logs: string[] = [];
  const findings: Finding[] = [];
  const record =
    (levelMessage: string) =>
    (message: string): void => {
      logs.push(`${levelMessage}: ${message}`);
    };
  const log: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
  mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
  mkdirSync(join(tempDirectory, 'out'), { recursive: true });
  const context: NodeContext<SfxParams> = {
    params,
    inputs,
    tmpDir: join(tempDirectory, 'tmp'),
    outDir: join(tempDirectory, 'out'),
    rate: { num: FIXTURE_FPS, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (findingToAdd: Finding): void => {
        findings.push(findingToAdd);
      },
    },
    locks: fakeLocks,
  };
  return { context, logs, findings };
}

/**
 * Runs a closure expected to throw a `CutwrightError` and returns it.
 *
 * @param run - Call expected to throw, or the rejected promise.
 * @returns The thrown error.
 */
async function thrownError(run: (() => unknown) | Promise<unknown>): Promise<CutwrightError> {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

/**
 * Decodes one audio file to mono float samples at 48 kHz for reading
 * placed peaks back in tests.
 *
 * @param path - Media file to decode.
 * @returns The decoded samples.
 */
function decodeSamples(path: string): Float32Array {
  const rawPath = join(tempDirectory, 'decoded.raw');
  const run = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      path,
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      'f32le',
      rawPath,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `decode failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const bytes = readFileSync(rawPath);
  const samples = new Float32Array(bytes.length / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getFloat32(index * 4, true);
  }
  return samples;
}

/**
 * Parses sfx params with the given cue list and library overrides.
 *
 * @param sfx - Cue list to parse.
 * @param extra - Extra top-level params (libraryDir, tables).
 * @returns The parsed params.
 */
function parseParams(sfx: readonly object[], extra: Record<string, unknown> = {}): SfxParams {
  return SfxParamsSchema.parse({ sfx, libraryDir, ...extra });
}

describe('SfxParamsSchema', () => {
  it('defaults the library to sound/sfx and empty anchor tables', () => {
    const params = SfxParamsSchema.parse({
      sfx: [{ at: { frame: 60 }, sound: 'click-soft', gainDb: -18 }],
    });
    expect(params.libraryDir).toBe('sound/sfx');
    expect(params.segments).toEqual([]);
    expect(params.markers).toEqual([]);
    expect(params.words).toEqual([]);
    expect(params.creditsPath).toBeUndefined();
  });

  it('rejects an anchor with two anchor kinds', () => {
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1, segment: 'L01' }, sound: 'click-soft', gainDb: -18 }],
      }),
    ).toThrow();
  });

  it('rejects a word anchor naming no segment', () => {
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [{ at: { word: 'go' }, sound: 'click-soft', gainDb: -18 }],
      }),
    ).toThrow();
  });

  it('rejects occurrence and segmentEnd beside the wrong anchor kind', () => {
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1, occurrence: 1 }, sound: 'click-soft', gainDb: -18 }],
      }),
    ).toThrow();
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1, segmentEnd: true }, sound: 'click-soft', gainDb: -18 }],
      }),
    ).toThrow();
  });

  it('bounds gainDb to the -96 to 96 dB band the builder enforces', () => {
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1 }, sound: 'click-soft', gainDb: 97 }],
      }),
    ).toThrow();
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1 }, sound: 'click-soft', gainDb: -97 }],
      }),
    ).toThrow();
    expect(
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1 }, sound: 'click-soft', gainDb: 96 }],
      }).sfx[0]?.gainDb,
    ).toBe(96);
    expect(
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1 }, sound: 'click-soft', gainDb: -96 }],
      }).sfx[0]?.gainDb,
    ).toBe(-96);
  });

  it('rejects a non-finite gain and unknown params', () => {
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [{ at: { frame: 1 }, sound: 'click-soft', gainDb: Number.POSITIVE_INFINITY }],
      }),
    ).toThrow();
    expect(() => SfxParamsSchema.parse({ sfx: [], bogus: 1 })).toThrow();
  });

  it('rejects a segment whose end does not follow its start', () => {
    expect(() =>
      SfxParamsSchema.parse({
        sfx: [],
        segments: [{ id: 'L01', startFrame: 90, endFrame: 30 }],
      }),
    ).toThrow();
  });
});

describe('resolveSfxAnchorFrame', () => {
  const tables = {
    segments: [{ id: 'L01', startFrame: 30, endFrame: 90 }],
    markers: [{ name: 'intro', frame: 15 }],
    words: [
      { segmentId: 'L01', text: 'go', frame: 40 },
      { segmentId: 'L01', text: 'go', frame: 55 },
      { segmentId: 'L01', text: 'stop', frame: 70 },
    ],
  };

  it('passes a frame anchor through unchanged', () => {
    expect(resolveSfxAnchorFrame({ frame: 61 }, tables)).toBe(61);
  });

  it('resolves a segment anchor to its start, or its end with segmentEnd', () => {
    expect(resolveSfxAnchorFrame({ segment: 'L01' }, tables)).toBe(30);
    expect(resolveSfxAnchorFrame({ segment: 'L01', segmentEnd: true }, tables)).toBe(90);
  });

  it('resolves a marker anchor to the marker frame', () => {
    expect(resolveSfxAnchorFrame({ marker: 'intro' }, tables)).toBe(15);
  });

  it('resolves a word anchor by segment, word and occurrence', () => {
    expect(resolveSfxAnchorFrame({ word: 'go', segment: 'L01' }, tables)).toBe(40);
    expect(resolveSfxAnchorFrame({ word: 'go', segment: 'L01', occurrence: 1 }, tables)).toBe(55);
    expect(resolveSfxAnchorFrame({ word: 'stop', segment: 'L01' }, tables)).toBe(70);
  });

  it('refuses anchors it cannot resolve with CR-E3003', async () => {
    const unknownSegment = await thrownError(() =>
      resolveSfxAnchorFrame({ segment: 'L09' }, tables, 'sfx[0]'),
    );
    expect(unknownSegment.finding.code).toBe('CR-E3003');
    expect(unknownSegment.finding.message).toContain('L09');
    expect(unknownSegment.finding.message).toContain('sfx[0]');

    const unknownMarker = await thrownError(() =>
      resolveSfxAnchorFrame({ marker: 'nope' }, tables),
    );
    expect(unknownMarker.finding.code).toBe('CR-E3003');

    const missingWord = await thrownError(() =>
      resolveSfxAnchorFrame({ word: 'halt', segment: 'L01' }, tables),
    );
    expect(missingWord.finding.code).toBe('CR-E3003');

    const occurrenceTooFar = await thrownError(() =>
      resolveSfxAnchorFrame({ word: 'go', segment: 'L01', occurrence: 5 }, tables),
    );
    expect(occurrenceTooFar.finding.code).toBe('CR-E3003');
  });
});

describe('sfx library and credits', () => {
  it('credits a sound by its stem or file name token, not by substring', () => {
    const credits = 'click-soft: made locally; other.wav: reused recording\n';
    expect(isSoundCredited(credits, 'click-soft')).toBe(true);
    expect(isSoundCredited(credits, 'other')).toBe(true);
    expect(isSoundCredited(credits, 'missing')).toBe(false);
    expect(isSoundCredited(credits, 'click')).toBe(false);
  });

  it('credits a sound named by a path token, by its basename stem', () => {
    // The rec bank lists path tokens (`pop/<file>.mp3`); the stem must
    // be compared against the token's basename, not the whole token.
    const credits = 'pop/6ff2d0e8-pop-5.mp3: rec bank recording\n';
    expect(isSoundCredited(credits, '6ff2d0e8-pop-5')).toBe(true);
    expect(isSoundCredited(credits, '6ff2d0e8-pop')).toBe(false);
    expect(isSoundCredited('pop/6ff2d0e8-pop-5: rec\n', '6ff2d0e8-pop-5')).toBe(true);
  });

  it('resolves a sound name to the one library file with that stem', async () => {
    const resolved = await resolveSfxSoundFile('click-soft', libraryDir);
    expect(resolved.filePath).toBe(clickSample);
    expect(resolved.stem).toBe('click-soft');
  });

  it('resolves a file name and a library-relative path', async () => {
    expect((await resolveSfxSoundFile('click-soft.wav', libraryDir)).filePath).toBe(clickSample);
    expect((await resolveSfxSoundFile('bank/click-soft.wav', libraryDir)).filePath).toBe(
      clickSample,
    );
  });

  it('refuses a sound the library does not carry', async () => {
    const error = await thrownError(() => resolveSfxSoundFile('no-such-sound', libraryDir));
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('no-such-sound');
  });

  it('refuses an ambiguous stem carried in two files', async () => {
    writeFileSync(join(libraryDir, 'click-soft.mp3'), 'not audio');
    const error = await thrownError(() => resolveSfxSoundFile('click-soft', libraryDir));
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('more than one');
    rmSync(join(libraryDir, 'click-soft.mp3'));
  });

  it('refuses a path that escapes the library', async () => {
    const error = await thrownError(() => resolveSfxSoundFile('../outside.wav', libraryDir));
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('outside');
  });

  it('refuses an absolute path outside the library and accepts one inside it', async () => {
    // Audit #1, major 4: an absolute sound used to skip every library
    // check, so an edit could decode any readable file on the machine.
    const outsideSample = join(scratchDir, 'outside-absolute.wav');
    writeFileSync(outsideSample, 'not audio');
    try {
      const error = await thrownError(() => resolveSfxSoundFile(outsideSample, libraryDir));
      expect(error.finding.code).toBe('CR-E3003');
      expect(error.finding.data).toMatchObject({ reason: 'escapes-library' });
      expect((await resolveSfxSoundFile(clickSample, libraryDir)).filePath).toBe(clickSample);
    } finally {
      rmSync(outsideSample);
    }
  });

  it('refuses a library symlink to a file outside the library', async () => {
    // A link inside the library passes the written-path check, so the
    // real path decides, for both the path form and the stem match.
    const outsideSample = join(scratchDir, 'outside-linked.wav');
    writeFileSync(outsideSample, 'not audio');
    const linkPath = join(libraryDir, 'bank', 'linked-hit.wav');
    symlinkSync(outsideSample, linkPath);
    try {
      for (const sound of ['bank/linked-hit.wav', linkPath, 'linked-hit']) {
        const error = await thrownError(() => resolveSfxSoundFile(sound, libraryDir));
        expect(error.finding.code).toBe('CR-E3003');
        expect(error.finding.data).toMatchObject({ reason: 'symlink-escapes-library' });
      }
    } finally {
      rmSync(linkPath);
      rmSync(outsideSample);
    }
  });

  it('refuses a sound reached through a symlinked folder outside the library', async () => {
    const outsideFolder = join(scratchDir, 'outside-bank');
    mkdirSync(outsideFolder, { recursive: true });
    writeFileSync(join(outsideFolder, 'far-hit.wav'), 'not audio');
    const linkFolder = join(libraryDir, 'linked-bank');
    symlinkSync(outsideFolder, linkFolder);
    try {
      const error = await thrownError(() =>
        resolveSfxSoundFile('linked-bank/far-hit.wav', libraryDir),
      );
      expect(error.finding.code).toBe('CR-E3003');
      expect(error.finding.data).toMatchObject({ reason: 'symlink-escapes-library' });
    } finally {
      rmSync(linkFolder);
      rmSync(outsideFolder, { recursive: true });
    }
  });

  it('refuses a dangling library symlink and reports a missing path as not found', async () => {
    const linkPath = join(libraryDir, 'bank', 'dangling-hit.wav');
    symlinkSync(join(scratchDir, 'never-written.wav'), linkPath);
    try {
      const danglingError = await thrownError(() =>
        resolveSfxSoundFile('bank/dangling-hit.wav', libraryDir),
      );
      expect(danglingError.finding.code).toBe('CR-E3003');
      expect(danglingError.finding.data).toMatchObject({ reason: 'symlink-unresolved' });
    } finally {
      rmSync(linkPath);
    }
    const missingError = await thrownError(() =>
      resolveSfxSoundFile('bank/missing-hit.wav', libraryDir),
    );
    expect(missingError.finding.data).toMatchObject({ reason: 'sound-not-found' });
  });

  it('accepts a sound when the library folder itself is reached through a symlink', async () => {
    // Real paths are compared on both sides, so a linked workspace
    // library still resolves its own sounds.
    const linkedLibrary = join(scratchDir, 'linked-library');
    symlinkSync(libraryDir, linkedLibrary);
    try {
      const resolved = await resolveSfxSoundFile('bank/click-soft.wav', linkedLibrary);
      expect(resolved.filePath).toBe(join(linkedLibrary, 'bank', 'click-soft.wav'));
    } finally {
      rmSync(linkedLibrary);
    }
  });
});

describe('peak measurement', () => {
  it('finds the earliest loudest sample', () => {
    expect(findPeakSample([0, 0.5, -0.5, 0.25])).toEqual({ index: 1, amplitude: 0.5 });
    expect(findPeakSample([])).toBeNull();
  });

  it('measures the fixture click peak after its quiet head', async () => {
    const measured = await measureSfxPeak(clickSample, {
      tmpDir: tempDirectory,
      signal: new AbortController().signal,
    });
    // The burst starts at 0.3 s; its first 1 kHz crest lands a quarter
    // period (0.25 ms) later, and the burst peaks at 0.9.
    expect(Math.abs(measured.peakSeconds - 0.30025)).toBeLessThanOrEqual(0.001);
    expect(Math.abs(measured.peakAmplitude - 0.9)).toBeLessThanOrEqual(0.01);
    expect(measured.sampleRate).toBe(48000);
  });

  it('refuses a silent sample, which has no peak to place', async () => {
    const silentPath = join(tempDirectory, 'silent.wav');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=mono:d=0.5',
        '-c:a',
        'pcm_s16le',
        silentPath,
      ],
      'silent sample',
    );
    const error = await thrownError(() =>
      measureSfxPeak(silentPath, { tmpDir: tempDirectory, signal: new AbortController().signal }),
    );
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('silent');
  });

  it('splits an anchor before the peak into a trim plus a zero delay', () => {
    const late = sfxPlacementForPeak(2, 0.30025);
    expect(late.delaySeconds).toBeCloseTo(1.69975, 9);
    expect(late.trimStartSeconds).toBe(0);
    const early = sfxPlacementForPeak(0.1, 0.30025);
    expect(early.delaySeconds).toBe(0);
    expect(early.trimStartSeconds).toBeCloseTo(0.20025, 9);
  });
});

describe('buildSfxArgs', () => {
  const firstPlacement = {
    filePath: '/lib/click-soft.wav',
    gainDb: -18,
    delaySeconds: 1.69975,
    trimStartSeconds: 0,
  };
  const baseOptions = {
    videoPath: '/media/in.mp4',
    outputPath: '/media/out.mov',
    placements: [firstPlacement],
    sampleRate: 48000,
    channels: 2,
    frameCount: FIXTURE_FRAME_COUNT,
    frameRate: { num: FIXTURE_FPS, den: 1 },
    hasVideo: true,
  };

  it('mixes placements at their dB gains with millisecond delays', () => {
    const args = buildSfxArgs(baseOptions);
    const graph = args.join(' ');
    expect(graph).toContain('volume=-18dB');
    expect(graph).toContain('adelay=1700|1700');
    expect(graph).toContain('amix=inputs=2:duration=first:normalize=0');
    expect(graph).toContain('-c:v copy');
    expect(graph).toContain('-c:a pcm_f32le');
    expect(graph).toContain('-frames:v 90');
    expect(graph).toContain('-map_metadata -1');
    expect(graph).not.toContain('atrim=');
  });

  it('reads the soundtrack from the wired voice input when present (finding 2)', () => {
    const args = buildSfxArgs({ ...baseOptions, voicePath: '/media/voice.wav' });
    const graph = args.join(' ');
    // Input order is video, voice, then placements; the voice branch
    // reads input 1 and the first placement input 2.
    expect(graph).toContain('-i /media/in.mp4 -i /media/voice.wav -i /lib/click-soft.wav');
    expect(graph).toContain('[1:a]asetpts=PTS-STARTPTS');
    expect(graph).toContain('[2:a]');
    expect(graph).toContain('-map 0:v:0');
  });

  it('trims the sample head when the peak must land before the file start', () => {
    const args = buildSfxArgs({
      ...baseOptions,
      placements: [
        { filePath: '/lib/click-soft.wav', gainDb: -12, delaySeconds: 0, trimStartSeconds: 0.25 },
      ],
    });
    const graph = args.join(' ');
    expect(graph).toContain('atrim=start=0.25');
    expect(graph).toContain('adelay=0|0');
  });

  it('refuses invalid placements and stream shapes', async () => {
    const badGain = await thrownError(() =>
      buildSfxArgs({
        ...baseOptions,
        placements: [{ ...firstPlacement, gainDb: Number.NaN }],
      }),
    );
    expect(badGain.finding.code).toBe('CR-E3003');

    const badChannels = await thrownError(() => buildSfxArgs({ ...baseOptions, channels: 3 }));
    expect(badChannels.finding.code).toBe('CR-E3003');

    const zeroFrames = await thrownError(() => buildSfxArgs({ ...baseOptions, frameCount: 0 }));
    expect(zeroFrames.finding.code).toBe('CR-E3101');
  });
});

describe('sfx node kind', () => {
  it('declares the planned video ports and deterministic resources', () => {
    expect(sfxNode.kind).toBe('sfx');
    expect(sfxNode.version).toBe('1');
    expect(sfxNode.inputs).toEqual({ video: 'video' });
    expect(sfxNode.optionalInputs).toEqual({ voice: 'audio' });
    expect(sfxNode.outputs).toEqual({ video: 'video' });
    expect(sfxNode.deterministic).toBe(true);
    expect(sfxNode.resources).toEqual({ memoryMb: 512 });
    expect(SFX_MEMORY_MB).toBe(512);
  });

  it('re-exports the same values from the package index', () => {
    expect(indexSfxNode).toBe(sfxNode);
    expect(indexCreateSfxNode).toBe(createSfxNode);
    expect(IndexSfxParamsSchema).toBe(SfxParamsSchema);
    expect(indexBuildSfxArgs).toBe(buildSfxArgs);
    expect(indexFindPeakSample).toBe(findPeakSample);
    expect(indexIsSoundCredited).toBe(isSoundCredited);
    expect(indexMeasureSfxPeak).toBe(measureSfxPeak);
    expect(indexResolveSfxAnchorFrame).toBe(resolveSfxAnchorFrame);
    expect(indexResolveSfxSoundFile).toBe(resolveSfxSoundFile);
    expect(indexSfxPlacementForPeak).toBe(sfxPlacementForPeak);
    expect(INDEX_SFX_MEMORY_MB).toBe(SFX_MEMORY_MB);
  });

  it('refuses to run without the video input', async () => {
    const params = parseParams([{ at: { frame: 60 }, sound: 'click-soft', gainDb: -12 }]);
    const { context } = fakeContext(params, {});
    const error = await thrownError(sfxNode.execute(context));
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('video');
  });

  it('places the measured peak within 1 ms of a frame anchor at its dB gain', async () => {
    const params = parseParams([{ at: { frame: 60 }, sound: 'click-soft', gainDb: -12 }]);
    const { context, findings } = fakeContext(params, { video: videoAsset(silentVideo) });

    const assets = await sfxNode.execute(context);

    expect(assets.video.type).toBe('video');
    expect(assets.video.producedBy).toEqual({
      node: 'sfx',
      kind: 'sfx',
      kindVersion: '1',
      inputs: ['video-asset-key'],
    });
    // Probe info findings (for example the Apple Log verdict) are
    // forwarded like every sibling node; none may be an error.
    expect(findings.every((item) => item.severity !== 'error')).toBe(true);
    const samples = decodeSamples(assets.video.path);
    const peak = findPeakSample(samples);
    expect(peak).not.toBeNull();
    const peakSeconds = (peak?.index ?? 0) / 48000;
    // Frame 60 at 30 fps is exactly 2.0 s; a file-start placement
    // would land the peak 0.3 s late and fail this bound.
    expect(Math.abs(peakSeconds - 2)).toBeLessThanOrEqual(0.001);
    // 0.9 source peak at -12 dB is 0.9 * 10^(-12/20) = 0.2257.
    expect(Math.abs((peak?.amplitude ?? 0) - 0.2257)).toBeLessThanOrEqual(0.02);
    const probe = await probeMedia(assets.video.path);
    expect(Number(probe.durationFrames)).toBe(FIXTURE_FRAME_COUNT);
    expect(probe.audio?.codecName).toBe('pcm_f32le');
  });

  it('muxes the wired voice onto a silent picture (finding 2)', async () => {
    // The compiled picture chain (base, composite) carries no audio
    // stream, so sfx used to refuse every real run with CR-E3002.
    // With the processed voice wired, the output carries that
    // soundtrack instead.
    const silentPicture = join(tempDirectory, 'picture-only.mp4');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=320x240:r=30:d=3',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        silentPicture,
      ],
      'silent picture',
    );
    const voicePath = join(tempDirectory, 'voice.wav');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'aevalsrc=0.5*sin(2*PI*440*t):d=3:s=48000:c=mono',
        '-c:a',
        'pcm_s16le',
        voicePath,
      ],
      'voice tone',
    );
    const voice: Asset = { ...videoAsset(voicePath), key: 'voice-asset-key', type: 'audio' };
    const { context } = fakeContext(parseParams([]), {
      video: videoAsset(silentPicture),
      voice,
    });
    const assets = await sfxNode.execute(context);
    expect(assets.video.producedBy.inputs).toEqual(['video-asset-key', 'voice-asset-key']);
    const probe = await probeMedia(assets.video.path);
    expect(probe.audio?.codecName).toBe('pcm_f32le');
    expect(Number(probe.durationFrames)).toBe(FIXTURE_FRAME_COUNT);
    const peak = findPeakSample(decodeSamples(assets.video.path));
    expect(peak?.amplitude ?? 0).toBeGreaterThan(0.4);
  });

  it('places a segment-anchored peak at the segment start', async () => {
    const params = parseParams([{ at: { segment: 'L01' }, sound: 'click-soft', gainDb: -12 }], {
      segments: [{ id: 'L01', startFrame: 30, endFrame: 90 }],
    });
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });

    const assets = await sfxNode.execute(context);

    const samples = decodeSamples(assets.video.path);
    const peak = findPeakSample(samples);
    const peakSeconds = (peak?.index ?? 0) / 48000;
    expect(Math.abs(peakSeconds - 1)).toBeLessThanOrEqual(0.001);
  });

  it('trims the sample head when the anchor lands before the peak offset', async () => {
    const params = parseParams([{ at: { frame: 3 }, sound: 'click-soft', gainDb: -12 }]);
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });

    const assets = await sfxNode.execute(context);

    const samples = decodeSamples(assets.video.path);
    const peak = findPeakSample(samples);
    const peakSeconds = (peak?.index ?? 0) / 48000;
    expect(Math.abs(peakSeconds - 0.1)).toBeLessThanOrEqual(0.001);
  });

  it('refuses a sound with no library file or no credit record', async () => {
    const missingParams = parseParams([{ at: { frame: 60 }, sound: 'no-such-sound', gainDb: -12 }]);
    const missing = fakeContext(missingParams, { video: videoAsset(silentVideo) });
    const missingError = await thrownError(sfxNode.execute(missing.context));
    expect(missingError.finding.code).toBe('CR-E3003');
    expect(missingError.finding.message).toContain('no-such-sound');

    // A second library whose credits file never mentions the click.
    const uncreditedDir = join(tempDirectory, 'uncredited');
    mkdirSync(uncreditedDir, { recursive: true });
    writeFileSync(join(uncreditedDir, 'click-soft.wav'), readFileSync(clickSample));
    writeFileSync(join(uncreditedDir, 'credits.txt'), 'someone else: a different sound\n');
    const uncreditedParams = parseParams(
      [{ at: { frame: 60 }, sound: 'click-soft', gainDb: -12 }],
      { libraryDir: uncreditedDir },
    );
    const uncredited = fakeContext(uncreditedParams, { video: videoAsset(silentVideo) });
    const creditError = await thrownError(sfxNode.execute(uncredited.context));
    expect(creditError.finding.code).toBe('CR-E3003');
    expect(creditError.finding.message).toContain('click-soft');
    expect(creditError.finding.message).toContain('credits');
  });

  it('credits sounds from the nearest per-folder credits file (forge comma list)', async () => {
    // The forge bank carries its own CREDITS.txt as a comma list and no
    // root credits file exists; a root-only lookup never sees it.
    const bankDir = join(tempDirectory, 'forge-lib', 'forge');
    mkdirSync(bankDir, { recursive: true });
    writeFileSync(join(bankDir, 'forge-hit.wav'), readFileSync(clickSample));
    writeFileSync(join(bankDir, 'CREDITS.txt'), 'forge-hit, other-hit: forge bank\n');
    const params = parseParams([{ at: { frame: 60 }, sound: 'forge-hit', gainDb: -12 }], {
      libraryDir: join(tempDirectory, 'forge-lib'),
    });
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });
    const assets = await sfxNode.execute(context);
    expect(assets.video.type).toBe('video');
  });

  it('credits sounds from a parent folder credits file by path token (rec layout)', async () => {
    // rec/pop/ holds the file; rec/CREDITS.txt lists `pop/<file>.mp3`
    // style path tokens, found by walking up from the sound folder.
    const popDir = join(tempDirectory, 'rec-lib', 'rec', 'pop');
    mkdirSync(popDir, { recursive: true });
    writeFileSync(join(popDir, '6ff2d0e8-pop-5.wav'), readFileSync(clickSample));
    writeFileSync(
      join(tempDirectory, 'rec-lib', 'rec', 'CREDITS.txt'),
      'pop/6ff2d0e8-pop-5.wav: rec bank\n',
    );
    const params = parseParams([{ at: { frame: 60 }, sound: '6ff2d0e8-pop-5', gainDb: -12 }], {
      libraryDir: join(tempDirectory, 'rec-lib'),
    });
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });
    const assets = await sfxNode.execute(context);
    expect(assets.video.type).toBe('video');
  });

  it('uses only the nearest credits file, not a farther one that credits the sound', async () => {
    const bankDir = join(tempDirectory, 'nested-lib', 'bank');
    mkdirSync(bankDir, { recursive: true });
    writeFileSync(join(bankDir, 'click-soft.wav'), readFileSync(clickSample));
    writeFileSync(join(bankDir, 'credits.txt'), 'someone else: a different sound\n');
    writeFileSync(join(tempDirectory, 'nested-lib', 'credits.txt'), 'click-soft: root credit\n');
    const params = parseParams([{ at: { frame: 60 }, sound: 'click-soft', gainDb: -12 }], {
      libraryDir: join(tempDirectory, 'nested-lib'),
    });
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });
    const error = await thrownError(sfxNode.execute(context));
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('click-soft');
    expect(error.finding.message).toContain('credits');
  });

  it('resolves a relative creditsPath against the library folder, not the cwd', async () => {
    const altDir = join(tempDirectory, 'alt-lib');
    mkdirSync(altDir, { recursive: true });
    writeFileSync(join(altDir, 'click-soft.wav'), readFileSync(clickSample));
    writeFileSync(join(altDir, 'ALT-CREDITS.txt'), 'click-soft: alt credits\n');
    const params = parseParams([{ at: { frame: 60 }, sound: 'click-soft', gainDb: -12 }], {
      libraryDir: altDir,
      creditsPath: 'ALT-CREDITS.txt',
    });
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });
    const assets = await sfxNode.execute(context);
    expect(assets.video.type).toBe('video');
  });

  it('refuses a cue anchored at or past the last frame before resolving sounds', async () => {
    // Frame 90 is exactly the 90-frame fixture duration: the hit would
    // be delayed past the voice and truncated by the first-duration
    // mix, so the node must refuse. The missing sound proves the
    // refusal happens before any sound resolution or peak decode.
    const params = parseParams([
      { at: { frame: FIXTURE_FRAME_COUNT }, sound: 'no-such-sound', gainDb: -12 },
    ]);
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });
    const error = await thrownError(sfxNode.execute(context));
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('sfx[0]');
    expect(error.finding.message).toContain(String(FIXTURE_FRAME_COUNT));
    expect(error.finding.message).toContain('frames');
  });

  it('refuses a past-end cue even when an earlier cue is valid', async () => {
    const params = parseParams([
      { at: { frame: 60 }, sound: 'click-soft', gainDb: -12 },
      { at: { frame: 999 }, sound: 'click-soft', gainDb: -12 },
    ]);
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });
    const error = await thrownError(sfxNode.execute(context));
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('sfx[1]');
    expect(error.finding.message).toContain('999');
    expect(error.finding.message).toContain(String(FIXTURE_FRAME_COUNT));
  });

  it('refuses a non mono/stereo soundtrack before resolving any cue sound', async () => {
    const surroundPath = join(tempDirectory, 'surround.mov');
    generateMedia(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=320x240:r=30:d=1',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=5.1:d=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'pcm_s16le',
        '-shortest',
        surroundPath,
      ],
      'surround video',
    );
    // The missing sound would fail first if cue resolution ran before
    // the channel check; the channel refusal must win.
    const params = parseParams([{ at: { frame: 10 }, sound: 'no-such-sound', gainDb: -12 }]);
    const { context } = fakeContext(params, { video: videoAsset(surroundPath) });
    const error = await thrownError(sfxNode.execute(context));
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('channels');
  });

  it('passes the input through with no cues', async () => {
    const params = parseParams([]);
    const { context } = fakeContext(params, { video: videoAsset(silentVideo) });

    const assets = await sfxNode.execute(context);

    const probe = await probeMedia(assets.video.path);
    expect(Number(probe.durationFrames)).toBe(FIXTURE_FRAME_COUNT);
    expect(probe.audio?.codecName).toBe('pcm_f32le');
    const samples = decodeSamples(assets.video.path);
    expect(findPeakSample(samples)?.amplitude ?? 0).toBeLessThanOrEqual(0.001);
  });

  it('guards the finished output frame count and audio codec', () => {
    expect(() => {
      assertSfxOutput({
        outputPath: '/media/out.mov',
        sourcePath: silentVideo,
        expectedFrameCount: FIXTURE_FRAME_COUNT,
        outputProbe: {
          path: '/media/out.mov',
          formatName: 'mov',
          durationSeconds: 1,
          durationFrames: 30 as never,
          frameRate: { num: FIXTURE_FPS, den: 1 },
          rotation: 0,
          width: 320,
          height: 240,
          color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
          hdr: 'none',
          appleLog: 'not-apple-log',
          video: {
            index: 0,
            codecName: 'h264',
            pixelFormat: 'yuv420p',
            width: 320,
            height: 240,
            rotation: 0,
            frameRate: { num: FIXTURE_FPS, den: 1 },
            durationSeconds: 1,
            durationFrames: 30 as never,
            reportedFrameCount: 30,
            color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
            hdr: 'none',
            appleLog: 'not-apple-log',
          },
          audio: {
            index: 1,
            codecName: 'pcm_f32le',
            sampleRate: 48000,
            channels: 2,
            channelLayout: 'stereo',
            durationSeconds: 1,
          },
          findings: [],
        },
      });
    }).toThrow();
  });
});
