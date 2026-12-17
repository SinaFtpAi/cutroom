import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import type { EdgeSourceMeasurement } from '@cutwright/media';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CutReelParamsSchema,
  buildCutReelAudioArgs,
  buildCutReelClipArgs,
  buildCutReelConcatArgs,
  buildCutReelFinalMuxArgs,
  createCutReelNode,
  cutReelNode,
  planSegmentsFromChoices,
  renderSegmentsYaml,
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
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-cut-reel-'));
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
    expect(clipJoined).toContain('setpts=N*1/(30*TB)');
    expect(clipArgs.indexOf('-threads')).toBeLessThan(clipArgs.indexOf('-i'));
    expect(clipArgs[clipArgs.indexOf('-threads') + 1]).toBe('2');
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

  it('builds sample-aligned audio trims and a single-AAC final mux', () => {
    // 20 frames at 30 fps is a non-whole-second span: the audio trim
    // lands on exact 48 kHz sample boundaries (32000 samples).
    const audioArgs = buildCutReelAudioArgs({
      clip: { sourcePath: 'b.mp4', startFrame: 15, endFrame: 35 },
      rate: { num: 30, den: 1 },
      outputPath: 'clip.wav',
    });
    expect(audioArgs.join(' ')).toContain('atrim=start_sample=24000:end_sample=56000');
    expect(audioArgs).toContain('pcm_s16le');
    const muxArgs = buildCutReelFinalMuxArgs({
      videoPath: 'joined.mp4',
      audioPath: 'joined.wav',
      outputPath: 'out.mp4',
    });
    expect(muxArgs).toContain('copy');
    expect(muxArgs.filter((arg) => arg === 'aac')).toHaveLength(1);
    expect(createCutReelNode().resources.heavy).toBe(true);
  });

  it('keeps packet timing and the audio onset across a non-whole-second join', async () => {
    const dir = scratchDir();
    const sourceA = join(dir, 'a.mp4');
    const sourceB = join(dir, 'b.mp4');
    const generate = (path: string, audioFilter: string): void => {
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
          'testsrc=size=320x240:rate=30:duration=3',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=48000:duration=3',
          '-map',
          '0:v',
          '-map',
          '1:a',
          '-af',
          audioFilter,
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'pcm_s16le',
          path,
        ],
        { encoding: 'utf8', timeout: 120_000 },
      );
      expect(result.status, `source generation failed: ${result.stderr}`).toBe(0);
    };
    // Clip A is silent throughout; clip B's tone starts 0.4 s into B.
    generate(sourceA, 'volume=0');
    generate(sourceB, "volume='if(between(t,0.4,3),1,0)':eval=frame");
    const timelinePath = join(dir, 'timeline.json');
    const timeline = buildCutTimeline(
      [plannedSegment('L01', sourceA, 0, 20), plannedSegment('L02', sourceB, 0, 25)],
      { num: 30, den: 1 },
    );
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({
      rate: { num: 30, den: 1 },
      segments: ['L01', 'L02'],
    });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    const result = await createCutReelNode().execute(ctx);
    const probe = await probeMedia(result.video.path);
    expect(Number(probe.durationFrames)).toBe(45);

    // Decoded video frames step one frame (1/30 s) at a time across
    // the join (frames, not packets: B-frame reorder is expected).
    const packets = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'frame=pts_time',
        '-of',
        'csv=p=0',
        result.video.path,
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(packets.status).toBe(0);
    const ptsValues = packets.stdout
      .split('\n')
      .map((line) => Number.parseFloat(line.split(',')[0] ?? ''))
      .filter((value) => Number.isFinite(value));
    expect(ptsValues).toHaveLength(45);
    for (let index = 1; index < ptsValues.length; index += 1) {
      const step = (ptsValues[index] ?? 0) - (ptsValues[index - 1] ?? 0);
      expect(Math.abs(step - 1 / 30)).toBeLessThan(0.002);
    }

    // The tone onset sits 0.4 s into clip B: 20/30 + 0.4 = 1.067 s.
    const silence = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-i',
        result.video.path,
        '-af',
        'silencedetect=noise=-50dB:d=0.15',
        '-f',
        'null',
        '-',
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    const silenceEnd = /silence_end:\s*([0-9.]+)/.exec(silence.stderr)?.[1];
    expect(silenceEnd).toBeDefined();
    expect(Math.abs(Number(silenceEnd) - (20 / 30 + 0.4))).toBeLessThan(0.06);
  }, 300_000);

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

/**
 * Generates one source whose only sound is a tone burst from 0.50 s
 * to 1.40 s, so silence spans and word times are known exactly.
 *
 * @param path - Output path.
 */
function generateEdgeSource(path: string): void {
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
      'testsrc=size=320x240:rate=30:duration=3',
      '-f',
      'lavfi',
      '-i',
      "aevalsrc='0.5*sin(2*PI*440*t)*between(t\\,0.5\\,1.4)':sample_rate=48000:duration=3:channel_layout=mono",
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
  expect(result.status, `edge source generation failed: ${result.stderr}`).toBe(0);
}

