import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext, Rate } from '@cutwright/core';
import { CutwrightError, toFrame } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CHAPTERS_MEMORY_MB,
  ChaptersParamsSchema,
  buildChaptersArgs,
  buildChaptersMetadata,
  chaptersNode,
  createChaptersNode,
  formatChapterTimestamp,
} from '../src/chapters.js';
import type { ChaptersParams } from '../src/chapters.js';
import { ExportQaParamsSchema, exportQaNode } from '../src/export-qa.js';
import { ThumbnailParamsSchema, thumbnailNode } from '../src/thumbnail.js';
import type { ThumbnailParams } from '../src/thumbnail.js';

/**
 * Tests for the `chapters` node kind (task P14.01, feature F-140):
 * chapters are embedded in the export metadata by stream copy, and a
 * JSON chapter list with YouTube description timestamps is stamped
 * beside the video. One long test proves the done-when story end to
 * end: a 10-minute synthetic 16:9 fixture gets chapters and a
 * thumbnail and passes export QA.
 */

/** Scratch folder holding generated clips, removed after the suite. */
let scratchDir = '';
/** Short 320x180 clip: 60 frames at 30 fps with tone. */
let shortClip = '';
/** Rate of the short clip and of the pure builder tests. */
const TEST_RATE: Rate = { num: 30, den: 1 };

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateClip(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 300_000 });
  expect(run.status, `${label} generation failed: ${run.stderr.slice(-1000)}`).toBe(0);
}

/**
 * Reads the chapters ffprobe reports for one file.
 *
 * @param path - Media file to inspect.
 * @returns Chapter starts in seconds and titles, in file order.
 */
function probeChapters(path: string): { startSeconds: number; title: string }[] {
  const run = spawnSync('ffprobe', ['-v', 'error', '-show_chapters', '-of', 'json', path], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const document = JSON.parse(run.stdout) as {
    chapters?: { start_time?: string; tags?: { title?: string } }[];
  };
  return (document.chapters ?? []).map((chapter) => ({
    startSeconds: Number(chapter.start_time),
    title: chapter.tags?.title ?? '',
  }));
}

/**
 * Reads the first video stream size of a file with ffprobe.
 *
 * @param path - Media file to inspect.
 * @returns Coded width and height of the first video stream.
 */
function videoSize(path: string): { width: number; height: number } {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const document = JSON.parse(run.stdout) as {
    streams?: { width?: number; height?: number }[];
  };
  const stream = document.streams?.[0];
  expect(stream, `no video stream in ${path}`).toBeDefined();
  return { width: stream?.width ?? 0, height: stream?.height ?? 0 };
}

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @returns The asset.
 */
function fileAsset(path: string): Asset {
  return {
    key: 'video-key',
    type: 'video',
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'encode-final', kind: 'encode', kindVersion: '1', inputs: [] },
  };
}

/**
 * Runs a builder expected to throw and returns the thrown error.
 *
 * @param run - Call expected to throw a `CutwrightError`.
 * @returns The thrown error.
 */
function thrownError(run: () => unknown): CutwrightError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

/**
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @param rate - Timeline rate the context reports.
 * @returns The context plus its findings and folders.
 */
function makeContext<P>(
  params: P,
  inputs: Record<string, Asset>,
  rate: NodeContext<P>['rate'] = TEST_RATE,
): { ctx: NodeContext<P>; findings: Finding[]; tmpDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-chapters-ctx-'));
  const tmpDir = join(root, 'tmp');
  mkdirSync(tmpDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<P> = {
    params,
    inputs,
    tmpDir,
    outDir: join(root, 'out'),
    rate,
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, findings, tmpDir };
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-chapters-'));
  shortClip = join(scratchDir, 'short.mp4');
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
      'testsrc2=size=320x180:rate=30:duration=2',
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
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      shortClip,
    ],
    'short clip',
  );
}, 300_000);

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('chapter timestamps', () => {
  it('formats YouTube description timestamps', () => {
    expect(formatChapterTimestamp(toFrame(0), TEST_RATE)).toBe('0:00');
    expect(formatChapterTimestamp(toFrame(1950), TEST_RATE)).toBe('1:05');
    expect(formatChapterTimestamp(toFrame(18_000), TEST_RATE)).toBe('10:00');
    expect(formatChapterTimestamp(toFrame(108_000), TEST_RATE)).toBe('1:00:00');
    expect(formatChapterTimestamp(toFrame(109_830), TEST_RATE)).toBe('1:01:01');
  });
});

