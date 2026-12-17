import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { afterEach, describe, expect, it } from 'vitest';

import {
  TightenParamsSchema,
  buildTightenPieceArgs,
  buildTightenSilenceArgs,
  createTightenNode,
  findUnclaimedBursts,
  planTightenedReel,
  tightenNode,
} from '../src/tighten.js';
import type {
  TightenGapRange,
  TightenPlanInput,
  TightenSegmentInput,
  TightenWordInput,
} from '../src/tighten.js';
import { buildCutTimeline } from '../src/cut-plan.js';
import type { PlannedSegment } from '../src/cut-plan.js';

/**
 * The `tighten` node kind (task P4.04, feature F-32): shrink each
 * segment of an assembled cut reel to its real speech frames, lay the
 * preset gaps between the pieces (inside acts, larger at chapter
 * breaks from edit markers), optionally speed setup segments with
 * atempo, and write the tightened voice track plus reel-time words
 * and timeline documents whose word count never changes.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/** Creates one empty scratch folder for node inputs and outputs. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-tighten-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Builds one file asset pointing at a real scratch file. */
function fileAsset(path: string, type: Asset['type']): Asset {
  return {
    key: `${type}-${path}`,
    type,
    path,
    sha256: 'e'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/** Builds a node context with silent logs and a fresh tmp folder. */
function makeContext(
  params: ReturnType<typeof TightenParamsSchema.parse>,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<typeof params>; findings: Finding[] } {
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
        add: (item: Finding): void => {
          findings.push(item);
        },
      },
      locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
    },
  };
}

/** One planner segment on the assembled reel timeline, at 30 fps. */
function plannerSegment(
  overrides: Partial<TightenSegmentInput> & { id: string },
): TightenSegmentInput {
  return {
    reelStartFrame: 0,
    reelEndFrame: 300,
    srcStartFrame: 0,
    srcInSeconds: 0,
    srcOutSeconds: 10,
    ...overrides,
  };
}

/** One word already mapped onto reel seconds, as the executor hands the planner. */
function plannerWord(text: string, startSeconds: number, endSeconds: number): TightenWordInput {
  return { text, startSeconds, endSeconds, srcSeconds: startSeconds };
}

/** The three-segment planner fixture shared by the gap and shrink tests. */
function threeSegmentInput(): TightenPlanInput {
  return {
    rate: { num: 30, den: 1 },
    segments: [
      plannerSegment({
        id: 'L01',
        reelStartFrame: 0,
        reelEndFrame: 300,
        srcStartFrame: 3000,
        srcInSeconds: 100,
        srcOutSeconds: 110,
        shots: [
          { startFrame: 3000, layout: 'S', zoom: 1 },
          { startFrame: 3090, layout: 'S', zoom: 1.08 },
        ],
      }),
      plannerSegment({
        id: 'L02',
        reelStartFrame: 300,
        reelEndFrame: 600,
        srcStartFrame: 6000,
        srcInSeconds: 200,
        srcOutSeconds: 210,
      }),
      plannerSegment({
        id: 'L03',
        reelStartFrame: 600,
        reelEndFrame: 900,
        srcStartFrame: 9000,
        srcInSeconds: 300,
        srcOutSeconds: 310,
        chapterBreakBefore: true,
      }),
    ],
    words: [
      plannerWord('a', 0.5, 0.9),
      plannerWord('b', 1.25, 1.65),
      plannerWord('c', 3.0, 3.5),
      plannerWord('d', 10.5, 10.9),
      plannerWord('e', 11.4, 11.7),
      plannerWord('f', 20.6, 21.1),
    ],
    speechSpans: [
      { startSeconds: 0.5, endSeconds: 1.0 },
      { startSeconds: 1.2, endSeconds: 1.7 },
      { startSeconds: 3.0, endSeconds: 3.6 },
      { startSeconds: 10.4, endSeconds: 11.0 },
      { startSeconds: 11.3, endSeconds: 11.8 },
      { startSeconds: 20.5, endSeconds: 21.2 },
    ],
    gapFrames: { minFrames: 4, maxFrames: 5 },
    chapterGapFrames: { minFrames: 9, maxFrames: 12 },
  };
}

