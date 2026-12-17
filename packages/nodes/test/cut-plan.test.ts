import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError, FINDINGS, toFrame } from '@cutwright/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  CUT_PLAN_MEMORY_MB,
  CutPlanParamsSchema,
  buildCutTimeline,
  cutPlanFinding,
  cutPlanNode,
  cutPlanParamFilePaths,
  planCutEdges,
  planSegmentEdges,
  resolveSourceDurationSeconds,
} from '../src/cut-plan.js';
import type { CutPlanParams, CutSourceMeasurement } from '../src/cut-plan.js';

/**
 * Tests for the `cut-plan` node kind (task P3.01): phrase edges measured
 * from `silencedetect` silence spans on the raw microphone audio, with
 * handle_in floored / handle_out ceiled to the frame grid, per-segment
 * skips for count-ins and tail blips, expected-range proofing that stops
 * the run with CR-E3201, and RMS edge proof in `cut-report.json`.
 *
 * Frame expectations reproduce the settled Demo2 story 01 edges at
 * 25 fps where the preset -40 dB floor can (MMPM8985 in 1.52 / out 4.84
 * from onset 1.633 and offset 4.623; PXHH0466 in 0.08 from onset 0.186).
 * At -40 dB PAIX7174 has no onset after its skip and PXHH0466 measures
 * speech to the file end, so those two settled edges are encoded with
 * `pinFrames` (PAIX7174 in 1.48, PXHH0466 out 3.92) and the unpinned
 * -40 dB behaviour (stop / file-end out) is pinned by its own tests:
 * handle_in = 2 frames (0.10 s ties to even), handle_out = 5 (0.20 s).
 */

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Tone-with-gaps WAV: bursts at 0.50-1.50 s and 2.50-2.90 s of 4 s. */
let toneWav = '';
/** Silent video clip with no audio stream, for the no-audio guard. */
let silentMp4 = '';
/** Tone at the file head only (0-1 s of 2 s), for RMS window order proof. */
let headToneWav = '';
/** Roots created by `makeContext`, removed by the `afterEach` below. */
const contextRoots: string[] = [];

/** Story frame rate used across the pure planner cases. */
const RATE_25 = { num: 25, den: 1 } as const;
/**
 * Handles in seconds (preset `handle_in_s` / `handle_out_s`), applied
 * before the final frame floor/ceil (finding 3): at 25 fps these are
 * the old 2 / 5 frame handles for the settled edges below.
 */
const HANDLES = { handleInSeconds: 0.1, handleOutSeconds: 0.2 } as const;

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
  const root = mkdtempSync(join(tmpdir(), 'cutwright-cutplan-ctx-'));
  contextRoots.push(root);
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
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-cutplan-'));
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
  headToneWav = join(scratchDir, 'head-tone.wav');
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
      "aevalsrc='0.5*sin(2*PI*440*t)*if(between(t\\,0\\,1)\\,1\\,0)':sample_rate=48000:duration=2:channel_layout=mono",
      '-map',
      '0:a',
      '-c:a',
      'pcm_s16le',
      headToneWav,
    ],
    'head-tone.wav',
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