describe('buildChaptersMetadata', () => {
  it('writes ffmetadata chapters with millisecond bounds and escaped titles', () => {
    const metadata = buildChaptersMetadata(
      [
        { title: 'Intro', startFrame: 0 },
        { title: 'Part; two = now', startFrame: 30 },
      ],
      toFrame(60),
      TEST_RATE,
    );
    expect(metadata).toContain(';FFMETADATA1');
    expect(metadata).toContain('TIMEBASE=1/1000');
    expect(metadata).toContain('START=0');
    expect(metadata).toContain('END=1000');
    expect(metadata).toContain('START=1000');
    expect(metadata).toContain('END=2000');
    expect(metadata).toContain('title=Part\\; two \\= now');
  });

  it('rejects a first chapter that does not start at frame zero', () => {
    const error = thrownError(() =>
      buildChaptersMetadata([{ title: 'Late', startFrame: 5 }], toFrame(60), TEST_RATE),
    );
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('start at frame 0');
  });

  it('rejects chapters that do not strictly increase', () => {
    const error = thrownError(() =>
      buildChaptersMetadata(
        [
          { title: 'One', startFrame: 0 },
          { title: 'Two', startFrame: 0 },
        ],
        toFrame(60),
        TEST_RATE,
      ),
    );
    expect(error.finding.code).toBe('CR-E3003');
  });

  it('rejects a chapter at or after the end of the video', () => {
    const error = thrownError(() =>
      buildChaptersMetadata(
        [
          { title: 'One', startFrame: 0 },
          { title: 'Two', startFrame: 60 },
        ],
        toFrame(60),
        TEST_RATE,
      ),
    );
    expect(error.finding.code).toBe('CR-E3003');
    expect(error.finding.message).toContain('inside the video');
  });

  it('rejects a blank title and an empty chapter list', () => {
    expect(thrownError(() => buildChaptersMetadata([], toFrame(60), TEST_RATE)).finding.code).toBe(
      'CR-E3003',
    );
    expect(
      thrownError(() =>
        buildChaptersMetadata([{ title: ' ', startFrame: 0 }], toFrame(60), TEST_RATE),
      ).finding.code,
    ).toBe('CR-E3003');
  });
});

describe('buildChaptersArgs', () => {
  it('copies streams and maps metadata from the chapters file', () => {
    const args = buildChaptersArgs({
      inputPath: '/in.mp4',
      metadataPath: '/chapters.txt',
      outputPath: '/out.mp4',
    });
    expect(args).toContain('-map_metadata');
    expect(args).toContain('1');
    expect(args).toContain('-c');
    expect(args).toContain('copy');
    expect(args.at(-1)).toBe('/out.mp4');
  });
});

describe('chapters node params', () => {
  it('defaults to no chapters and rejects an empty list', () => {
    expect(ChaptersParamsSchema.parse({ chapters: [{ title: 'A', startFrame: 0 }] })).toEqual({
      chapters: [{ title: 'A', startFrame: 0 }],
    });
    expect(() => ChaptersParamsSchema.parse({ chapters: [] })).toThrow();
    expect(() => ChaptersParamsSchema.parse({})).toThrow();
  });
});

