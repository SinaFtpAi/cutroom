import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { probeMedia } from '@cutroom/media';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CutReelParamsSchema,
  buildCutReelClipArgs,
  buildCutReelConcatArgs,
  createCutReelNode,
} from '../src/cut-reel.js';
import type { CutReelParams } from '../src/cut-reel.js';
import { buildCutTimeline } from '../src/cut-plan.js';
import type { PlannedSegment } from '../src/cut-plan.js';

/**
 * The `cut-reel` node kind (fix round, finding 1): assembles the
 * measured cut-plan timeline into one cut video, trimming each clip
 * by frame from its own source file.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/** Creates one empty scratch folder for node inputs and outputs. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-cut-reel-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds one file asset pointing at a real scratch file.
 *
 * @param path - File the asset carries.
 * @param type - Port type of the asset.
 * @returns The asset.
 */
function fileAsset(path: string, type: Asset['type']): Asset {
  return {
    key: `${type}-${path}`,
    type,
    path,
    sha256: 'd'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/**
 * Generates one synthetic source video with tone audio.
 *
 * @param path - Output path.
 * @param size - Picture size such as `320x240`.
 * @param rate - Frame rate.
 * @param durationSeconds - Clip duration in seconds.
 */
function generateSource(path: string, size: string, rate: number, durationSeconds: number): void {
  const result = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc=size=${size}:rate=${String(rate)}:duration=${String(durationSeconds)}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${String(durationSeconds)}`,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(result.status, `source generation failed: ${result.stderr}`).toBe(0);
}

/**
 * Builds a node context with silent logs and a fresh tmp folder.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @returns The context plus every finding the node added.
 */
function makeContext(
  params: CutReelParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<CutReelParams>; findings: Finding[] } {
  const dir = scratchDir();
  const tmpDir = join(dir, 'tmp');
  const outDir = join(dir, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  return {
    findings,
    ctx: {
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
    },
  };
}

/**
 * Builds one planned segment row for {@link buildCutTimeline}.
 *
 * @param id - Segment id.
 * @param sourcePath - Source file the clip trims from.
 * @param inFrame - Measured source in frame.
 * @param outFrame - Measured source out frame (exclusive).
 * @returns The planned segment.
 */
function plannedSegment(
  id: string,
  sourcePath: string,
  inFrame: number,
  outFrame: number,
): PlannedSegment {
  return {
    id,
    source: 'A',
    sourcePath,
    inFrame,
    outFrame,
    inSeconds: inFrame / 30,
    outSeconds: outFrame / 30,
    inPinned: false,
    outPinned: false,
    firstOnsetSeconds: inFrame / 30,
    lastOffsetSeconds: outFrame / 30,
    windowStartFrame: inFrame,
    windowEndFrame: outFrame,
    skipBeforeFrames: 0,
    skipAfterFrames: 0,
  };
}

describe('cut-reel node (fix round, finding 1)', () => {
  it('builds one single-input clip trim and a stream-copy concat join (finding 8)', () => {
    // One ffmpeg invocation per clip with exactly one input, so only
    // one source decodes at a time under the declared single decoder;
    // the join copies packets through the concat demuxer.
    const clipArgs = buildCutReelClipArgs({
      clip: { sourcePath: 'b.mp4', startFrame: 30, endFrame: 60 },
      canvasWidth: 320,
      canvasHeight: 240,
      rate: { num: 30, den: 1 },
      hasAudio: true,
      outputPath: 'clip-0001.mp4',
    });
    expect(clipArgs.filter((arg) => arg === '-i')).toHaveLength(1);
    const clipJoined = clipArgs.join(' ');
    expect(clipJoined).toContain('trim=start_frame=30:end_frame=60');
    expect(clipJoined).toContain('scale=320:240');
    expect(clipArgs.at(-2)).toBe('30');

    const concatArgs = buildCutReelConcatArgs({
      listPath: 'concat-list.txt',
      hasAudio: true,
      outputPath: 'out.mp4',
    });
    expect(concatArgs).toContain('concat');
    expect(concatArgs).toContain('copy');
    expect(concatArgs.at(-1)).toBe('out.mp4');
  });

  it('assembles measured clips from two sources into one cut video', async () => {
    const dir = scratchDir();
    const sourceA = join(dir, 'a.mp4');
    const sourceB = join(dir, 'b.mp4');
    generateSource(sourceA, '320x240', 30, 3);
    // Same displayed size: mixed sizes refuse now (finding 8), so the
    // assembly case cuts from same-size sources.
    generateSource(sourceB, '320x240', 30, 3);
    const timelinePath = join(dir, 'timeline.json');
    const timeline = buildCutTimeline(
      [plannedSegment('L01', sourceA, 15, 45), plannedSegment('L02', sourceB, 30, 60)],
      { num: 30, den: 1 },
    );
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({
      rate: { num: 30, den: 1 },
      segments: ['L01', 'L02'],
    });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    const result = await createCutReelNode().execute(ctx);
    expect(existsSync(result.video.path)).toBe(true);
    const probe = await probeMedia(result.video.path);
    expect(Number(probe.durationFrames)).toBe(60);
    expect(probe.width).toBe(320);
    expect(probe.height).toBe(240);
    expect(probe.audio).not.toBeNull();
  }, 180_000);

  it('refuses a measured timeline with a gap', async () => {
    const dir = scratchDir();
    const timelinePath = join(dir, 'timeline.json');
    const timeline = buildCutTimeline([plannedSegment('L01', 'a.mp4', 0, 30)], { num: 30, den: 1 });
    const withGap = {
      ...timeline,
      tracks: {
        ...timeline.tracks,
        children: timeline.tracks.children.map((track) =>
          track.type === 'Track' && track.kind === 'Video'
            ? {
                ...track,
                children: [
                  { type: 'Gap', name: '', durationFrames: 15, enabled: true },
                  ...track.children,
                ],
              }
            : track,
        ),
      },
    };
    writeFileSync(timelinePath, `${JSON.stringify(withGap)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({ rate: { num: 30, den: 1 } });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    await expect(createCutReelNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003', data: { reason: 'timeline-gap' } },
    });
  });

  it('refuses mixed displayed source sizes instead of distorting to the first canvas (finding 8)', async () => {
    const dir = scratchDir();
    const sourceA = join(dir, 'a.mp4');
    const sourceB = join(dir, 'b.mp4');
    generateSource(sourceA, '320x240', 30, 2);
    generateSource(sourceB, '160x120', 30, 2);
    const timelinePath = join(dir, 'timeline.json');
    const timeline = buildCutTimeline(
      [plannedSegment('L01', sourceA, 0, 30), plannedSegment('L02', sourceB, 0, 30)],
      { num: 30, den: 1 },
    );
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({ rate: { num: 30, den: 1 } });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    await expect(createCutReelNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003', data: { reason: 'mixed-source-sizes' } },
    });
  }, 180_000);

  it('refuses planned segments that do not match the measured timeline clips (finding 13)', async () => {
    const dir = scratchDir();
    const timelinePath = join(dir, 'timeline.json');
    const timeline = buildCutTimeline(
      [plannedSegment('L01', 'a.mp4', 0, 30), plannedSegment('L02', 'b.mp4', 0, 30)],
      { num: 30, den: 1 },
    );
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({
      rate: { num: 30, den: 1 },
      segments: ['L01', 'L99'],
    });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    await expect(createCutReelNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003', data: { reason: 'segments-timeline-mismatch' } },
    });
  });
});
