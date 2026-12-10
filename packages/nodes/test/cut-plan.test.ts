import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CUT_PLAN_MEMORY_MB,
  CutPlanParamsSchema,
  cutPlanFinding,
  cutPlanNode,
  planCutEdges,
  planSegmentEdges,
} from '../src/cut-plan.js';
import type { CutPlanParams, CutSourceMeasurement } from '../src/cut-plan.js';

/**
 * Tests for the `cut-plan` node kind (task P3.01): phrase edges measured
 * from `silencedetect` silence spans on the raw microphone audio, with
 * handle_in floored / handle_out ceiled to the frame grid, per-segment
 * skips for count-ins and tail blips, expected-range proofing that stops
 * the run with CR-E3201, and RMS edge proof in `cut-report.json`.
 *
 * Frame expectations reproduce the settled Siavash story 01 edges at
 * 25 fps (MMPM8985 in 1.52 / out 4.84 from onset 1.633 and offset 4.623;
 * PXHH0466 in 0.08 from onset 0.186): handle_in = 2 frames (0.10 s ties
 * to even), handle_out = 5 frames (0.20 s).
 */

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Tone-with-gaps WAV: bursts at 0.50-1.50 s and 2.50-2.90 s of 4 s. */
let toneWav = '';
/** Silent video clip with no audio stream, for the no-audio guard. */
let silentMp4 = '';

/** Story frame rate used across the pure planner cases. */
const RATE_25 = { num: 25, den: 1 } as const;
/** Handles at 25 fps: 0.10 s ties to even at 2 frames, 0.20 s is 5. */
const HANDLES = { handleInFrames: 2, handleOutFrames: 5 } as const;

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

/**
 * Builds one source measurement from silence spans, as the node's
 * measuring step hands it to the pure planner.
 *
 * @param durationSeconds - File duration in seconds.
 * @param silences - Silence spans in seconds.
 * @returns The measurement for the pure planner tests.
 */
function measurementOf(
  durationSeconds: number,
  silences: readonly { startSeconds: number; endSeconds: number }[],
): CutSourceMeasurement {
  return {
    sourcePath: '/media/shot.wav',
    durationSeconds,
    silences: [...silences],
    silenceLines: silences.map(
      (span) =>
        `silence_start: ${String(span.startSeconds)} silence_end: ${String(span.endSeconds)}`,
    ),
  };
}

/** Silences of the generated tone: head, between bursts, and tail. */
const TONE_MEASUREMENT = (): CutSourceMeasurement =>
  measurementOf(6, [
    { startSeconds: 0, endSeconds: 0.5 },
    { startSeconds: 1.506, endSeconds: 2.5 },
    { startSeconds: 2.906, endSeconds: 6 },
  ]);

/**
 * Runs a call expected to throw and returns the thrown error.
 *
 * @param run - Call expected to throw a `CutroomError`.
 * @returns The thrown error.
 */
function thrownError(run: () => unknown): CutroomError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutroomError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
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
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Already-parsed cut-plan params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its tmp and out folders.
 */