describe('tighten planner (task P4.04)', () => {
  it('keeps every word and puts every gap inside its preset range', () => {
    const plan = planTightenedReel(threeSegmentInput());
    // Word count in equals word count out, in spoken order.
    expect(plan.words.map((word) => word.text)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(plan.words.map((word) => word.seg)).toEqual(['L01', 'L01', 'L01', 'L02', 'L02', 'L03']);
    // Internal and act gaps collapse to the preset minimum; the long
    // silence inside L01 (1.3 s) and the assembled handles between
    // segments shrink to exactly that minimum.
    const internal = plan.gaps.filter((gap) => gap.kind === 'internal');
    expect(internal).toHaveLength(3);
    for (const gap of internal) {
      expect(gap.frames).toBe(4);
    }
    const act = plan.gaps.filter((gap) => gap.kind === 'act');
    expect(act).toEqual([{ fromSegmentId: 'L01', toSegmentId: 'L02', frames: 4, kind: 'act' }]);
    // The chapter break before L03 takes the chapter range, not the act range.
    const chapter = plan.gaps.filter((gap) => gap.kind === 'chapter');
    expect(chapter).toEqual([
      { fromSegmentId: 'L02', toSegmentId: 'L03', frames: 9, kind: 'chapter' },
    ]);
    // Every gap sits inside its preset range.
    for (const gap of plan.gaps) {
      if (gap.kind === 'chapter') {
        expect(gap.frames).toBeGreaterThanOrEqual(9);
        expect(gap.frames).toBeLessThanOrEqual(12);
      } else {
        expect(gap.frames).toBeGreaterThanOrEqual(4);
        expect(gap.frames).toBeLessThanOrEqual(5);
      }
    }
    // Reel head: the first word keeps only the edge lead before its speech.
    expect(plan.words[0]?.startSeconds).toBeCloseTo(2 / 30, 6);
    // Segments tile the output from frame 0 with no overlap.
    expect(plan.segments[0]?.f0).toBe(0);
    for (let index = 1; index < plan.segments.length; index += 1) {
      expect(plan.segments[index]?.f0).toBe(plan.segments[index - 1]?.f1);
    }
    expect(plan.segments.at(-1)?.f1).toBe(plan.frames);
    // Shots ride along at their mapped output frames, inside the segment.
    const shots = plan.segments[0]?.shots ?? [];
    expect(shots).toHaveLength(2);
    expect(shots[0]?.f0).toBe(plan.segments[0]?.f0);
    expect(shots[1]?.f0).toBeGreaterThan(shots[0]?.f0 ?? 0);
    expect(shots[1]?.f1).toBe(plan.segments[0]?.f1);
    expect(plan.segments[0]?.src_in).toBe(100);
    // Word output carries its source start for caption provenance.
    expect(plan.words[0]?.src).toBe(0.5);
  });

  it('assigns word membership by shrunk speech times, not ASR midpoints', () => {
    // The ASR span [9.8, 10.5] has its midpoint inside L02, but the
    // measured speech inside it sits at [9.8, 9.9], inside L01: the
    // 2026-10-21 lesson says membership follows the shrunk times.
    const input = threeSegmentInput();
    input.words = [plannerWord('span', 9.8, 10.5), plannerWord('next', 10.5, 10.9)];
    input.speechSpans = [
      { startSeconds: 9.8, endSeconds: 9.9 },
      { startSeconds: 10.4, endSeconds: 11.0 },
    ];
    input.segments = input.segments.slice(0, 2);
    const plan = planTightenedReel(input);
    expect(plan.words.map((word) => [word.text, word.seg])).toEqual([
      ['span', 'L01'],
      ['next', 'L02'],
    ]);
  });

  it('speeds a setup segment with atempo while keeping its gaps in range', () => {
    const input = threeSegmentInput();
    const setup = input.segments[1];
    expect(setup).toBeDefined();
    if (setup !== undefined) {
      setup.setup = true;
      setup.atempo = 1.25;
    }
    const plan = planTightenedReel(input);
    expect(plan.words).toHaveLength(6);
    const setupRow = plan.segments[1];
    expect(setupRow?.atempo).toBe(1.25);
    // The setup segment\'s speech frames shrink by the tempo factor,
    // and its internal gap is still a preset silence between pieces.
    const setupWords = plan.words.filter((word) => word.seg === 'L02');
    const setupSpeechSeconds = setupWords.reduce(
      (total, word) => total + (word.endSeconds - word.startSeconds),
      0,
    );
    // ASR spans total 0.4 + 0.3 s; at 1.25x the voiced word time
    // shrinks below the source spans (within one frame of rounding).
    expect(setupSpeechSeconds).toBeLessThan(0.7);
    expect(setupSpeechSeconds).toBeGreaterThan(0.4);
    for (const gap of plan.gaps) {
      expect(gap.frames).toBeGreaterThanOrEqual(gap.kind === 'chapter' ? 9 : 4);
      expect(gap.frames).toBeLessThanOrEqual(gap.kind === 'chapter' ? 12 : 5);
    }
    const setupPieces = plan.pieces.filter((piece) => piece.segmentId === 'L02');
    for (const piece of setupPieces) {
      // Tempo pieces carry no real-silence expansion: their input span
      // is exactly the speech span, scaled down on output.
      expect(piece.outEndFrame - piece.outStartFrame).toBe(
        Math.floor((piece.outFrame - piece.inFrame) / 1.25),
      );
    }
  });

  it('preserves word count and gap ranges across generated reel shapes', () => {
    // Seeded linear congruential generator: deterministic shapes with
    // no new test dependency, 40 cases of 2-4 segments.
    let state = 123456789;
    const next = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    for (let caseIndex = 0; caseIndex < 40; caseIndex += 1) {
      const segmentCount = 2 + Math.floor(next() * 3);
      const segments: TightenSegmentInput[] = [];
      const words: TightenWordInput[] = [];
      const speechSpans: { startSeconds: number; endSeconds: number }[] = [];
      let reelCursor = 0;
      const expectedTexts: string[] = [];
      for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
        const segmentId = `L${String(segmentIndex + 1)}`;
        const speechPieceCount = 1 + Math.floor(next() * 3);
        const segmentFrames = 300;
        const startSeconds = reelCursor / 30 + 0.4 + next() * 0.3;
        let cursorSeconds = startSeconds;
        for (let pieceIndex = 0; pieceIndex < speechPieceCount; pieceIndex += 1) {
          const lengthSeconds = 0.3 + next() * 0.5;
          speechSpans.push({
            startSeconds: cursorSeconds,
            endSeconds: cursorSeconds + lengthSeconds,
          });
          const wordText = `w${String(caseIndex)}-${String(segmentIndex)}-${String(pieceIndex)}`;
          words.push(
            plannerWord(wordText, cursorSeconds + 0.05, cursorSeconds + lengthSeconds - 0.05),
          );
          expectedTexts.push(wordText);
          cursorSeconds += lengthSeconds + 0.1 + next() * 1.2;
        }
        segments.push(
          plannerSegment({
            id: segmentId,
            reelStartFrame: reelCursor,
            reelEndFrame: reelCursor + segmentFrames,
            srcStartFrame: segmentIndex * 9000,
            srcInSeconds: segmentIndex * 300,
            srcOutSeconds: segmentIndex * 300 + 10,
            chapterBreakBefore: segmentIndex > 0 && next() < 0.4,
          }),
        );
        reelCursor += segmentFrames;
      }
      const gapFrames: TightenGapRange = { minFrames: 2, maxFrames: 6 };
      const chapterGapFrames: TightenGapRange = { minFrames: 8, maxFrames: 12 };
      const plan = planTightenedReel({
        rate: { num: 30, den: 1 },
        segments,
        words,
        speechSpans,
        gapFrames,
        chapterGapFrames,
      });
      expect(plan.words.map((word) => word.text)).toEqual(expectedTexts);
      for (const gap of plan.gaps) {
        const range = gap.kind === 'chapter' ? chapterGapFrames : gapFrames;
        expect(gap.frames).toBeGreaterThanOrEqual(range.minFrames);
        expect(gap.frames).toBeLessThanOrEqual(range.maxFrames);
      }
      // Output words stay in spoken order and never move backwards.
      for (let index = 1; index < plan.words.length; index += 1) {
        expect(plan.words[index]?.startSeconds).toBeGreaterThanOrEqual(
          plan.words[index - 1]?.startSeconds ?? 0,
        );
      }
    }
  });

  it('refuses inverted gap ranges, overlapping segments and a speechless segment', () => {
    const thrownCode = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        if (error instanceof CutwrightError) {
          return error.finding.code;
        }
        throw error;
      }
      throw new Error('expected the planner to refuse');
    };
    const inverted = threeSegmentInput();
    inverted.gapFrames = { minFrames: 6, maxFrames: 4 };
    expect(thrownCode(() => planTightenedReel(inverted))).toBe('CR-E3003');
    const overlapping = threeSegmentInput();
    const second = overlapping.segments[1];
    if (second !== undefined) {
      second.reelStartFrame = 200;
    }
    expect(thrownCode(() => planTightenedReel(overlapping))).toBe('CR-E3003');
    const silent = threeSegmentInput();
    silent.speechSpans = silent.speechSpans.filter((span) => span.startSeconds < 5);
    silent.words = silent.words.filter((word) => word.startSeconds < 5);
    silent.segments = silent.segments.slice(0, 1);
    // A segment whose span holds no measured speech cannot be tightened
    // into a word-bearing piece; the planner refuses instead of dropping it.
    const silentSecond = threeSegmentInput();
    silentSecond.segments = silentSecond.segments.slice(0, 2);
    silentSecond.speechSpans = silentSecond.speechSpans.filter((span) => span.startSeconds < 5);
    expect(thrownCode(() => planTightenedReel(silentSecond))).toBe('CR-E3003');
    expect(planTightenedReel(silent).words).toHaveLength(3);
  });

  it('clamps a fallback word after the last speech to the total duration', () => {
    // A fallback word over the trailing silence of the final segment
    // (no measured speech inside it) maps through the last piece:
    // its end must never extrapolate past the last piece end, or a
    // caption would be timed after the tightened voice track ends.
    const input = threeSegmentInput();
    input.words = [...input.words, plannerWord('ghost', 28.0, 29.0)];
    const plan = planTightenedReel(input);
    const ghost = plan.words.find((word) => word.text === 'ghost');
    expect(ghost?.seg).toBe('L03');
    expect(ghost?.endSeconds).toBeLessThanOrEqual(plan.totalSeconds);
    for (const word of plan.words) {
      expect(word.endSeconds).toBeLessThanOrEqual(plan.totalSeconds);
    }
  });
});

