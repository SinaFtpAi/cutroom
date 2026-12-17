import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, Finding, NodeContext, Timeline } from '@cutwright/core';
import { toFrame } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AlignParamsSchema, createAlignNode } from '../src/align.js';
import {
  AudioChainParamsSchema,
  audioChainNode,
  deriveAudioShotsFromTimeline,
  parseLoudnormMeasurement,
} from '../src/audio-chain.js';
import { CutPlanParamsSchema, cutPlanNode } from '../src/cut-plan.js';
import type { CutReport } from '../src/cut-plan.js';
import { EncodeFinalParamsSchema, encodeFinalNode } from '../src/encode-final.js';
import { IngestParamsSchema, ingestNode } from '../src/ingest.js';
import { OverlayParamsSchema, overlayNode } from '../src/overlay.js';
import { PunchParamsSchema, punchNode } from '../src/punch.js';
import { TranscribeParamsSchema, createTranscribeNode } from '../src/transcribe.js';
// Test-only relative import (the house precedent in
// `packages/render/test/story-captions.test.ts`): `@cutwright/nodes` has
// no `@cutwright/text` dependency, and only this test needs the real ASS
// generator (task P3.08 review, finding 6).
import { buildAssScript } from '../../text/src/ass.js';

/**
 * End-to-end synthetic story pipeline test (task P3.08): generated
 * tone-with-gaps footage runs ingest, transcribe and align (fake bridge
 * runners writing JSON, because the synthetic clip has no speech for a
 * real engine and no network or model may be touched), phrase-edge
 * cut-plan, a harness materialization of the cut timeline (the future
 * cut-reel step), punch, an overlay card, the audio chain (per-shot
 * fades plus two-pass loudnorm), the libass-burning final encode, and
 * export-QA checks plus stills at 0.5 s and around the cut. The QA
 * checks here assert the dimensions, frame count, loudness and true
 * peak the Studio export_qa gate owns; the interim Python export_qa
 * bridge tool reaches the pipeline from P3.09 (draft R-15(a) in
 * `plan/decisions.md`, root acceptance pending) until P6.06 replaces
 * it with the TypeScript port, so this test pins the same gates
 * locally instead of pretending to run it.
 */

/** Synthetic source: 320x240 at 30 fps, tone bursts inside both segments. */
const VIDEO_WIDTH = 320;
const VIDEO_HEIGHT = 240;
const VIDEO_FPS = 30;
/** Declared example segments in source frames (story-min edit.yaml). */
const SEGMENT_ONE = { startFrame: 0, endFrame: 108 };
const SEGMENT_TWO = { startFrame: 132, endFrame: 243 };

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Synthetic source video with tone bursts at 0.5-3.5 s and 4.7-7.8 s. */
let sourceVideo = '';
/** Red overlay card PNG. */
let cardPng = '';
/** Fonts directory the libass burn resolves DejaVu Sans from. */
const FONTS_DIR = '/usr/share/fonts/truetype/dejavu';

/**
 * Runs one ffmpeg generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Step name for failure messages.
 */
function runFfmpeg(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 180_000 });
  expect(run.status, `${label} failed: ${run.stderr.slice(-1200)}`).toBe(0);
}

/**
 * Builds one input asset pointing at a real file.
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
    sha256: 'c'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with silent logs and fresh folders.
 *
 * @template P - Node params type of the kind under test.
 * @param params - Already-parsed params.
 * @param inputs - Input assets by port name.
 * @returns The context.
 */
function makeContext<P>(params: P, inputs: Record<string, Asset>): NodeContext<P> {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-story-pipeline-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  return {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: VIDEO_FPS, den: 1 },
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
}

/**
 * A fake bridge runner that writes one JSON output file and reports ok.
 *
 * @param outputName - Output port name the fake tool returns.
 * @param document - JSON document written as that output.
 * @returns The fake runner.
 */