function makeContext(
  params: CutPlanParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<CutPlanParams>; findings: Finding[]; tmpDir: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutroom-cutplan-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<CutPlanParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 25, den: 1 },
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

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-cutplan-'));
  toneWav = join(scratchDir, 'tone.wav');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      "aevalsrc='0.5*sin(2*PI*440*t)*if(between(t\\,0.5\\,1.5)+between(t\\,2.5\\,2.9)\\,1\\,0)':sample_rate=48000:duration=4:channel_layout=mono",
      '-map',
      '0:a',
      '-c:a',
      'pcm_s16le',
      toneWav,
    ],
    'tone.wav',
  );
  silentMp4 = join(scratchDir, 'silent.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25:duration=1',
      '-an',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      silentMp4,
    ],
    'silent.mp4',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('planSegmentEdges (pure planner)', () => {
  it('places edges at onset minus handle floored and offset plus handle ceiled', () => {
    const planned = planSegmentEdges(
      { id: 'S1', source: 'A', sourcePath: '/media/shot.wav' },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    // Onset 0.50 floors to frame 12, minus handle 2 gives frame 10 (0.40 s);
    // offset 2.906 ceils to frame 73, plus handle 5 gives frame 78 (3.12 s).
    expect(planned.inFrame).toBe(10);
    expect(planned.outFrame).toBe(78);
    expect(planned.firstOnsetSeconds).toBe(0.5);
    expect(planned.lastOffsetSeconds).toBe(2.906);
  });

  it('reproduces the settled MMPM8985 and PXHH0466 story edges', () => {
    const mmpm = planSegmentEdges(
      { id: 'MMPM8985', source: 'A', sourcePath: '/media/shot.wav', skipBeforeFrames: 33 },
      measurementOf(5.581562, [
        { startSeconds: 0.474792, endSeconds: 0.795125 },
        { startSeconds: 1.075438, endSeconds: 1.632771 },
        { startSeconds: 4.623083, endSeconds: 5.581562 },
      ]),
      RATE_25,
      HANDLES,
    );
    // Skip 33 frames (1.32 s) past the countdown: next onset 1.633 floors
    // to frame 40, minus handle 2 gives the settled 38 frames (1.52 s);
    // last offset 4.623 ceils to 116, plus handle 5 gives 121 (4.84 s).
    expect(mmpm.inFrame).toBe(38);
    expect(mmpm.outFrame).toBe(121);
    const pxhh = planSegmentEdges(
      { id: 'PXHH0466', source: 'A', sourcePath: '/media/shot.wav' },
      measurementOf(4.2, [{ startSeconds: 0, endSeconds: 0.185521 }]),
      RATE_25,
      HANDLES,
    );
    expect(pxhh.inFrame).toBe(2);
    expect(pxhh.outFrame).toBe(105);
  });

  it('skips a count-in burst with skipBeforeFrames and a tail blip with skipAfterFrames', () => {
    const skippedHead = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        startFrame: 0,
        endFrame: 150,
        skipBeforeFrames: 50,
      },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    // Window starts at frame 50 (2.0 s); next onset 2.50 floors to 62 - 2.
    expect(skippedHead.inFrame).toBe(60);

    const skippedTail = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        startFrame: 0,
        endFrame: 150,
        skipAfterFrames: 100,
      },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    // Window ends at frame 50 (2.0 s); last offset 1.506 ceils to 38 + 5.
    expect(skippedTail.outFrame).toBe(43);
  });

  it('keeps a silent-file segment whole and caps the out edge at the file end', () => {
    const whole = planSegmentEdges(
      { id: 'LLWH0366', source: 'A', sourcePath: '/media/shot.wav' },
      measurementOf(6.32, []),
      RATE_25,
      HANDLES,
    );
    expect(whole.inFrame).toBe(0);
    expect(whole.outFrame).toBe(158);
  });

  it('throws CR-E3201 with the silence lines when no speech sits in the window', () => {
    const error = thrownError(() =>
      planSegmentEdges(
        { id: 'S1', source: 'A', sourcePath: '/media/shot.wav' },
        measurementOf(4, [{ startSeconds: 0, endSeconds: 4 }]),
        RATE_25,
        HANDLES,
      ),
    );
    expect(error.finding.code).toBe('CR-E3201');
    expect(error.finding.data).toMatchObject({ segment: 'S1', reason: 'no-speech' });
    expect(error.finding.data?.silenceLines).toEqual(['silence_start: 0 silence_end: 4']);
  });

  it('accepts measured edges inside the expected seconds ranges and point frames', () => {
    const inRange = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        expect: { in: [0.3, 0.45], out: [3.0, 3.2] },
      },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    expect(inRange.inFrame).toBe(10);
    expect(inRange.outFrame).toBe(78);

    const atPoint = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        expectFrames: { startFrame: 10, endFrame: 78 },
      },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    expect(atPoint.inFrame).toBe(10);
  });

  it('throws CR-E3201 with the silence lines when an edge falls outside its range', () => {
    const ranged = thrownError(() =>
      planSegmentEdges(
        {
          id: 'S1',
          source: 'A',
          sourcePath: '/media/shot.wav',
          expect: { in: [0.5, 0.6] },
        },
        TONE_MEASUREMENT(),
        RATE_25,
        HANDLES,
      ),
    );
    expect(ranged.finding.code).toBe('CR-E3201');
    expect(ranged.finding.data).toMatchObject({ segment: 'S1', reason: 'expect-out-of-range' });

    const pointed = thrownError(() =>
      planSegmentEdges(
        {
          id: 'S1',
          source: 'A',
          sourcePath: '/media/shot.wav',
          expectFrames: { startFrame: 11, endFrame: 78 },
        },
        TONE_MEASUREMENT(),
        RATE_25,
        HANDLES,
      ),
    );
    expect(pointed.finding.code).toBe('CR-E3201');
    expect(pointed.finding.data).toMatchObject({ segment: 'S1', reason: 'expect-out-of-range' });
  });

  it('throws CR-E3003 for an inverted expect range or an empty search window', () => {
    expect(
      thrownError(() =>
        planSegmentEdges(
          {
            id: 'S1',
            source: 'A',
            sourcePath: '/media/shot.wav',
            expect: { in: [0.6, 0.5] },
          },
          TONE_MEASUREMENT(),
          RATE_25,
          HANDLES,
        ),
      ).finding.code,
    ).toBe('CR-E3003');
    expect(
      thrownError(() =>
        planSegmentEdges(
          {
            id: 'S1',
            source: 'A',
            sourcePath: '/media/shot.wav',
            startFrame: 40,
            endFrame: 60,
            skipBeforeFrames: 25,
          },
          TONE_MEASUREMENT(),
          RATE_25,
          HANDLES,
        ),
      ).finding.code,
    ).toBe('CR-E3003');
  });
});