describe('tighten burst check (CR-W3302)', () => {
  it('flags a loud window inside an ASR span but outside measured speech', () => {
    // 20 ms windows: index 49 covers [0.98, 1.00), just before the
    // speech span [1.0, 1.5]; a -20 dB burst there is inside the ASR
    // word [0.9, 1.6] yet claimed by no measured speech.
    const levelWindowsDb = new Array<number | null>(100).fill(-60);
    levelWindowsDb[49] = -20;
    levelWindowsDb[51] = -25; // inside speech: claimed, never flagged
    const bursts = findUnclaimedBursts({
      boundaries: [{ segmentId: 'L01', side: 'in', seconds: 0.98 }],
      words: [{ text: 'word', startSeconds: 0.9, endSeconds: 1.6 }],
      speechSpans: [{ startSeconds: 1.0, endSeconds: 1.5 }],
      levelWindowsDb,
      levelWindowSeconds: 0.02,
    });
    expect(bursts).toHaveLength(1);
    expect(bursts[0]).toMatchObject({ segmentId: 'L01', side: 'in', wordText: 'word' });
    expect(bursts[0]?.levelDb).toBe(-20);
  });

  it('stays quiet when the loud window is claimed speech or the cut is outside every word', () => {
    const levelWindowsDb = new Array<number | null>(100).fill(-60);
    levelWindowsDb[51] = -25;
    const claimed = findUnclaimedBursts({
      boundaries: [{ segmentId: 'L01', side: 'in', seconds: 1.02 }],
      words: [{ text: 'word', startSeconds: 0.9, endSeconds: 1.6 }],
      speechSpans: [{ startSeconds: 1.0, endSeconds: 1.5 }],
      levelWindowsDb,
      levelWindowSeconds: 0.02,
    });
    expect(claimed).toEqual([]);
    const outside = findUnclaimedBursts({
      boundaries: [{ segmentId: 'L01', side: 'in', seconds: 0.5 }],
      words: [{ text: 'word', startSeconds: 0.9, endSeconds: 1.6 }],
      speechSpans: [{ startSeconds: 1.0, endSeconds: 1.5 }],
      levelWindowsDb: levelWindowsDb.map((level, index) => (index === 25 ? -20 : level)),
      levelWindowSeconds: 0.02,
    });
    expect(outside).toEqual([]);
  });
});

