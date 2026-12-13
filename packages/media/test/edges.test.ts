import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { afterAll, describe, expect, it } from 'vitest';

import {
  JOIN_FADE_SECONDS,
  buildJoinFadeFilter,
  checkEdgeSilence,
  formatEdgeTrace,
  measureEdgeTrace,
  planChoiceEdges,
} from '../src/edges.js';
import type { EdgeSourceMeasurement, EdgeWord } from '../src/edges.js';
import type { SilenceSpan } from '../src/silence.js';

/**
 * Tests for measured cut edges (task P4.03, port of the Studio kit
 * `edges.py`): a picked range becomes timed edges that sit in measured
 * silence on the raw microphone audio, with the previous and next
 * spoken words (a verdict, a countdown) kept outside the join. The
 * pure cases feed silence spans and words directly; the trace case
 * generates a tone burst with known timing so the measured RMS trace
 * around an edge can be pinned.
 */

/** One aligned word row for the pure planner cases. */
function word(text: string, startSeconds: number, endSeconds: number): EdgeWord {
  return { text, startSeconds, endSeconds };
}

/** Silences of a 6 s file: speech at 1.86-2.90 and 3.30-4.20 only. */
const SILENCES: SilenceSpan[] = [
  { startSeconds: 0, endSeconds: 1.86 },
  { startSeconds: 2.9, endSeconds: 3.3 },
  { startSeconds: 4.2, endSeconds: 6 },
];

/** Scratch folder for the generated tone file, removed after the suite. */
let scratchDir = '';