describe('planCutEdges', () => {
  it('plans every segment against its own source measurement', () => {
    const planned = planCutEdges(
      [
        { id: 'S1', source: 'A', sourcePath: '/media/a.wav' },
        { id: 'S2', source: 'B', sourcePath: '/media/b.wav' },
      ],
      new Map([
        ['/media/a.wav', TONE_MEASUREMENT()],
        ['/media/b.wav', measurementOf(4.2, [{ startSeconds: 0, endSeconds: 0.185521 }])],
      ]),
      RATE_25,
      HANDLES,
    );
    expect(planned.map((segment) => [segment.id, segment.inFrame, segment.outFrame])).toEqual([
      ['S1', 10, 78],
      ['S2', 2, 105],
    ]);
  });
});

describe('cutPlanFinding local fallback', () => {
  it('builds the CR-E3201 finding with fallback severity and overrides', () => {
    const built = cutPlanFinding({
      message: 'Segment "S1" measured outside its expected range.',
      data: { segment: 'S1' },
    });
    expect(built.code).toBe('CR-E3201');
    expect(built.severity).toBe('error');
    expect(built.message).toContain('S1');
    expect(built.docs).toBe('docs/findings/CR-E3201.md');
  });
});

describe('cut-plan node (real ffmpeg)', () => {
  it('declares the cut-plan kind, ports and bounds', () => {
    expect(cutPlanNode.kind).toBe('cut-plan');
    expect(cutPlanNode.inputs).toEqual({ video: 'video' });
    expect(cutPlanNode.outputs).toEqual({ timeline: 'timeline', report: 'report' });
    expect(cutPlanNode.deterministic).toBe(true);
    expect(cutPlanNode.resources.memoryMb).toBe(CUT_PLAN_MEMORY_MB);
  });

  it('measures edges, writes timeline and cut-report, and stamps both assets', async () => {
    const params = CutPlanParamsSchema.parse({
      rate: { num: 25, den: 1 },
      segments: [
        {
          id: 'L01',
          source: 'A',
          sourcePath: toneWav,
          startFrame: 0,
          endFrame: 100,
        },
      ],
      cut: { handleInFrames: 2, handleOutFrames: 5, silenceDb: -40, silenceMinFrames: 3 },
    });
    const { ctx, tmpDir, outDir } = makeContext(params, { video: fileAsset(toneWav) });

    const assets = await cutPlanNode.execute(ctx);

    expect(assets.timeline.type).toBe('timeline');
    expect(assets.report.type).toBe('report');
    expect(assets.timeline.path).toBe(join(tmpDir, 'timeline.json'));
    expect(assets.report.path).toBe(join(tmpDir, 'cut-report.json'));
    expect(existsSync(join(outDir, 'cut-report.json'))).toBe(false);

    const report: unknown = JSON.parse(readFileSync(assets.report.path, 'utf8'));
    expect(report).toMatchObject({
      version: 1,
      segments: [
        {
          id: 'L01',
          inFrame: 10,
          outFrame: 78,
          inSeconds: 0.4,
          outSeconds: 3.12,
          edgeProof: { windowSeconds: 0.1, firstRmsDb: null, lastRmsDb: null },
        },
      ],
    });

    const timeline: unknown = JSON.parse(readFileSync(assets.timeline.path, 'utf8'));
    expect(timeline).toMatchObject({
      type: 'Timeline',
      rate: { num: 25, den: 1 },
      tracks: {
        children: [
          {
            type: 'Track',
            kind: 'Video',
            children: [
              {
                type: 'Clip',
                name: 'L01',
                sourceRange: { start: 10, end: 78 },
              },
            ],
          },
          {
            type: 'Track',
            kind: 'Audio',
            children: [
              {
                type: 'Clip',
                name: 'L01',
                sourceRange: { start: 10, end: 78 },
              },
            ],
          },
        ],
      },
    });
    expect(assets.report.producedBy.kind).toBe('cut-plan');
    expect(assets.report.bytes).toBeGreaterThan(0);
  }, 180_000);

  it('stops before writing any output when an edge falls outside its expected range', async () => {
    const params = CutPlanParamsSchema.parse({
      rate: { num: 25, den: 1 },
      segments: [
        {
          id: 'L01',
          source: 'A',
          sourcePath: toneWav,
          startFrame: 0,
          endFrame: 100,
          expect: { in: [0.5, 0.6] },
        },
      ],
      cut: { handleInFrames: 2, handleOutFrames: 5 },
    });
    const { ctx, tmpDir } = makeContext(params, { video: fileAsset(toneWav) });

    await expect(cutPlanNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3201' },
    });
    expect(existsSync(join(tmpDir, 'timeline.json'))).toBe(false);
    expect(existsSync(join(tmpDir, 'cut-report.json'))).toBe(false);
  }, 180_000);

  it('throws CR-E2001 when a segment has no source path and no video input', async () => {
    const params = CutPlanParamsSchema.parse({
      segments: [{ id: 'L01', source: 'A' }],
    });
    const { ctx } = makeContext(params, {});

    await expect(cutPlanNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E3002 for a source with no audio stream to measure', async () => {
    const params = CutPlanParamsSchema.parse({
      segments: [{ id: 'L01', source: 'A', sourcePath: silentMp4 }],
    });
    const { ctx } = makeContext(params, { video: fileAsset(silentMp4) });

    await expect(cutPlanNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
  }, 60_000);

  it('accepts compiler-shaped params with gap and shot keys present', () => {
    const params = CutPlanParamsSchema.parse({
      rate: { num: 25, den: 1 },
      segments: [
        {
          id: 'L01',
          source: 'A',
          startFrame: 0,
          endFrame: 100,
          skipBeforeFrames: 0,
          skipAfterFrames: 0,
          expectFrames: { startFrame: 0, endFrame: 90 },
          shots: [{ startFrame: 0, layout: 'S', zoom: 1.08 }],
        },
      ],
      cut: {
        gap: { minFrames: 3, maxFrames: 5 },
        chapterGap: { minFrames: 8, maxFrames: 10 },
        handleInFrames: 2,
        handleOutFrames: 5,
        silenceDb: -40,
        silenceMinFrames: 3,
        joinFadeFrames: 0,
        setupAtempo: 1,
      },
    });
    expect(params.segments[0]?.expectFrames).toEqual({ startFrame: 0, endFrame: 90 });
    expect(params.cut.handleInFrames).toBe(2);
  });
});