describe('tighten ffmpeg argument builders', () => {
  it('trims pieces sample-aligned with atempo chains and join fades', () => {
    const plain = buildTightenPieceArgs({
      inputPath: 'reel.mp4',
      outputPath: 'piece.wav',
      inFrame: 15,
      outFrame: 35,
      outFrames: 20,
      tempo: 1,
      fadeSeconds: 0.008,
      rate: { num: 30, den: 1 },
    });
    expect(plain.join(' ')).toContain('atrim=start_sample=24000:end_sample=56000');
    expect(plain.join(' ')).not.toContain('atempo');
    expect(plain).toContain('pcm_s16le');
    const fast = buildTightenPieceArgs({
      inputPath: 'reel.mp4',
      outputPath: 'piece.wav',
      inFrame: 15,
      outFrame: 35,
      outFrames: 6,
      tempo: 3,
      fadeSeconds: 0.008,
      rate: { num: 30, den: 1 },
    });
    // ffmpeg atempo accepts one factor per filter in older builds:
    // 3.0 travels as the chain 2.0 then 1.5.
    expect(fast.join(' ')).toContain('atempo=2');
    expect(fast.join(' ')).toContain('atempo=1.5');
    // A tempo-1 piece is a plain trim: no length forcing.
    expect(plain.join(' ')).not.toContain('apad');
    const silence = buildTightenSilenceArgs({
      outputPath: 'gap.wav',
      frames: 4,
      rate: { num: 30, den: 1 },
    });
    expect(silence.join(' ')).toContain('anullsrc');
    // 4 frames at 30 fps and 48 kHz is 6400 samples.
    expect(silence.join(' ')).toContain('atrim=end_sample=6400');
  });

  it('forces a sped-up piece to its planned output length after atempo, before the fade', () => {
    // 37 input frames at tempo 1.3 plan floor(37 / 1.3) = 28 output
    // frames, while atempo alone would emit about 28.46 frames.
    const args = buildTightenPieceArgs({
      inputPath: 'reel.mp4',
      outputPath: 'piece.wav',
      inFrame: 0,
      outFrame: 37,
      outFrames: 28,
      tempo: 1.3,
      fadeSeconds: 0.008,
      rate: { num: 30, den: 1 },
    });
    const filter = args[args.indexOf('-af') + 1] ?? '';
    // 28 frames at 30 fps and 48 kHz is 44800 samples.
    expect(filter).toContain('atempo=1.3,apad,atrim=end_sample=44800,afade=');
    // The fade-out ends on the forced length (44800 / 48000 s), not
    // on the unforced atempo length (59200 / 1.3 / 48000 s).
    expect(filter).toContain('afade=t=out:st=0.925333:d=0.008');
    // A fractional rate rounds the planned length to whole samples:
    // 28 frames at 30000/1001 is 44844.8, so 44845 samples.
    const ntsc = buildTightenPieceArgs({
      inputPath: 'reel.mp4',
      outputPath: 'piece.wav',
      inFrame: 0,
      outFrame: 37,
      outFrames: 28,
      tempo: 1.3,
      fadeSeconds: 0,
      rate: { num: 30_000, den: 1001 },
    });
    expect(ntsc.join(' ')).toContain('apad,atrim=end_sample=44845');
  });

  it('renders a sped-up piece to exactly its planned sample count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cutwright-tighten-length-'));
    scratchDirs.push(dir);
    const sourcePath = join(dir, 'source.wav');
    const made = spawnSync(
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
        'sine=frequency=440:sample_rate=48000',
        '-t',
        '2',
        '-c:a',
        'pcm_s16le',
        '-ac',
        '1',
        sourcePath,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(made.status, `source generation failed: ${made.stderr}`).toBe(0);
    const piecePath = join(dir, 'piece.wav');
    const ran = spawnSync(
      'ffmpeg',
      buildTightenPieceArgs({
        inputPath: sourcePath,
        outputPath: piecePath,
        inFrame: 3,
        outFrame: 40,
        outFrames: 28,
        tempo: 1.3,
        fadeSeconds: 0.008,
        rate: { num: 30, den: 1 },
      }),
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(ran.status, `piece render failed: ${ran.stderr}`).toBe(0);
    // A canonical 44-byte WAV header precedes 16-bit mono samples, so
    // the data length gives the exact sample count.
    const wav = readFileSync(piecePath);
    const dataOffset = wav.indexOf('data', 12, 'latin1');
    expect(dataOffset).toBeGreaterThan(0);
    const dataBytes = wav.readUInt32LE(dataOffset + 4);
    expect(dataBytes / 2).toBe(44_800);
  });
});