afterAll(() => {
  if (scratchDir !== '') {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

describe('planChoiceEdges', () => {
  it('places the in edge one lead before the first onset and the out edge after the decay', () => {
    // Pick covers the word at 2.00-2.50; the speech span starts at
    // 1.86, so the in edge keeps the 0.06 s lead the kit keeps, and
    // the out edge lands 0.04 s into the silence after 2.90.
    const planned = planChoiceEdges(
      [{ id: 'L01', startSeconds: 2.0, endSeconds: 2.5 }],
      [word('hello', 2.0, 2.5)],
      SILENCES,
      6,
    );
    expect(planned).toHaveLength(1);
    expect(planned[0]?.inSeconds).toBeCloseTo(1.8, 6);
    expect(planned[0]?.outSeconds).toBeCloseTo(2.94, 6);
    expect(planned[0]?.onsetSeconds).toBeCloseTo(1.86, 6);
    expect(planned[0]?.offsetSeconds).toBeCloseTo(2.9, 6);
  });

  it('keeps a verdict word before the pick outside the in edge', () => {
    // The verdict ends at 1.80 and the take onset is 1.86: the lead
    // would land at 1.80, inside the verdict tail, so the guard puts
    // the edge 0.02 s after the verdict word ends instead.
    const planned = planChoiceEdges(
      [{ id: 'L01', startSeconds: 2.0, endSeconds: 2.5 }],
      [word('no', 1.5, 1.8), word('hello', 2.0, 2.5)],
      SILENCES,
      6,
    );
    expect(planned[0]?.previousWordEndSeconds).toBe(1.8);
    expect(planned[0]?.inSeconds).toBeCloseTo(1.82, 6);
  });

  it('caps the out edge before the next word when the decay runs into it', () => {
    // The verdict starts at 2.60 inside the same speech span as the
    // take (no silence between them), so the out edge caps at the
    // next word start minus 0.04 s and the checker must flag it.
    const planned = planChoiceEdges(
      [{ id: 'L02', startSeconds: 2.0, endSeconds: 2.5 }],
      [word('hello', 2.0, 2.5), word('no', 2.6, 2.8)],
      SILENCES,
      6,
    );
    expect(planned[0]?.nextWordStartSeconds).toBe(2.6);
    expect(planned[0]?.outSeconds).toBeCloseTo(2.56, 6);
  });

  it('plans edges for an untimed take from the speech span over the pick', () => {
    // No aligned words inside the pick (the aligner skipped the
    // take): the edges come from the span sounding over the range.
    const planned = planChoiceEdges(
      [{ id: 'L03', startSeconds: 2.0, endSeconds: 2.5 }],
      [],
      SILENCES,
      6,
    );
    expect(planned[0]?.onsetSeconds).toBeCloseTo(1.86, 6);
    expect(planned[0]?.offsetSeconds).toBeCloseTo(2.9, 6);
    expect(planned[0]?.inSeconds).toBeCloseTo(1.8, 6);
    expect(planned[0]?.outSeconds).toBeCloseTo(2.94, 6);
  });

  it('keeps edges outside aligned words that outrun the measured decay', () => {
    // The word tail drops under the silence floor at 2.40 s, but
    // the aligner ends the word at 2.50 s: the offset follows the
    // word end so the out edge never lands inside the word.
    const planned = planChoiceEdges(
      [{ id: 'L05', startSeconds: 2.0, endSeconds: 2.5 }],
      [word('hello', 2.0, 2.5)],
      [
        { startSeconds: 0, endSeconds: 1.86 },
        { startSeconds: 2.4, endSeconds: 6 },
      ],
      6,
    );
    expect(planned[0]?.offsetSeconds).toBeCloseTo(2.5, 6);
    expect(planned[0]?.outSeconds).toBeCloseTo(2.54, 6);
  });

  it('refuses an inverted choice range instead of planning crossing edges', () => {
    expect(() =>
      planChoiceEdges([{ id: 'L04', startSeconds: 2.5, endSeconds: 2.0 }], [], SILENCES, 6),
    ).toThrowError(CutroomError);
  });
});

describe('checkEdgeSilence', () => {
  /** Measurement of the shared 6 s fixture for one source path. */
  const measurement = (): EdgeSourceMeasurement => ({
    silences: SILENCES,
    words: [word('hello', 2.0, 2.5)],
    durationSeconds: 6,
  });

  it('passes edges that sit in the silence before and after the words', () => {
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 1.8, outSeconds: 2.94 }],
      new Map([['a.wav', measurement()]]),
    );
    expect(violations).toEqual([]);
  });

  it('catches a clipped onset inside the first word', () => {
    // The fixture the task names: the in edge at 2.20 lands inside
    // the spoken word (2.00-2.50), so the onset is clipped.
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 2.2, outSeconds: 2.94 }],
      new Map([['a.wav', measurement()]]),
    );
    expect(violations).toContainEqual(
      expect.objectContaining({
        segmentId: 'L01',
        side: 'in',
        reason: 'word-across-join',
        wordText: 'hello',
      }),
    );
  });

  it('catches a clipped tail inside the last word', () => {
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 1.8, outSeconds: 2.3 }],
      new Map([['a.wav', measurement()]]),
    );
    expect(violations).toContainEqual(
      expect.objectContaining({ segmentId: 'L01', side: 'out', reason: 'word-across-join' }),
    );
  });

  it('catches a breath burst between the in edge and the first word', () => {
    // A short speech span at 1.70-1.78 sounds before the take onset
    // span: the edge at 1.60 sits in silence, but the burst crosses
    // the join into the segment.
    const withBurst: EdgeSourceMeasurement = {
      silences: [
        { startSeconds: 0, endSeconds: 1.7 },
        { startSeconds: 1.78, endSeconds: 1.86 },
        ...SILENCES.slice(1),
      ],
      words: [word('hello', 2.0, 2.5)],
      durationSeconds: 6,
    };
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 1.6, outSeconds: 2.94 }],
      new Map([['a.wav', withBurst]]),
    );
    expect(violations).toContainEqual(
      expect.objectContaining({ segmentId: 'L01', side: 'in', reason: 'burst-across-join' }),
    );
  });

  it('passes a take with several sentences and no burst at the join', () => {
    // Two spoken spans belong to the take itself (two sentences);
    // only a burst after the last word may sit across the out join.
    const severalSentences: EdgeSourceMeasurement = {
      silences: [
        { startSeconds: 0, endSeconds: 1.86 },
        { startSeconds: 2.9, endSeconds: 3.3 },
        { startSeconds: 4.2, endSeconds: 6 },
      ],
      words: [word('hello', 2.0, 2.5), word('world', 3.5, 4.0)],
      durationSeconds: 6,
    };
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 1.8, outSeconds: 4.24 }],
      new Map([['a.wav', severalSentences]]),
    );
    expect(violations).toEqual([]);
  });

  it('passes an untimed take spanning two speech spans with no burst at the join', () => {
    // No aligned words overlap the segment (the aligner skipped the
    // take), so both spoken spans are the take itself: with no last
    // word or span to anchor an out burst, the second sentence span
    // must not read as a burst across the out join.
    const untimed: EdgeSourceMeasurement = {
      silences: SILENCES,
      words: [],
      durationSeconds: 6,
    };
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 1.8, outSeconds: 4.24 }],
      new Map([['a.wav', untimed]]),
    );
    expect(violations).toEqual([]);
  });

  it('catches a burst after the last timed word before the out edge', () => {
    // Same spans as the untimed case, but timed: the last word sits
    // in the first span, so the second span sounds after the last
    // word's decay and crosses the out join as a burst.
    const timedWithBurst: EdgeSourceMeasurement = {
      silences: SILENCES,
      words: [word('hello', 2.0, 2.5)],
      durationSeconds: 6,
    };
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 1.8, outSeconds: 4.24 }],
      new Map([['a.wav', timedWithBurst]]),
    );
    expect(violations).toContainEqual(
      expect.objectContaining({ segmentId: 'L01', side: 'out', reason: 'burst-across-join' }),
    );
  });

  it('catches a verdict word sounding across the out join', () => {
    // The verdict starts inside the segment tail and keeps sounding
    // past the out edge: speech continues across the join.
    const withVerdict: EdgeSourceMeasurement = {
      silences: [
        { startSeconds: 0, endSeconds: 1.86 },
        { startSeconds: 3.4, endSeconds: 6 },
      ],
      words: [word('hello', 2.0, 2.5), word('no', 3.0, 3.35)],
      durationSeconds: 6,
    };
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 1.8, outSeconds: 3.2 }],
      new Map([['a.wav', withVerdict]]),
    );
    expect(violations).toContainEqual(
      expect.objectContaining({
        segmentId: 'L01',
        side: 'out',
        reason: 'word-across-join',
        wordText: 'no',
      }),
    );
  });

  it('flags edges that cross each other', () => {
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: 3, outSeconds: 2 }],
      new Map([['a.wav', measurement()]]),
    );
    expect(violations).toContainEqual(
      expect.objectContaining({ segmentId: 'L01', reason: 'edges-cross' }),
    );
  });

  it('accepts the edges the planner placed for the same measurement', () => {
    const planned = planChoiceEdges(
      [{ id: 'L01', startSeconds: 2.0, endSeconds: 2.5 }],
      [word('hello', 2.0, 2.5)],
      SILENCES,
      6,
    );
    const edge = planned[0];
    expect(edge).toBeDefined();
    if (edge === undefined) {
      return;
    }
    const violations = checkEdgeSilence(
      [{ id: 'L01', sourcePath: 'a.wav', inSeconds: edge.inSeconds, outSeconds: edge.outSeconds }],
      new Map([['a.wav', measurement()]]),
    );
    expect(violations).toEqual([]);
  });
});