describe('cut-reel measured edges and join fades (task P4.03)', () => {
  it('declares the words path as a cache-keyed param file', () => {
    // The aligned words live only inside params, so their content
    // hash must join the cache key: re-aligned words at the same path
    // must miss the cache and re-run the edge proof, not reuse a
    // reel proved against the old words.
    expect(cutReelNode.paramFilePaths?.({ wordsPath: '/media/words.json' })).toEqual([
      '/media/words.json',
    ]);
    expect(cutReelNode.paramFilePaths?.({})).toEqual([]);
    expect(cutReelNode.paramFilePaths?.({ wordsPath: '' })).toEqual([]);
  });

  it('refuses a generated segments file when a segment has no named source', async () => {
    // A multi-source edit names each segment's source in
    // `segmentSources`; silently defaulting a missing entry to `A`
    // would write segments.yaml pointing at the wrong footage.
    const dir = scratchDir();
    const timelinePath = join(dir, 'timeline.json');
    const timeline = buildCutTimeline([plannedSegment('L01', 'a.mp4', 13, 45)], {
      num: 30,
      den: 1,
    });
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({
      rate: { num: 30, den: 1 },
      segments: ['L01'],
      segmentsPath: join(dir, 'edit', 'segments.yaml'),
    });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    await expect(createCutReelNode().execute(ctx)).rejects.toMatchObject({
      finding: {
        code: 'CR-E3003',
        data: { segment: 'L01', reason: 'segment-source-missing' },
      },
    });
  });

  it('refuses the edge proof for a timeline cutting from two sources', async () => {
    // One words file times one source; proving the second source
    // against the first source's words would pass or fail edges on
    // words that never sounded in that file, so the node refuses.
    const dir = scratchDir();
    const sourceA = join(dir, 'a.mp4');
    const sourceB = join(dir, 'b.mp4');
    generateEdgeSource(sourceA);
    generateEdgeSource(sourceB);
    const wordsPath = join(dir, 'words.json');
    writeFileSync(
      wordsPath,
      `${JSON.stringify({ words: [{ text: 'hello', start: 0.5, end: 1.2 }] })}\n`,
      'utf8',
    );
    const timelinePath = join(dir, 'timeline.json');
    const timeline = buildCutTimeline(
      [plannedSegment('L01', sourceA, 13, 45), plannedSegment('L02', sourceB, 13, 45)],
      { num: 30, den: 1 },
    );
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({
      rate: { num: 30, den: 1 },
      segments: ['L01', 'L02'],
      wordsPath,
    });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    await expect(createCutReelNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003', data: { reason: 'edge-proof-multiple-sources' } },
    });
  }, 300_000);

  it('fades every audio clip 8 ms at both joins by default', () => {
    const audioArgs = buildCutReelAudioArgs({
      clip: { sourcePath: 'b.mp4', startFrame: 15, endFrame: 35 },
      rate: { num: 30, den: 1 },
      outputPath: 'clip.wav',
    });
    expect(audioArgs.join(' ')).toContain('afade=t=in:d=0.008');
    expect(audioArgs.join(' ')).toContain('afade=t=out:st=0.658667:d=0.008');
  });

  it('renders segments.yaml as the segment list edit.yaml references', () => {
    const text = renderSegmentsYaml([
      { id: 'L01', source: 'A', inSeconds: 79.2, outSeconds: 83.64 },
      { id: 'L02', source: 'A', inSeconds: 0.433333, outSeconds: 1.5 },
    ]);
    expect(text).toBe(
      '- id: L01\n  source: A\n  in: 79.2\n  out: 83.64\n- id: L02\n  source: A\n  in: 0.433333\n  out: 1.5\n',
    );
  });

  it('plans segments from choices, skips left-out lines and passes clean edges', () => {
    const measurement: EdgeSourceMeasurement = {
      silences: [
        { startSeconds: 0, endSeconds: 1.86 },
        { startSeconds: 2.9, endSeconds: 3.3 },
        { startSeconds: 4.2, endSeconds: 6 },
      ],
      words: [{ text: 'hello', startSeconds: 2.0, endSeconds: 2.5 }],
      durationSeconds: 6,
    };
    const planned = planSegmentsFromChoices(
      [
        { id: 'L01', source: 'A', choice: 'take', startSeconds: 2.0, endSeconds: 2.5 },
        { id: 'L02', source: 'A', choice: 'skip' },
      ],
      new Map([['A', measurement]]),
    );
    expect(planned.segments).toHaveLength(1);
    expect(planned.segments[0]?.id).toBe('L01');
    expect(planned.segments[0]?.inSeconds).toBeCloseTo(1.8, 6);
    expect(planned.segments[0]?.outSeconds).toBeCloseTo(2.94, 6);
    expect(planned.violations).toEqual([]);
  });

  it('forwards measured level windows so a stretched aligner tail plans from the decay', () => {
    // Regression (fix round): the coarse silences claim speech
    // until 2.90 s, but the 20 ms levels decay at 2.40 s while the
    // aligner stretches the word to 2.50 s. Planning from choices
    // must forward the levels so the out edge lands at 2.44 s.
    const levelWindowsDb: (number | null)[] = Array.from({ length: 300 }, () => -70);
    for (let index = 93; index < 120; index += 1) {
      levelWindowsDb[index] = -30;
    }
    const measurement: EdgeSourceMeasurement = {
      silences: [
        { startSeconds: 0, endSeconds: 1.86 },
        { startSeconds: 2.9, endSeconds: 6 },
      ],
      words: [{ text: 'hello', startSeconds: 2.0, endSeconds: 2.5 }],
      durationSeconds: 6,
      levelWindowsDb,
    };
    const planned = planSegmentsFromChoices(
      [{ id: 'L01', source: 'A', choice: 'take', startSeconds: 2.0, endSeconds: 2.5 }],
      new Map([['A', measurement]]),
    );
    expect(planned.segments[0]?.outSeconds).toBeCloseTo(2.44, 6);
    expect(planned.violations).toEqual([]);
  });

  it('flags a verdict running into the picked tail when planning from choices', () => {
    const measurement: EdgeSourceMeasurement = {
      silences: [
        { startSeconds: 0, endSeconds: 1.86 },
        { startSeconds: 2.9, endSeconds: 6 },
      ],
      words: [
        { text: 'hello', startSeconds: 2.0, endSeconds: 2.5 },
        { text: 'no', startSeconds: 2.6, endSeconds: 2.8 },
      ],
      durationSeconds: 6,
    };
    const planned = planSegmentsFromChoices(
      [{ id: 'L01', source: 'A', choice: 'other', startSeconds: 2.0, endSeconds: 2.5 }],
      new Map([['A', measurement]]),
    );
    expect(planned.violations).toContainEqual(
      expect.objectContaining({ segmentId: 'L01', side: 'out', reason: 'clipped-tail' }),
    );
  });

  it('catches a clipped onset fixture with CR-E3301 and the edge trace', async () => {
    const dir = scratchDir();
    const sourcePath = join(dir, 'a.mp4');
    generateEdgeSource(sourcePath);
    const wordsPath = join(dir, 'words.json');
    writeFileSync(
      wordsPath,
      `${JSON.stringify({ words: [{ text: 'hello', start: 0.5, end: 1.2 }] })}\n`,
      'utf8',
    );
    const timelinePath = join(dir, 'timeline.json');
    // Frame 24 at 30 fps is 0.80 s: inside the word 0.50-1.20, so
    // the onset is clipped and the node must refuse before assembly.
    const timeline = buildCutTimeline([plannedSegment('L01', sourcePath, 24, 45)], {
      num: 30,
      den: 1,
    });
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const params = CutReelParamsSchema.parse({
      rate: { num: 30, den: 1 },
      segments: ['L01'],
      wordsPath,
    });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    let failure: unknown;
    try {
      await createCutReelNode().execute(ctx);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      finding: {
        code: 'CR-E3301',
        data: { segment: 'L01', side: 'in', reason: 'word-across-join', wordText: 'hello' },
      },
    });
    const trace = (failure as { finding: { data: { trace: unknown } } }).finding.data.trace;
    expect(typeof trace).toBe('string');
    expect(String(trace).split(' ')).toHaveLength(9);
  }, 300_000);

  it('assembles clean edges and writes the generated segments file', async () => {
    const dir = scratchDir();
    const sourcePath = join(dir, 'a.mp4');
    generateEdgeSource(sourcePath);
    const wordsPath = join(dir, 'words.json');
    writeFileSync(
      wordsPath,
      `${JSON.stringify({ words: [{ text: 'hello', start: 0.5, end: 1.2 }] })}\n`,
      'utf8',
    );
    const timelinePath = join(dir, 'timeline.json');
    // Frames 13-45 at 30 fps: in at 0.433333 s sits before the
    // 0.50 s onset in silence; out at 1.50 s sits after the decay.
    const timeline = buildCutTimeline([plannedSegment('L01', sourcePath, 13, 45)], {
      num: 30,
      den: 1,
    });
    writeFileSync(timelinePath, `${JSON.stringify(timeline)}\n`, 'utf8');
    const segmentsPath = join(dir, 'edit', 'segments.yaml');
    const params = CutReelParamsSchema.parse({
      rate: { num: 30, den: 1 },
      segments: ['L01'],
      wordsPath,
      segmentsPath,
      segmentSources: { L01: 'A' },
    });
    const { ctx } = makeContext(params, { timeline: fileAsset(timelinePath, 'timeline') });
    const result = await createCutReelNode().execute(ctx);
    expect(existsSync(result.video.path)).toBe(true);
    expect(readFileSync(segmentsPath, 'utf8')).toBe(
      '- id: L01\n  source: A\n  in: 0.433333\n  out: 1.5\n',
    );
  }, 300_000);
});