/** One audio piece of a synthetic assembled reel, as a lavfi source. */
interface SyntheticPiece {
  /** lavfi source or filter chain for the piece. */
  source: string;
  /** Piece length in seconds. */
  seconds: number;
}

/** One planned segment span of a synthetic reel, in reel frames. */
interface SyntheticSegmentSpec {
  /** Segment id written into the measured timeline. */
  id: string;
  /** First reel frame of the segment. */
  inFrame: number;
  /** End reel frame (exclusive) of the segment. */
  outFrame: number;
}

/** One source word of a synthetic reel, in source seconds. */
interface SyntheticWordSpec {
  /** Word text. */
  text: string;
  /** Word start in source seconds. */
  start: number;
  /** Word end in source seconds. */
  end: number;
}

/** Paths of the synthetic reel fixture written by {@link buildSyntheticReel}. */
interface SyntheticReel {
  /** Assembled reel video path. */
  reelPath: string;
  /** Measured timeline JSON path. */
  timelinePath: string;
  /** Words JSON path. */
  wordsPath: string;
}

/**
 * Builds one synthetic assembled reel: the given lavfi pieces joined
 * under a testsrc picture, a measured timeline tiling the given
 * spans, and a words document. Shared by the executor cases so the
 * marker and blueprint wiring and the burst warning all run against
 * a really measured reel instead of planner-shaped inputs.
 *
 * @param dir - Scratch folder for the generated pieces and documents.
 * @param pieces - Audio pieces in reel order; lengths tile the reel.
 * @param segments - Measured segment spans tiling the reel frames.
 * @param words - Source words for the words document.
 * @returns The reel, timeline and words paths.
 */