afterEach(() => {
  // Every execute test builds fresh context folders; remove each root
  // here so a run leaves no scratch behind (the round-2 finding-6
  // cleanup class, already fixed for the media scratch folder).
  for (const root of contextRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('planSegmentEdges (pure planner)', () => {
  it('places edges at onset minus handle floored and offset plus handle ceiled', () => {
    const planned = planSegmentEdges(
      { id: 'S1', source: 'A', sourcePath: '/media/shot.wav' },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    // Onset 0.50 minus the 0.10 s handle floors to frame 10 (0.40 s);
    // offset 2.906 plus the 0.20 s handle ceils to frame 78 (3.12 s).
    expect(planned.inFrame).toBe(10);
    expect(planned.outFrame).toBe(78);
    expect(planned.firstOnsetSeconds).toBe(0.5);
    expect(planned.lastOffsetSeconds).toBe(2.906);
    // Measured edges are not pinned, so the flags stay false and the
    // onset/offset above are real measurements, never pin fallbacks.
    expect(planned.inPinned).toBe(false);
    expect(planned.outPinned).toBe(false);
  });

  it('lists distinct measured sourcePaths for the cache key (finding 1)', () => {
    expect(cutPlanNode.paramFilePaths).toBe(cutPlanParamFilePaths);
    expect(
      cutPlanParamFilePaths({
        segments: [
          { sourcePath: '/media/a.wav' },
          { sourcePath: '/media/b.wav' },
          { sourcePath: '/media/a.wav' },
          { source: 'A' },
          { sourcePath: '' },
          { sourcePath: 42 },
        ],
      }),
    ).toEqual(['/media/a.wav', '/media/b.wav']);
    expect(cutPlanParamFilePaths(null)).toEqual([]);
    expect(cutPlanParamFilePaths({})).toEqual([]);
    expect(cutPlanParamFilePaths({ segments: 'nope' })).toEqual([]);
  });

  it('applies the second handles before the frame floor (finding 3: 1.60 s onset lands at frame 37)', () => {
    // Regression: pre-quantizing 0.10 s at 25 fps ties to even (2
    // frames) and floor(1.60*25)-2 lands at 38; subtracting in seconds
    // first gives floor((1.60-0.10)*25) = 37.
    const planned = planSegmentEdges(
      { id: 'S1', source: 'A', sourcePath: '/media/shot.wav' },
      measurementOf(6, [
        { startSeconds: 0, endSeconds: 1.6 },
        { startSeconds: 3, endSeconds: 6 },
      ]),
      RATE_25,
      { handleInSeconds: 0.1, handleOutSeconds: 0.2 },
    );
    expect(planned.inFrame).toBe(37);
    // Offset 3.0 + 0.20 s handle ceils to frame 80.
    expect(planned.outFrame).toBe(80);
    // Invalid second handles refuse like invalid frame counts did.
    for (const badHandles of [
      { handleInSeconds: -0.1, handleOutSeconds: 0.2 },
      { handleInSeconds: Number.NaN, handleOutSeconds: 0.2 },
      { handleInSeconds: 0.1, handleOutSeconds: Number.POSITIVE_INFINITY },
    ]) {
      expect(
        thrownError(() =>
          planSegmentEdges(
            { id: 'S1', source: 'A', sourcePath: '/media/shot.wav' },
            TONE_MEASUREMENT(),
            RATE_25,
            badHandles,
          ),
        ).finding.code,
      ).toBe('CR-E3003');
    }
  });

  it('intersects speech with the search window before handles (finding 4)', () => {
    // Regression: one continuous 1-9 s speech span around a 4-6 s
    // segment must plan the window (4 s minus handle in, 6 s plus
    // handle out), not expand to the whole span.
    const planned = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        startFrame: 100,
        endFrame: 150,
      },
      measurementOf(10, [
        { startSeconds: 0, endSeconds: 1 },
        { startSeconds: 9, endSeconds: 10 },
      ]),
      RATE_25,
      HANDLES,
    );
    // (4.0 - 0.10) s floors to frame 97; (6.0 + 0.20) s ceils to 155.
    expect(planned.inFrame).toBe(97);
    expect(planned.outFrame).toBe(155);
    expect(planned.firstOnsetSeconds).toBe(4);
    expect(planned.lastOffsetSeconds).toBe(6);
  });

  it('reproduces the settled MMPM8985 story edges at the -40 dB floor', () => {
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
  });

  it('measures PXHH0466 to the file end at -40 dB, not the settled out (pin encodes it)', () => {
    // At -40 dB the only silence is the head, so speech runs to the
    // 4.20 s file end: in reproduces the settled 0.08 s (frame 2) but
    // out lands on frame 105, NOT the settled 98 (3.92 s), which came
    // from the -35 dB diagnostic (PLAN.md). The pin test below encodes
    // the settled out; this pins the unpinned -40 dB claim honestly.
    const pxhh = planSegmentEdges(
      { id: 'PXHH0466', source: 'A', sourcePath: '/media/shot.wav' },
      measurementOf(4.2, [{ startSeconds: 0, endSeconds: 0.185521 }]),
      RATE_25,
      HANDLES,
    );
    expect(pxhh.inFrame).toBe(2);
    expect(pxhh.outFrame).toBe(105);
  });

  it('stops with CR-E3201 for PAIX7174 at -40 dB: no onset after the skip', () => {
    // PLAN.md measurement record: the 0.474396-13.140396 speech span
    // runs straight through the 1.30 s skip point (window start after
    // skipBeforeFrames 33 is 1.32 s), so no onset qualifies at -40 dB
    // and the run must stop instead of reaching the settled 1.48 s in
    // (that came from the -35 dB onset 1.58; see the pin test below).
    const error = thrownError(() =>
      planSegmentEdges(
        {
          id: 'PAIX7174',
          source: 'A',
          sourcePath: '/media/shot.wav',
          skipBeforeFrames: 33,
          endFrame: 335,
          skipAfterFrames: 2,
        },
        measurementOf(14.028937, [
          { startSeconds: 0.332896, endSeconds: 0.474396 },
          { startSeconds: 13.140396, endSeconds: 13.326854 },
          { startSeconds: 13.3275, endSeconds: 13.64575 },
          { startSeconds: 13.676292, endSeconds: 14.028937 },
        ]),
        RATE_25,
        HANDLES,
      ),
    );
    expect(error.finding.code).toBe('CR-E3201');
    expect(error.finding.data).toMatchObject({ segment: 'PAIX7174', reason: 'no-speech' });
  });

  it('reproduces the settled PAIX7174 and PXHH0466 edges through pinFrames', () => {
    // PAIX7174: in pinned to the settled 37 frames (1.48 s, from the
    // -35 dB onset) because -40 dB bridges the count-in; out measured
    // at -40 dB before the tail window (end 335 minus skipAfter 2 puts
    // the window end at 13.32 s, excluding the 13.33 blip): offset
    // 13.140396 ceils to 329, plus handle 5 gives the settled 334.
    const paix = planSegmentEdges(
      {
        id: 'PAIX7174',
        source: 'A',
        sourcePath: '/media/shot.wav',
        skipBeforeFrames: 33,
        endFrame: 335,
        skipAfterFrames: 2,
        pinFrames: { inFrame: 37 },
      },
      measurementOf(14.028937, [
        { startSeconds: 0.332896, endSeconds: 0.474396 },
        { startSeconds: 13.140396, endSeconds: 13.326854 },
        { startSeconds: 13.3275, endSeconds: 13.64575 },
        { startSeconds: 13.676292, endSeconds: 14.028937 },
      ]),
      RATE_25,
      HANDLES,
    );
    expect(paix.inFrame).toBe(37);
    expect(paix.outFrame).toBe(334);
    expect(paix.inSeconds).toBe(1.48);
    expect(paix.outSeconds).toBe(13.36);
    // A pinned side selects no span: the onset is null (never the
    // pinned in time dressed up as a measurement) and `inPinned` says
    // why, while the measured out side keeps its real offset.
    expect(paix.firstOnsetSeconds).toBeNull();
    expect(paix.inPinned).toBe(true);
    expect(paix.outPinned).toBe(false);
    expect(paix.lastOffsetSeconds).toBe(13.140396);

    // PXHH0466: out pinned to the settled 98 frames (3.92 s); in is
    // still measured from the -40 dB onset 0.185521 (floor 4 - 2 = 2).
    const pxhh = planSegmentEdges(
      {
        id: 'PXHH0466',
        source: 'A',
        sourcePath: '/media/shot.wav',
        pinFrames: { outFrame: 98 },
      },
      measurementOf(4.2, [{ startSeconds: 0, endSeconds: 0.185521 }]),
      RATE_25,
      HANDLES,
    );
    expect(pxhh.inFrame).toBe(2);
    expect(pxhh.outFrame).toBe(98);
    expect(pxhh.outSeconds).toBe(3.92);
    // The pinned out side reports null offset plus `outPinned`, not
    // the pinned 3.92 s as if measured; the in side stays measured.
    expect(pxhh.lastOffsetSeconds).toBeNull();
    expect(pxhh.outPinned).toBe(true);
    expect(pxhh.inPinned).toBe(false);
    expect(pxhh.firstOnsetSeconds).toBe(0.185521);
  });

  it('plans both edges from pins alone when a file has no speech at all', () => {
    const pinned = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        pinFrames: { inFrame: 10, outFrame: 50 },
      },
      measurementOf(4, [{ startSeconds: 0, endSeconds: 4 }]),
      RATE_25,
      HANDLES,
    );
    expect(pinned.inFrame).toBe(10);
    expect(pinned.outFrame).toBe(50);
    // Both sides pinned on a silent file: no onset or offset was
    // measured, so both report null with their flags set instead of
    // the pin times posing as speech evidence.
    expect(pinned.firstOnsetSeconds).toBeNull();
    expect(pinned.lastOffsetSeconds).toBeNull();
    expect(pinned.inPinned).toBe(true);
    expect(pinned.outPinned).toBe(true);
  });

  it('throws CR-E3003 for invalid pins: fractional, past file end, or crossing', () => {
    const tone = TONE_MEASUREMENT();
    expect(
      thrownError(() =>
        planSegmentEdges(
          { id: 'S1', source: 'A', sourcePath: '/media/shot.wav', pinFrames: { inFrame: 1.5 } },
          tone,
          RATE_25,
          HANDLES,
        ),
      ).finding.code,
    ).toBe('CR-E3003');
    // Tone measurement is 6 s = 150 frames at 25 fps; 151 is past the end.
    expect(
      thrownError(() =>
        planSegmentEdges(
          { id: 'S1', source: 'A', sourcePath: '/media/shot.wav', pinFrames: { outFrame: 151 } },
          tone,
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
            pinFrames: { inFrame: 100, outFrame: 90 },
          },
          tone,
          RATE_25,
          HANDLES,
        ),
      ).finding.code,
    ).toBe('CR-E3003');
  });

  it('proofs pinned edges against expect ranges and point frames like measured ones', () => {
    // A pin decides an edge; it does not exempt it from proofing. The
    // PAIX7174 in pin (frame 37 = 1.48 s) passes inside a range that
    // covers it and stops with CR-E3201 outside one, and the PXHH0466
    // out pin (frame 98) must match its point span exactly.
    const paixMeasurement = measurementOf(14.028937, [
      { startSeconds: 0.332896, endSeconds: 0.474396 },
      { startSeconds: 13.140396, endSeconds: 13.326854 },
      { startSeconds: 13.3275, endSeconds: 13.64575 },
      { startSeconds: 13.676292, endSeconds: 14.028937 },
    ]);
    const paixSegment = {
      id: 'PAIX7174',
      source: 'A',
      sourcePath: '/media/shot.wav',
      skipBeforeFrames: 33,
      endFrame: 335,
      skipAfterFrames: 2,
      pinFrames: { inFrame: 37 },
    };
    const insideRange = planSegmentEdges(
      { ...paixSegment, expect: { in: [1.4, 1.56] } },
      paixMeasurement,
      RATE_25,
      HANDLES,
    );
    expect(insideRange.inFrame).toBe(37);

    const outsideRangeError = thrownError(() =>
      planSegmentEdges(
        { ...paixSegment, expect: { in: [1.52, 1.6] } },
        paixMeasurement,
        RATE_25,
        HANDLES,
      ),
    );
    expect(outsideRangeError.finding.code).toBe('CR-E3201');
    expect(outsideRangeError.finding.data).toMatchObject({
      segment: 'PAIX7174',
      reason: 'expect-out-of-range',
    });

    const pxhhMeasurement = measurementOf(4.2, [{ startSeconds: 0, endSeconds: 0.185521 }]);
    const pxhhSegment = {
      id: 'PXHH0466',
      source: 'A',
      sourcePath: '/media/shot.wav',
      pinFrames: { outFrame: 98 },
    };
    const atPoint = planSegmentEdges(
      { ...pxhhSegment, expectFrames: { startFrame: 2, endFrame: 98 } },
      pxhhMeasurement,
      RATE_25,
      HANDLES,
    );
    expect(atPoint.outFrame).toBe(98);

    const offPointError = thrownError(() =>
      planSegmentEdges(
        { ...pxhhSegment, expectFrames: { startFrame: 2, endFrame: 105 } },
        pxhhMeasurement,
        RATE_25,
        HANDLES,
      ),
    );
    expect(offPointError.finding.code).toBe('CR-E3201');
  });

  it('throws CR-E3003 for invalid expectFrames and for an out-of-file pin on a silent window', () => {
    const tone = TONE_MEASUREMENT();
    // Fractional, negative, empty and inverted point spans are spec
    // errors (CR-E3003), never a misleading expected-range stop.
    const invalidExpectFrames: readonly { startFrame: number; endFrame: number }[] = [
      { startFrame: 10.5, endFrame: 78 },
      { startFrame: 10, endFrame: -1 },
      { startFrame: 78, endFrame: 78 },
      { startFrame: 79, endFrame: 78 },
    ];
    for (const expectFrames of invalidExpectFrames) {
      const error = thrownError(() =>
        planSegmentEdges(
          { id: 'S1', source: 'A', sourcePath: '/media/shot.wav', expectFrames },
          tone,
          RATE_25,
          HANDLES,
        ),
      );
      expect(error.finding.code).toBe('CR-E3003');
    }

    // A 4 s silent file has 100 frames at 25 fps and no speech at all:
    // an out-of-file pin must surface as the spec error CR-E3003, not
    // as the no-speech CR-E3201 the speech selection would raise first.
    const silentPinError = thrownError(() =>
      planSegmentEdges(
        {
          id: 'S1',
          source: 'A',
          sourcePath: '/media/shot.wav',
          pinFrames: { outFrame: 101 },
        },
        measurementOf(4, [{ startSeconds: 0, endSeconds: 4 }]),
        RATE_25,
        HANDLES,
      ),
    );
    expect(silentPinError.finding.code).toBe('CR-E3003');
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

  it('admits edges exactly at the expected seconds bounds and rejects one frame outside each', () => {
    // Tone edges are in frame 10 (0.40 s) and out frame 78 (3.12 s) at
    // 25 fps. Exactly-at-bound must pass (ceil min / floor max), and a
    // bound one frame away must fail on each of the four sides. The
    // frame-aligned cases alone cannot catch a ceil/floor swap (every
    // bound converts identically either way), so the unaligned cases
    // below pin the rounding direction on min and max separately.
    const atMinima = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        expect: { in: [0.4, 0.45], out: [3.12, 3.2] },
      },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    expect(atMinima.inFrame).toBe(10);
    expect(atMinima.outFrame).toBe(78);

    const atMaxima = planSegmentEdges(
      {
        id: 'S1',
        source: 'A',
        sourcePath: '/media/shot.wav',
        expect: { in: [0.3, 0.4], out: [3.0, 3.12] },
      },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    expect(atMaxima.inFrame).toBe(10);
    expect(atMaxima.outFrame).toBe(78);

    // One frame outside each bound: in min 0.44 s is frame 11, in max
    // 0.36 s is frame 9, out min 3.16 s is frame 79, out max 3.08 s is
    // frame 77. Each must stop with CR-E3201.
    const outsideRanges: readonly [number, number][] = [
      [0.44, 0.45],
      [0.3, 0.36],
    ];
    for (const inRange of outsideRanges) {
      const error = thrownError(() =>
        planSegmentEdges(
          { id: 'S1', source: 'A', sourcePath: '/media/shot.wav', expect: { in: inRange } },
          TONE_MEASUREMENT(),
          RATE_25,
          HANDLES,
        ),
      );
      expect(error.finding.code).toBe('CR-E3201');
    }
    const outsideOutRanges: readonly [number, number][] = [
      [3.16, 3.2],
      [3.0, 3.08],
    ];
    for (const outRange of outsideOutRanges) {
      const error = thrownError(() =>
        planSegmentEdges(
          { id: 'S1', source: 'A', sourcePath: '/media/shot.wav', expect: { out: outRange } },
          TONE_MEASUREMENT(),
          RATE_25,
          HANDLES,
        ),
      );
      expect(error.finding.code).toBe('CR-E3201');
    }

    // Unaligned bounds discriminate the rounding direction: for in
    // frame 10, min 0.41 s must ceil to frame 11 (a floor swap would
    // admit 10) and max 0.39 s must floor to frame 9 (a ceil swap
    // would admit 10). The out side mirrors this at frame 78.
    const unalignedInRanges: readonly [number, number][] = [
      [0.41, 0.45],
      [0.3, 0.39],
    ];
    for (const inRange of unalignedInRanges) {
      const error = thrownError(() =>
        planSegmentEdges(
          { id: 'S1', source: 'A', sourcePath: '/media/shot.wav', expect: { in: inRange } },
          TONE_MEASUREMENT(),
          RATE_25,
          HANDLES,
        ),
      );
      expect(error.finding.code).toBe('CR-E3201');
    }
    const unalignedOutRanges: readonly [number, number][] = [
      [3.13, 3.2],
      [3.0, 3.11],
    ];
    for (const outRange of unalignedOutRanges) {
      const error = thrownError(() =>
        planSegmentEdges(
          { id: 'S1', source: 'A', sourcePath: '/media/shot.wav', expect: { out: outRange } },
          TONE_MEASUREMENT(),
          RATE_25,
          HANDLES,
        ),
      );
      expect(error.finding.code).toBe('CR-E3201');
    }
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

describe('resolveSourceDurationSeconds', () => {
  it('converts source-rate frames at the source rate, never the timeline rate', () => {
    // 150 frames at a 30 fps source rate is 5 s; converting them at a
    // 25 fps timeline rate would wrongly give 6 s and could invent
    // tail speech past the real file end.
    expect(
      resolveSourceDurationSeconds(
        { durationSeconds: null, durationFrames: toFrame(150), frameRate: { num: 30, den: 1 } },
        '/media/shot.mov',
      ),
    ).toBe(5);
    // Probed seconds win over the frame fallback when both exist.
    expect(
      resolveSourceDurationSeconds(
        { durationSeconds: 4.2, durationFrames: toFrame(150), frameRate: { num: 30, den: 1 } },
        '/media/shot.mov',
      ),
    ).toBe(4.2);
  });

  it('throws CR-E3002 when seconds are unknown and no source frame rate exists', () => {
    const error = thrownError(() =>
      resolveSourceDurationSeconds(
        { durationSeconds: null, durationFrames: toFrame(0), frameRate: null },
        '/media/shot.wav',
      ),
    );
    expect(error.finding.code).toBe('CR-E3002');
    expect(error.finding.data).toMatchObject({ path: '/media/shot.wav', reason: 'no-duration' });
  });
});

describe('buildCutTimeline frame validation', () => {
  it('throws CR-E1001 for a fractional planned frame instead of asserting it away', () => {
    const planned = planSegmentEdges(
      { id: 'S1', source: 'A', sourcePath: '/media/shot.wav' },
      TONE_MEASUREMENT(),
      RATE_25,
      HANDLES,
    );
    const error = thrownError(() => buildCutTimeline([{ ...planned, inFrame: 10.5 }], RATE_25));
    expect(error.finding.code).toBe('CR-E1001');
  });
});

describe('cutPlanFinding (registered CR-E3201)', () => {
  it('builds the CR-E3201 finding with registry severity and overrides', () => {
    const built = cutPlanFinding({
      message: 'Segment "S1" measured outside its expected range.',
      data: { segment: 'S1' },
    });
    expect(built.code).toBe('CR-E3201');
    expect(built.severity).toBe('error');
    // The wording is the lane-canonical registration (root, commit for the
    // P3 finding codes): P3.01 must not carry a second, divergent entry,
    // or merging the branch into lane/p3-b conflicts on the registry and
    // the generated docs page.
    expect(FINDINGS['CR-E3201']?.title).toBe('Cut-plan segment edge is outside the expected range');
    expect(built.hint).toBe(
      'Review the reported silence boundaries and adjust skip_before_s, skip_after_s, or the expect range in edit.yaml.',
    );
    expect(built.message).toContain('S1');
    expect(built.docs).toBe('docs/findings/CR-E3201.md');
  });
});

describe('cut-plan node (real ffmpeg)', () => {
  it('declares the cut-plan kind, ports and bounds', () => {
    expect(cutPlanNode.kind).toBe('cut-plan');
    expect(cutPlanNode.inputs).toEqual({ video: 'video', gate: 'words' });
    expect(cutPlanNode.outputs).toEqual({ timeline: 'timeline', report: 'report' });
    expect(cutPlanNode.deterministic).toBe(true);
    expect(cutPlanNode.resources.memoryMb).toBe(CUT_PLAN_MEMORY_MB);
    // Heavy lock: the node spawns capped ffmpeg per source plus two
    // RMS passes per segment, like every sibling media node.
    expect(cutPlanNode.resources.heavy).toBe(true);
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
      cut: { handleInSeconds: 0.1, handleOutSeconds: 0.2, silenceDb: -40, silenceMinSeconds: 0.12 },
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
          inPinned: false,
          outPinned: false,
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

  it('marks pinned sides in cut-report with null onset and offset', async () => {
    // End to end: a pinned edge must stay visibly a human decision in
    // the report, never a measured onset presented as evidence.
    const params = CutPlanParamsSchema.parse({
      rate: { num: 25, den: 1 },
      segments: [
        {
          id: 'PIN',
          source: 'A',
          sourcePath: toneWav,
          startFrame: 0,
          endFrame: 100,
          pinFrames: { inFrame: 10, outFrame: 78 },
        },
      ],
      cut: { handleInSeconds: 0.1, handleOutSeconds: 0.2, silenceDb: -40, silenceMinSeconds: 0.12 },
    });
    const { ctx } = makeContext(params, { video: fileAsset(toneWav) });

    const assets = await cutPlanNode.execute(ctx);
    const report: unknown = JSON.parse(readFileSync(assets.report.path, 'utf8'));
    expect(report).toMatchObject({
      segments: [
        {
          id: 'PIN',
          inFrame: 10,
          outFrame: 78,
          firstOnsetSeconds: null,
          lastOffsetSeconds: null,
          inPinned: true,
          outPinned: true,
        },
      ],
    });
  }, 180_000);

  it('records first-window sound and last-window silence in order (RMS edge proof)', async () => {
    // headToneWav sounds only at the head (0-1 s of 2 s), so the first
    // 0.10 s window must carry the tone RMS (~-9 dB for amplitude 0.5)
    // and the last window must be silent (null). Swapping the windows
    // or misplacing their bounds flips this assertion.
    const params = CutPlanParamsSchema.parse({
      rate: { num: 25, den: 1 },
      segments: [{ id: 'HEAD', source: 'A', sourcePath: headToneWav, startFrame: 0, endFrame: 50 }],
      cut: { handleInSeconds: 0.1, handleOutSeconds: 0.2, silenceDb: -40, silenceMinSeconds: 0.12 },
    });
    const { ctx } = makeContext(params, { video: fileAsset(headToneWav) });

    const assets = await cutPlanNode.execute(ctx);
    const report: unknown = JSON.parse(readFileSync(assets.report.path, 'utf8'));
    expect(report).toMatchObject({
      segments: [{ id: 'HEAD', inFrame: 0, edgeProof: { windowSeconds: 0.1, lastRmsDb: null } }],
    });
    const segments = (report as { segments: { edgeProof: { firstRmsDb: number | null } }[] })
      .segments;
    const firstRmsDb = segments[0]?.edgeProof.firstRmsDb;
    expect(firstRmsDb).not.toBeNull();
    expect(firstRmsDb ?? 0).toBeGreaterThan(-9.2);
    expect(firstRmsDb ?? 0).toBeLessThan(-8.9);
  }, 180_000);

  it('writes byte-identical reports on two runs of the same input (deterministic)', async () => {
    // ffmpeg silence lines carry a run-varying pointer address; the
    // node declares deterministic:true, so two runs over the same
    // file must produce identical report (and timeline) bytes.
    const params = CutPlanParamsSchema.parse({
      rate: { num: 25, den: 1 },
      segments: [{ id: 'L01', source: 'A', sourcePath: toneWav, startFrame: 0, endFrame: 100 }],
      cut: { handleInSeconds: 0.1, handleOutSeconds: 0.2, silenceDb: -40, silenceMinSeconds: 0.12 },
    });
    const first = makeContext(params, { video: fileAsset(toneWav) });
    const firstAssets = await cutPlanNode.execute(first.ctx);
    const firstReport = readFileSync(firstAssets.report.path);
    const firstTimeline = readFileSync(firstAssets.timeline.path);

    const second = makeContext(params, { video: fileAsset(toneWav) });
    const secondAssets = await cutPlanNode.execute(second.ctx);
    const secondReport = readFileSync(secondAssets.report.path);
    const secondTimeline = readFileSync(secondAssets.timeline.path);

    expect(secondReport.equals(firstReport)).toBe(true);
    expect(secondTimeline.equals(firstTimeline)).toBe(true);
    expect(firstReport.toString('utf8')).not.toContain('@ 0x');
    expect(firstReport.toString('utf8')).not.toContain('Parsed_');
    expect(secondAssets.report.sha256).toBe(firstAssets.report.sha256);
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
      cut: { handleInSeconds: 0.1, handleOutSeconds: 0.2 },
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
          pinFrames: { inFrame: 1, outFrame: 89 },
          shots: [{ startFrame: 0, layout: 'S', zoom: 1.08 }],
        },
      ],
      cut: {
        gap: { minFrames: 3, maxFrames: 5 },
        chapterGap: { minFrames: 8, maxFrames: 10 },
        handleInSeconds: 0.1,
        handleOutSeconds: 0.2,
        silenceDb: -40,
        silenceMinSeconds: 0.12,
        joinFadeFrames: 0,
        setupAtempo: 1,
      },
    });
    expect(params.segments[0]?.expectFrames).toEqual({ startFrame: 0, endFrame: 90 });
    expect(params.segments[0]?.pinFrames).toEqual({ inFrame: 1, outFrame: 89 });
    expect(params.cut.handleInSeconds).toBe(0.1);
    expect(params.cut.handleOutSeconds).toBe(0.2);
    expect(params.cut.silenceMinSeconds).toBe(0.12);
  });
});