describe('chapters node', () => {
  it('has the chapters kind contract', () => {
    expect(chaptersNode.kind).toBe('chapters');
    expect(chaptersNode.inputs).toEqual({ video: 'video' });
    expect(chaptersNode.outputs).toEqual({ video: 'video', chapters: 'json' });
    expect(chaptersNode.resources.memoryMb).toBe(CHAPTERS_MEMORY_MB);
    expect(createChaptersNode().kind).toBe('chapters');
  }, 60_000);

  it('embeds chapters by stream copy and stamps the JSON list', async () => {
    const params = ChaptersParamsSchema.parse({
      chapters: [
        { title: 'Intro', startFrame: 0 },
        { title: 'Second part', startFrame: 30 },
      ],
    });
    const { ctx } = makeContext<ChaptersParams>(params, { video: fileAsset(shortClip) });
    const assets = await chaptersNode.execute(ctx);
    expect(probeChapters(assets.video.path)).toEqual([
      { startSeconds: 0, title: 'Intro' },
      { startSeconds: 1, title: 'Second part' },
    ]);
    const list = JSON.parse(readFileSync(assets.chapters.path, 'utf8')) as {
      chapters: { title: string; timestamp: string }[];
    };
    expect(list.chapters).toEqual([
      expect.objectContaining({ title: 'Intro', timestamp: '0:00' }),
      expect.objectContaining({ title: 'Second part', timestamp: '0:01' }),
    ]);
    expect(assets.video.producedBy.kind).toBe('chapters');
    expect(assets.chapters.type).toBe('json');
  }, 180_000);

  it('round-trips titles with ffmetadata punctuation and a newline through ffmpeg', async () => {
    const nastyTitle = 'Part; two = now #tag \\ slash\nnewline';
    const params = ChaptersParamsSchema.parse({
      chapters: [
        { title: 'Intro', startFrame: 0 },
        { title: nastyTitle, startFrame: 30 },
      ],
    });
    const { ctx } = makeContext<ChaptersParams>(params, { video: fileAsset(shortClip) });
    const assets = await chaptersNode.execute(ctx);
    // The escaping claim only counts if ffmpeg reads the same title
    // back: an unescaped separator would end the chapter early or
    // split the title, and a bare newline would start a new key.
    expect(probeChapters(assets.video.path)).toEqual([
      { startSeconds: 0, title: 'Intro' },
      { startSeconds: 1, title: nastyTitle },
    ]);
  }, 180_000);

  it('throws CR-E2001 when the video input asset is missing', async () => {
    const params = ChaptersParamsSchema.parse({ chapters: [{ title: 'A', startFrame: 0 }] });
    const { ctx } = makeContext<ChaptersParams>(params, {});
    await expect(chaptersNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E3002 for a corrupt input file and leaves no output behind', async () => {
    const corrupt = join(scratchDir, 'corrupt.mp4');
    writeFileSync(corrupt, 'this is not media');
    const params = ChaptersParamsSchema.parse({ chapters: [{ title: 'A', startFrame: 0 }] });
    const { ctx, tmpDir } = makeContext<ChaptersParams>(params, { video: fileAsset(corrupt) });
    await expect(chaptersNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
    expect(existsSync(join(tmpDir, 'video.mp4'))).toBe(false);
  }, 60_000);

  it('rejects a chapter past the end of a short video with CR-E3003', async () => {
    const params = ChaptersParamsSchema.parse({
      chapters: [
        { title: 'A', startFrame: 0 },
        { title: 'Too late', startFrame: 600 },
      ],
    });
    const { ctx } = makeContext<ChaptersParams>(params, { video: fileAsset(shortClip) });
    await expect(chaptersNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
  }, 60_000);
});

describe('ten minute YouTube fixture (done when)', () => {
  it('renders chapters and a thumbnail and passes export QA', async () => {
    const longClip = join(scratchDir, 'ten-minutes.mp4');
    // 600 seconds at 5 fps keeps the 16:9 timeline honest while the
    // synthetic encode stays inside the test memory caps. The sine
    // level lands integrated loudness near the -14 LUFS master.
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
        'testsrc2=size=1920x1080:rate=5:duration=600',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=1000:duration=600:sample_rate=48000',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-vf',
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        '-filter:a',
        'volume=2.3',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '30',
        '-pix_fmt',
        'yuv420p',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        '-c:a',
        'aac',
        '-ac',
        '2',
        longClip,
      ],
      'ten minute clip',
    );
    const longRate: Rate = { num: 5, den: 1 };
    const chapterParams = ChaptersParamsSchema.parse({
      chapters: [
        { title: 'Intro', startFrame: 0 },
        { title: 'Middle', startFrame: 300 },
        { title: 'Finale', startFrame: 2700 },
      ],
    });
    const chapterCtx = makeContext<ChaptersParams>(
      chapterParams,
      { video: fileAsset(longClip) },
      longRate,
    );
    const assets = await chaptersNode.execute(chapterCtx.ctx);
    expect(probeChapters(assets.video.path)).toEqual([
      { startSeconds: 0, title: 'Intro' },
      { startSeconds: 60, title: 'Middle' },
      { startSeconds: 540, title: 'Finale' },
    ]);
    expect(videoSize(assets.video.path)).toEqual({ width: 1920, height: 1080 });

    const thumbnailParams = ThumbnailParamsSchema.parse({
      width: 1280,
      height: 720,
      atFrame: 300,
    });
    const thumbnailCtx = makeContext<ThumbnailParams>(
      thumbnailParams,
      { video: assets.video },
      longRate,
    );
    const thumbnailAssets = await thumbnailNode.execute(thumbnailCtx.ctx);
    expect(thumbnailAssets.thumbnail.type).toBe('image');
    expect(videoSize(thumbnailAssets.thumbnail.path)).toEqual({ width: 1280, height: 720 });

    const qaParams = ExportQaParamsSchema.parse({
      width: 1920,
      height: 1080,
      fps: 5,
      loudness: -14,
      loudnessTolerance: 1,
    });
    const qaCtx = makeContext(qaParams, { video: assets.video }, longRate);
    const qaAssets = await exportQaNode.execute(qaCtx.ctx);
    const errorFindings = qaCtx.findings.filter((item) => item.severity === 'error');
    expect(errorFindings, JSON.stringify(errorFindings)).toEqual([]);
    const report = JSON.parse(readFileSync(qaAssets.report.path, 'utf8')) as {
      ok?: boolean;
      passed?: boolean;
    };
    expect(report.ok ?? report.passed).toBe(true);
  }, 600_000);
});