function buildSyntheticReel(
  dir: string,
  pieces: SyntheticPiece[],
  segments: SyntheticSegmentSpec[],
  words: SyntheticWordSpec[],
): SyntheticReel {
  const piecePaths: string[] = [];
  for (const [index, piece] of pieces.entries()) {
    const piecePath = join(dir, `tone-${String(index)}.wav`);
    const made = spawnSync(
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
        piece.source,
        '-t',
        String(piece.seconds),
        '-c:a',
        'pcm_s16le',
        piecePath,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(made.status, `piece generation failed: ${made.stderr}`).toBe(0);
    piecePaths.push(piecePath);
  }
  const listPath = join(dir, 'audio-list.txt');
  writeFileSync(listPath, `${piecePaths.map((path) => `file '${path}'`).join('\n')}\n`, 'utf8');
  const voicePath = join(dir, 'assembled-voice.wav');
  const joined = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listPath,
      '-c:a',
      'pcm_s16le',
      voicePath,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(joined.status, `audio join failed: ${joined.stderr}`).toBe(0);
  const durationSeconds = pieces.reduce((total, piece) => total + piece.seconds, 0);
  const reelPath = join(dir, 'reel.mp4');
  const muxed = spawnSync(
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
      `testsrc=size=320x240:rate=30:duration=${String(durationSeconds)}`,
      '-i',
      voicePath,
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
      reelPath,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(muxed.status, `reel mux failed: ${muxed.stderr}`).toBe(0);

  const planned = (spec: SyntheticSegmentSpec): PlannedSegment => ({
    id: spec.id,
    source: 'A',
    sourcePath: reelPath,
    inFrame: spec.inFrame,
    outFrame: spec.outFrame,
    inSeconds: spec.inFrame / 30,
    outSeconds: spec.outFrame / 30,
    inPinned: false,
    outPinned: false,
    firstOnsetSeconds: spec.inFrame / 30,
    lastOffsetSeconds: spec.outFrame / 30,
    windowStartFrame: spec.inFrame,
    windowEndFrame: spec.outFrame,
    skipBeforeFrames: 0,
    skipAfterFrames: 0,
  });
  const timelinePath = join(dir, 'measured-timeline.json');
  writeFileSync(
    timelinePath,
    `${JSON.stringify(buildCutTimeline(segments.map(planned), { num: 30, den: 1 }))}\n`,
    'utf8',
  );
  const wordsPath = join(dir, 'words.json');
  writeFileSync(wordsPath, `${JSON.stringify({ words })}\n`, 'utf8');
  return { reelPath, timelinePath, wordsPath };
}

describe('tighten node (task P4.04)', () => {
  it('declares the voice, words and timeline outputs at the planned 512 MB', () => {
    expect(tightenNode.kind).toBe('tighten');
    expect(tightenNode.inputs).toEqual({ video: 'video', timeline: 'timeline', words: 'words' });
    expect(tightenNode.outputs).toEqual({ voice: 'audio', words: 'words', timeline: 'timeline' });
    expect(tightenNode.resources.memoryMb).toBe(512);
    expect(tightenNode.resources.heavy).toBe(true);
    expect(tightenNode.resources.decoders4k).toBeUndefined();
    expect(tightenNode.deterministic).toBe(true);
    // The compiler's current v0 tighten params (gap pair plus join
    // fade frames) must keep parsing against the real schema.
    const compiled = TightenParamsSchema.parse({
      gapFrames: { minFrames: 4, maxFrames: 5 },
      joinFadeFrames: 0,
    });
    expect(compiled.gapFrames.minFrames).toBe(4);
  });

  it('refuses without the wired words input', async () => {
    const params = TightenParamsSchema.parse({ rate: { num: 30, den: 1 } });
    const { ctx } = makeContext(params, {});
    await expect(createTightenNode().execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001', data: { reason: 'missing-input', input: 'words' } },
    });
  });

  it('tightens a synthetic assembled reel into voice.wav, words.json and timeline.json', async () => {
    const dir = scratchDir();
    // Assembled reel audio: silence, tone, silence, tone, a long
    // silence, tone, silence (4.0 s at 30 fps = 120 frames), muxed
    // under a small testsrc picture like the cut-reel fixtures.
    const { reelPath, timelinePath, wordsPath } = buildSyntheticReel(
      dir,
      [
        { source: 'anullsrc=channel_layout=mono:sample_rate=48000', seconds: 0.5 },
        { source: 'sine=frequency=440:sample_rate=48000', seconds: 0.4 },
        { source: 'anullsrc=channel_layout=mono:sample_rate=48000', seconds: 0.4 },
        { source: 'sine=frequency=440:sample_rate=48000', seconds: 0.4 },
        { source: 'anullsrc=channel_layout=mono:sample_rate=48000', seconds: 0.9 },
        { source: 'sine=frequency=440:sample_rate=48000', seconds: 0.5 },
        { source: 'anullsrc=channel_layout=mono:sample_rate=48000', seconds: 0.9 },
      ],
      [
        { id: 'L01', inFrame: 0, outFrame: 75 },
        { id: 'L02', inFrame: 75, outFrame: 120 },
      ],
      [
        { text: 'one', start: 0.55, end: 0.85 },
        { text: 'two', start: 1.35, end: 1.65 },
        { text: 'three', start: 2.65, end: 3.05 },
      ],
    );

    // The marker at 2.6 s sits inside L02's source span (2.5 to
    // 4.0 s) and the blueprint declares L02 a sped-up setup with
    // two shots: both must reach the planner through the executor,
    // with no explicit chapterBreakBefore to fall back on.
    const params = TightenParamsSchema.parse({
      rate: { num: 30, den: 1 },
      gapFrames: { minFrames: 4, maxFrames: 5 },
      chapterGapFrames: { minFrames: 9, maxFrames: 12 },
      markers: [{ name: 'Chapter 2', atSeconds: 2.6 }],
      segments: [
        {
          id: 'L02',
          setup: true,
          atempo: 1.25,
          shots: [
            { startFrame: 75, layout: 'S', zoom: 1 },
            { startFrame: 90, layout: 'S', zoom: 1.08 },
          ],
        },
      ],
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(reelPath, 'video'),
      timeline: fileAsset(timelinePath, 'timeline'),
      words: fileAsset(wordsPath, 'words'),
    });
    const result = await createTightenNode().execute(ctx);
    expect(existsSync(result.voice.path)).toBe(true);
    expect(existsSync(result.words.path)).toBe(true);
    expect(existsSync(result.timeline.path)).toBe(true);
    // voice.wav is 32-bit float PCM.
    const voiceProbe = await probeMedia(result.voice.path);
    expect(voiceProbe.audio?.codecName).toBe('pcm_f32le');
    expect(voiceProbe.durationSeconds).toBeGreaterThan(1.2);
    expect(voiceProbe.durationSeconds).toBeLessThan(2.2);
    // Word count in equals word count out, on reel times.
    const wordsOut = JSON.parse(readFileSync(result.words.path, 'utf8')) as {
      words: { text: string; start: number; end: number; seg: string }[];
    };
    expect(wordsOut.words.map((word) => word.text)).toEqual(['one', 'two', 'three']);
    expect(wordsOut.words.map((word) => word.seg)).toEqual(['L01', 'L01', 'L02']);
    // Timeline rows carry f0/f1/src_in and preset-range gaps. The
    // marker inside L02's source span opens a chapter, so the gap
    // after L01 is the chapter minimum, not the act minimum.
    const timelineOut = JSON.parse(readFileSync(result.timeline.path, 'utf8')) as {
      frames: number;
      segments: {
        id: string;
        f0: number;
        f1: number;
        src_in: number;
        gap: number | null;
        gap_kind: 'act' | 'chapter' | null;
        atempo: number;
        setup: boolean;
        shots: { f0: number; f1: number; layout: string | null; zoom: number | null }[];
      }[];
    };
    expect(timelineOut.segments.map((segment) => segment.id)).toEqual(['L01', 'L02']);
    expect(timelineOut.segments[0]?.f0).toBe(0);
    expect(timelineOut.segments[0]?.gap).toBe(9);
    expect(timelineOut.segments[0]?.gap_kind).toBe('chapter');
    expect(timelineOut.segments[1]?.gap).toBeNull();
    expect(timelineOut.segments[1]?.gap_kind).toBeNull();
    expect(timelineOut.segments[1]?.f1).toBe(timelineOut.frames);
    expect(timelineOut.segments[0]?.src_in).toBe(0);
    expect(timelineOut.segments[1]?.src_in).toBe(2.5);
    // The blueprint reaches the timeline: L02 runs at its declared
    // tempo as a setup segment, and its two shots map onto the
    // segment span inside the tightened output.
    expect(timelineOut.segments[0]?.atempo).toBe(1);
    expect(timelineOut.segments[0]?.setup).toBe(false);
    expect(timelineOut.segments[1]?.atempo).toBe(1.25);
    expect(timelineOut.segments[1]?.setup).toBe(true);
    const mappedShots = timelineOut.segments[1]?.shots ?? [];
    expect(mappedShots).toHaveLength(2);
    expect(mappedShots[0]?.f0).toBe(timelineOut.segments[1]?.f0);
    expect(mappedShots[0]?.layout).toBe('S');
    expect(mappedShots[0]?.zoom).toBe(1);
    expect(mappedShots[1]?.f0).toBeGreaterThan(mappedShots[0]?.f0 ?? 0);
    expect(mappedShots[1]?.f1).toBe(timelineOut.segments[1]?.f1);
    expect(mappedShots[1]?.layout).toBe('S');
    expect(mappedShots[1]?.zoom).toBe(1.08);
  }, 180_000);

  it('warns CR-W3302 through the executor when a cut inside a word has an unclaimed burst', async () => {
    const dir = scratchDir();
    // Silence, a quiet burst below the silence-detection line, then
    // the loud tone: the burst sits inside measured silence (so no
    // speech span claims it) yet above the level floor, and the
    // first piece's in-cut lands inside the ASR word around it.
    const { reelPath, timelinePath, wordsPath } = buildSyntheticReel(
      dir,
      [
        { source: 'anullsrc=channel_layout=mono:sample_rate=48000', seconds: 0.5 },
        { source: 'sine=frequency=440:sample_rate=48000,volume=0.01', seconds: 0.1 },
        { source: 'sine=frequency=440:sample_rate=48000', seconds: 0.5 },
        { source: 'anullsrc=channel_layout=mono:sample_rate=48000', seconds: 0.9 },
      ],
      [{ id: 'L01', inFrame: 0, outFrame: 60 }],
      [{ text: 'burstword', start: 0.45, end: 0.95 }],
    );
    const params = TightenParamsSchema.parse({ rate: { num: 30, den: 1 } });
    const { ctx, findings } = makeContext(params, {
      video: fileAsset(reelPath, 'video'),
      timeline: fileAsset(timelinePath, 'timeline'),
      words: fileAsset(wordsPath, 'words'),
    });
    const result = await createTightenNode().execute(ctx);
    // Tightening still proceeds; the burst is a warning, not a refusal.
    expect(existsSync(result.voice.path)).toBe(true);
    const bursts = findings.filter((findingItem) => findingItem.code === 'CR-W3302');
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.data).toMatchObject({
      segment: 'L01',
      side: 'in',
      wordText: 'burstword',
      reason: 'unclaimed-burst',
    });
  }, 180_000);
});