describe('buildJoinFadeFilter', () => {
  it('fades 8 ms in at the head and 8 ms out at the clip tail', () => {
    expect(JOIN_FADE_SECONDS).toBe(0.008);
    const filter = buildJoinFadeFilter(2);
    expect(filter).toContain('afade=t=in:d=0.008');
    expect(filter).toContain('afade=t=out:st=1.992:d=0.008');
  });

  it('clamps the fade to half a very short clip', () => {
    const filter = buildJoinFadeFilter(0.01);
    expect(filter).toContain('afade=t=in:d=0.005');
    expect(filter).toContain('afade=t=out:st=0.005:d=0.005');
  });

  it('builds no fade when the fade length is zero', () => {
    expect(buildJoinFadeFilter(2, 0)).toBe('');
  });
});

describe('edge traces', () => {
  it('slices the in trace three windows before and six from the edge', () => {
    const levels = Array.from({ length: 20 }, (_value, index) => index - 60);
    const trace = formatEdgeTrace(levels, 0.24, 'in');
    // Edge window index 12 (0.24 / 0.02): windows 9..17 spelled out.
    expect(trace).toBe('-51 -50 -49 -48 -47 -46 -45 -44 -43');
  });

  it('slices the out trace eight windows before and three from the edge', () => {
    const levels = Array.from({ length: 20 }, (_value, index) => index - 60);
    const trace = formatEdgeTrace(levels, 0.24, 'out');
    expect(trace).toBe('-56 -55 -54 -53 -52 -51 -50 -49 -48 -47 -46');
  });

  it('measures the trace of a real tone onset on the raw audio', async () => {
    scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-edges-'));
    const tonePath = join(scratchDir, 'tone.wav');
    const generation = spawnSync(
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
        "aevalsrc='0.5*sin(2*PI*440*t)*between(t\\,1.0\\,2.0)':sample_rate=48000:duration=3:channel_layout=mono",
        '-map',
        '0:a',
        '-c:a',
        'pcm_s16le',
        tonePath,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(generation.status, generation.stderr).toBe(0);

    // The in edge sits 0.06 s before the 1.00 s onset: the early
    // trace windows are silent (-inf) and the later ones carry the
    // tone level (about -9 dBFS for amplitude 0.5... near -6 dBFS).
    const trace = await measureEdgeTrace(tonePath, 0.94, 'in');
    const values = trace.split(' ').map((entry) => (entry === '-inf' ? -Infinity : Number(entry)));
    expect(values).toHaveLength(9);
    expect(values[0]).toBe(-Infinity);
    const lastValue = values.at(-1) ?? -Infinity;
    expect(lastValue).toBeGreaterThan(-20);
  }, 120_000);
});