function fakeBridgeRunner(
  outputName: string,
  document: Record<string, unknown>,
): (options: RunBridgeOptions) => Promise<BridgeResponse> {
  return (options: RunBridgeOptions): Promise<BridgeResponse> => {
    const outputPath = join(options.outDir, `${outputName}.json`);
    mkdirSync(options.outDir, { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(document)}\n`, 'utf8');
    return Promise.resolve({
      protocol: 1,
      ok: true,
      outputs: { [outputName]: outputPath },
      findings: [],
      tool_version: 'fake-0',
    });
  };
}

/**
 * Materializes the cut timeline video from measured report edges: the
 * harness stand-in for the future cut-reel step. Each segment is trimmed
 * by frame and the branches are concatenated in report order.
 *
 * @param inputPath - Ingested source video.
 * @param outputPath - Cut timeline video to write.
 * @param report - Cut-plan report with measured edges.
 */
function materializeCut(inputPath: string, outputPath: string, report: CutReport): void {
  const branches: string[] = [];
  const labels: string[] = [];
  report.segments.forEach((segment, index) => {
    const startSeconds = segment.inSeconds.toFixed(6);
    const endSeconds = segment.outSeconds.toFixed(6);
    // setsar=1 normalizes the lavfi source SAR so the punch crop and
    // concat branches downstream all share square pixels.
    branches.push(
      `[0:v]trim=start_frame=${String(segment.inFrame)}:end_frame=${String(segment.outFrame)},setpts=PTS-STARTPTS,setsar=1[v${String(index)}]`,
      `[0:a]atrim=start=${startSeconds}:end=${endSeconds},asetpts=PTS-STARTPTS[a${String(index)}]`,
    );
    labels.push(`[v${String(index)}][a${String(index)}]`);
  });
  const totalFrames = report.segments.reduce(
    (sum, segment) => sum + (segment.outFrame - segment.inFrame),
    0,
  );
  runFfmpeg(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      inputPath,
      '-filter_complex',
      [
        ...branches,
        `${labels.join('')}concat=n=${String(report.segments.length)}:v=1:a=1[vout][aout]`,
      ].join(';'),
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-c:a',
      'pcm_s16le',
      '-frames:v',
      String(totalFrames),
      outputPath,
    ],
    'cut materialization',
  );
}

/**
 * Renders one frame of a video as raw rgb24 bytes.
 *
 * @param path - Video file to sample.
 * @param frameNumber - Zero-based frame to render.
 * @returns The pixel bytes (width * height * 3).
 */
function frameRgbBytes(path: string, frameNumber: number): Buffer {
  const run = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      path,
      '-vf',
      `select='eq(n,${String(frameNumber)})'`,
      '-fps_mode',
      'vfr',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { timeout: 120_000, maxBuffer: VIDEO_WIDTH * VIDEO_HEIGHT * 3 + 1024 },
  );
  expect(run.status, `frame read failed: ${String(run.stderr).slice(-1000)}`).toBe(0);
  return run.stdout;
}

/**
 * Extracts one frame as a PNG still and returns its byte length.
 *
 * @param path - Video file to sample.
 * @param frameNumber - Zero-based frame to capture.
 * @param stillPath - PNG path to write.
 * @returns The still file size in bytes.
 */
function extractStill(path: string, frameNumber: number, stillPath: string): number {
  runFfmpeg(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      path,
      '-vf',
      `select='eq(n,${String(frameNumber)})'`,
      '-fps_mode',
      'vfr',
      '-frames:v',
      '1',
      stillPath,
    ],
    'still extraction',
  );
  const bytes = readFileSync(stillPath);
  // PNG signature: the still is a real PNG, not an empty shell.
  expect([...bytes.subarray(0, 4)]).toEqual([137, 80, 78, 71]);
  return bytes.byteLength;
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-story-pipeline-'));
  sourceVideo = join(scratchDir, 'story-source.mp4');
  cardPng = join(scratchDir, 'card.png');
  runFfmpeg(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=8.1`,
      '-f',
      'lavfi',
      '-i',
      "aevalsrc='0.5*sin(2*PI*440*t)*if(between(t,0.5,3.5)+between(t,4.7,7.8),1,0)':sample_rate=48000:channel_layout=mono",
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
      'pcm_s16le',
      '-shortest',
      sourceVideo,
    ],
    'synthetic source',
  );
  runFfmpeg(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:size=80x40',
      '-frames:v',
      '1',
      cardPng,
    ],
    'overlay card',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('story pipeline (P3.08)', () => {
  it('runs the synthetic story from ingest to a QA-passing final with stills', async () => {
    // Ingest: probe and remux the synthetic source.
    const ingested = await ingestNode.execute(
      makeContext(
        IngestParamsSchema.parse({
          sourceId: 'A',
          path: sourceVideo,
          rate: { num: VIDEO_FPS, den: 1 },
        }),
        { source: fileAsset(sourceVideo, 'video') },
      ),
    );

    // Transcribe (+ align): fake bridge runners, because the synthetic
    // tone clip has no speech; the node contracts are the real ones.
    const transcript = await createTranscribeNode(
      fakeBridgeRunner('transcript', { engine: 'fake', segments: [] }),
    ).execute(
      makeContext(TranscribeParamsSchema.parse({ engine: 'gemini', model: 'fake-model' }), {
        audio: fileAsset(ingested.video.path, 'audio'),
      }),
    );
    const words = await createAlignNode(fakeBridgeRunner('words', { words: [] })).execute(
      makeContext(AlignParamsSchema.parse({}), {
        audio: fileAsset(ingested.video.path, 'audio'),
        transcript: transcript.transcript,
      }),
    );
    expect(words.words.type).toBe('words');

    // Cut plan: phrase edges measured inside the declared windows.
    const planned = await cutPlanNode.execute(
      makeContext(
        CutPlanParamsSchema.parse({
          rate: { num: VIDEO_FPS, den: 1 },
          segments: [
            { id: 'L01', source: 'A', ...SEGMENT_ONE },
            { id: 'L02', source: 'A', ...SEGMENT_TWO },
          ],
          cut: {
            handleInSeconds: 0.1,
            handleOutSeconds: 0.2,
            silenceDb: -40,
            silenceMinSeconds: 0.12,
            highpassHz: 100,
          },
        }),
        { video: ingested.video },
      ),
    );
    const report = JSON.parse(readFileSync(planned.report.path, 'utf8')) as CutReport;
    expect(report.segments).toHaveLength(2);
    for (const segment of report.segments) {
      expect(segment.outFrame).toBeGreaterThan(segment.inFrame);
      // Edges were measured from the tone bursts, not pinned.
      expect(segment.firstOnsetSeconds).not.toBeNull();
      expect(segment.lastOffsetSeconds).not.toBeNull();
      expect(segment.inPinned).toBe(false);
      expect(segment.outPinned).toBe(false);
    }
    const firstSegment = report.segments[0];
    const secondSegment = report.segments[1];
    if (firstSegment === undefined || secondSegment === undefined) {
      throw new Error('cut-plan report must carry both segments');
    }
    const firstDuration = firstSegment.outFrame - firstSegment.inFrame;
    const secondDuration = secondSegment.outFrame - secondSegment.inFrame;
    const totalFrames = firstDuration + secondDuration;
    const cutFrame = firstDuration;

    // Cut timeline, then punch with a mid-segment zoom change.
    const cutVideo = join(scratchDir, 'cut.mp4');
    materializeCut(ingested.video.path, cutVideo, report);
    // Shot spans are recomputed from the measured cut-plan timeline
    // (task P3.08 fix round, finding 3): the declared L01 camera shot
    // at source frame 54 (1.8 s in the example) lands inside the
    // measured L01 clip, while the L02 shot at its declared head
    // collapses because the measured in-frame moved past it. Zooms
    // differ per shot (1.0, 1.1, 1.0): at 320x240 the 1.1 crop is
    // 290x218, whose scaled SAR differs from the zoom-1 branches, so
    // this also pins the punch SAR normalization end to end
    // (finding 4; the story-size regression lives in punch.test.ts).
    const measuredTimeline = JSON.parse(readFileSync(planned.timeline.path, 'utf8')) as Timeline;
    const declaredShots = [
      { segmentId: 'L01', startFrame: 0 },
      { segmentId: 'L01', startFrame: 54 },
      { segmentId: 'L02', startFrame: 132 },
    ];
    const derivedShots = deriveAudioShotsFromTimeline(measuredTimeline, declaredShots);
    expect(derivedShots).toHaveLength(3);
    expect(derivedShots[0]?.endFrame).toBe(derivedShots[1]?.startFrame);
    expect(derivedShots[1]?.endFrame).toBe(derivedShots[2]?.startFrame);
    expect(derivedShots.at(-1)?.endFrame).toBe(totalFrames);
    const shotZooms = [1.0, 1.1, 1.0];
    const shots = derivedShots.map((shot, shotIndex) => ({
      ...shot,
      zoom: shotZooms[shotIndex] ?? 1.0,
    }));
    const dummyHeadTrack = join(scratchDir, 'head-track.json');
    writeFileSync(
      dummyHeadTrack,
      '{"version":1,"frames":[{"frame":0,"x_share":0.5,"y_share":0.5}]}\n',
    );
    const punched = await punchNode.execute(
      makeContext(
        PunchParamsSchema.parse({
          rate: { num: VIDEO_FPS, den: 1 },
          outputWidth: VIDEO_WIDTH,
          outputHeight: VIDEO_HEIGHT,
          shots: shots.map((shot) => ({ ...shot, anchor: 'centre' as const })),
        }),
        {
          video: fileAsset(cutVideo, 'video'),
          headTrack: fileAsset(dummyHeadTrack, 'json'),
        },
      ),
    );

    // Overlay card visible on frames 10..19 of the timeline.
    const overlaid = await overlayNode.execute(
      makeContext(
        OverlayParamsSchema.parse({
          startFrame: 10,
          endFrame: 20,
          width: 80,
          height: 40,
          x: 20,
          y: 150,
        }),
        { video: punched.video, card: fileAsset(cardPng, 'image') },
      ),
    );
    const insideFrame = frameRgbBytes(overlaid.video.path, 15);
    const cardOffset = (160 * VIDEO_WIDTH + 30) * 3;
    expect(insideFrame[cardOffset] ?? 0).toBeGreaterThan(150);
    const outsideFrame = frameRgbBytes(overlaid.video.path, 5);
    expect(outsideFrame[cardOffset] ?? 0).toBeLessThan(insideFrame[cardOffset] ?? 0);

    // Audio chain over the measured timeline: the node recomputes
    // its shot spans from the wired cut-plan timeline asset and the
    // declared camera shots, so measured edges supersede the declared
    // spans the compiler tiles (finding 3).
    const chained = await audioChainNode.execute(
      makeContext(
        AudioChainParamsSchema.parse({
          declaredShots,
          limiter: { limit: 0.89 },
        }),
        { video: overlaid.video, timeline: planned.timeline },
      ),
    );

    // Libass captions for the whole timeline, generated through the
    // real `@cutwright/text` ASS builder (task P3.08 review, finding 6)
    // and burned by encode-final. The hyperframes caption path has no
    // executing node yet (assigned to P5.04/P5.09/P6.01 by R-15), so
    // this test pins only the libass burn.
    const assPath = join(scratchDir, 'captions.ass');
    const assScript = buildAssScript(
      [
        {
          segmentId: 'L01',
          startWordIndex: 0,
          wordCount: 1,
          text: 'TEST',
          highlights: [],
          range: { start: toFrame(0), end: toFrame(totalFrames) },
        },
      ],
      { num: VIDEO_FPS, den: 1 },
      {
        title: 'story pipeline captions',
        playResX: VIDEO_WIDTH,
        playResY: VIDEO_HEIGHT,
        style: {
          fontName: 'DejaVu Sans',
          fontSize: 28,
          borderStyle: 1,
          outline: 2,
          marginL: 10,
          marginR: 10,
          marginV: 20,
        },
      },
    );
    expect(assScript).toContain('TEST');
    writeFileSync(assPath, assScript, 'utf8');
    const encoded = await encodeFinalNode.execute(
      makeContext(
        EncodeFinalParamsSchema.parse({
          width: VIDEO_WIDTH,
          height: VIDEO_HEIGHT,
          captionsEngine: 'libass',
          fontsDir: FONTS_DIR,
        }),
        // The ASS script travels as a graph input asset, so its hash
        // enters the encode cache key (task P3.08 review, finding 7).
        { video: chained.video, captionsAss: fileAsset(assPath, 'captions') },
      ),
    );

    // Export QA gates the synthetic final must pass.
    const probe = await probeMedia(encoded.video.path);
    expect(Number(probe.durationFrames)).toBe(totalFrames);
    expect(probe.video?.codecName).toBe('h264');
    expect(probe.audio?.codecName).toBe('aac');
    expect(probe.width).toBe(VIDEO_WIDTH);
    expect(probe.height).toBe(VIDEO_HEIGHT);
    expect(probe.frameRate).toEqual({ num: VIDEO_FPS, den: 1 });
    const measureRun = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'info',
        '-i',
        encoded.video.path,
        '-vn',
        '-af',
        'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
        '-f',
        'null',
        '-',
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(measureRun.status).toBe(0);
    const loudness = parseLoudnormMeasurement(measureRun.stderr.split('\n'));
    // The export-QA gate itself (presets/base/story.yaml): within
    // 1 LU of -14 LUFS and true peak at most -1 dBTP. The mastered PCM
    // targets -1.5 dBTP, leaving headroom for the AAC encode above.
    expect(Math.abs(loudness.measuredIntegratedLufs - -14)).toBeLessThanOrEqual(1);
    expect(loudness.measuredTruePeakDb).toBeLessThanOrEqual(-1);

    // Stills at 0.5 s and around the cut (last frame before, first after).
    const halfSecondFrame = toFrame(Math.round(0.5 * VIDEO_FPS));
    for (const [name, frame] of [
      ['half-second', halfSecondFrame],
      ['before-cut', cutFrame - 1],
      ['after-cut', cutFrame],
    ] as const) {
      const stillPath = join(scratchDir, `still-${name}.png`);
      expect(extractStill(encoded.video.path, frame, stillPath)).toBeGreaterThan(100);
    }
  }, 600_000);
});
