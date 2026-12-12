import { describe, expect, it } from 'vitest';

import {
  CUE_INVALID_FRAME_CODE,
  CUE_OVERLAP_CODE,
  CUE_SAFE_AREA_CODE,
  CUE_WORD_TIMING_CODE,
  REEL_SAFE_AREA,
  runCueQa,
} from '../src/cue-qa.js';
import type { CueQaCue, CueQaWord } from '../src/cue-qa.js';

/**
 * Cue QA (task P5.03, ported from the Studio series `cues.py` checks):
 * word-anchored cues land within one frame of their word, cues on one
 * layer never overlap unless the layer allows it, and cue crops stay
 * inside the safe area. Each seeded fault below must be caught.
 */

/** Aligned words the fixtures check against. */
const TEST_WORDS: readonly CueQaWord[] = [
  { segmentId: 'L04', text: '۱۴۰۰', startFrame: 210, endFrame: 225 },
  { segmentId: 'L04', text: '۱۴۰۰', startFrame: 245, endFrame: 260 },
  { segmentId: 'L04', text: 'نسخه', startFrame: 190, endFrame: 205 },
];

/**
 * Builds one QA cue on the back layer anchored to a frame.
 *
 * @param overrides - Cue fields to replace for one fixture.
 * @returns The cue.
 */
function frameCue(overrides: Partial<CueQaCue> = {}): CueQaCue {
  return {
    block: 'series/counter',
    layer: 'back',
    startFrame: 210,
    endFrame: 240,
    anchor: { kind: 'frame' },
    ...overrides,
  };
}

/**
 * Builds one word-anchored QA cue on the word `۱۴۰۰` in segment L04.
 *
 * @param startFrame - Frame the cue actually starts on.
 * @param occurrence - Occurrence of the word the cue claims.
 * @returns The cue.
 */
function wordCue(startFrame: number, occurrence = 0): CueQaCue {
  return {
    block: 'series/counter',
    layer: 'back',
    startFrame,
    endFrame: startFrame + 30,
    anchor: { kind: 'word', segmentId: 'L04', word: '۱۴۰۰', occurrence },
  };
}

describe('runCueQa word timing (P5.03)', () => {
  it('passes a clean cue set', () => {
    const findings = runCueQa([wordCue(210), frameCue({ startFrame: 300, endFrame: 330 })], {
      words: TEST_WORDS,
    });
    expect(findings).toEqual([]);
  });

  it('passes a cue one frame after its word', () => {
    expect(runCueQa([wordCue(211)], { words: TEST_WORDS })).toEqual([]);
  });

  it('passes a cue one frame before its word', () => {
    expect(runCueQa([wordCue(209)], { words: TEST_WORDS })).toEqual([]);
  });

  it('catches a cue two frames after its word', () => {
    const findings = runCueQa([wordCue(212)], { words: TEST_WORDS });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe(CUE_WORD_TIMING_CODE);
    expect(findings[0]?.location?.frame).toBe(212);
    expect(findings[0]?.data?.expectedFrame).toBe(210);
    expect(findings[0]?.data?.actualFrame).toBe(212);
    expect(findings[0]?.data?.deltaFrames).toBe(2);
  });

  it('checks the requested occurrence of a repeated word', () => {
    expect(runCueQa([wordCue(245, 1)], { words: TEST_WORDS })).toEqual([]);
    const findings = runCueQa([wordCue(210, 1)], { words: TEST_WORDS });
    expect(findings.map((item) => item.code)).toEqual([CUE_WORD_TIMING_CODE]);
    expect(findings[0]?.data?.expectedFrame).toBe(245);
  });

  it('catches a word anchor the words do not hold', () => {
    const findings = runCueQa([wordCue(210, 5)], { words: TEST_WORDS });
    expect(findings.map((item) => item.code)).toEqual([CUE_WORD_TIMING_CODE]);
    expect(findings[0]?.message).toContain('۱۴۰۰');
  });

  it('skips word timing when no words are supplied', () => {
    expect(runCueQa([wordCue(999)])).toEqual([]);
  });

  it('skips timing for non-word anchors even when words are supplied', () => {
    expect(
      runCueQa([frameCue({ startFrame: 999, endFrame: 1020 })], { words: TEST_WORDS }),
    ).toEqual([]);
  });
});

describe('runCueQa overlap (P5.03)', () => {
  it('catches two cues overlapping on one layer', () => {
    const findings = runCueQa([
      frameCue({ startFrame: 100, endFrame: 160 }),
      frameCue({ startFrame: 140, endFrame: 200 }),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe(CUE_OVERLAP_CODE);
    expect(findings[0]?.location?.frame).toBe(140);
    expect(findings[0]?.data?.layer).toBe('back');
    expect(findings[0]?.data?.overlapStartFrame).toBe(140);
    expect(findings[0]?.data?.overlapEndFrame).toBe(160);
  });

  it('passes cues that only touch at a boundary frame', () => {
    const findings = runCueQa([
      frameCue({ startFrame: 100, endFrame: 160 }),
      frameCue({ startFrame: 160, endFrame: 220 }),
    ]);
    expect(findings).toEqual([]);
  });

  it('passes overlapping cues on different layers', () => {
    const findings = runCueQa([
      frameCue({ layer: 'back', startFrame: 100, endFrame: 160 }),
      frameCue({ layer: 'front', startFrame: 120, endFrame: 180 }),
    ]);
    expect(findings).toEqual([]);
  });

  it('allows overlap on a layer the caller allows', () => {
    const findings = runCueQa(
      [
        frameCue({ layer: 'wall', startFrame: 100, endFrame: 160 }),
        frameCue({ layer: 'wall', startFrame: 140, endFrame: 200 }),
      ],
      { allowOverlappingLayers: ['wall'] },
    );
    expect(findings).toEqual([]);
  });

  it('reports every overlapping pair of a long cue', () => {
    const findings = runCueQa([
      frameCue({ startFrame: 100, endFrame: 300 }),
      frameCue({ startFrame: 120, endFrame: 150 }),
      frameCue({ startFrame: 200, endFrame: 230 }),
    ]);
    expect(findings.map((item) => item.code)).toEqual([CUE_OVERLAP_CODE, CUE_OVERLAP_CODE]);
  });

  it('reports pairs in timeline order regardless of cue order', () => {
    const findings = runCueQa([
      frameCue({ startFrame: 140, endFrame: 200 }),
      frameCue({ startFrame: 100, endFrame: 160 }),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.location?.frame).toBe(140);
  });
});

describe('runCueQa safe area (P5.03)', () => {
  it('pins the reel safe area from the Studio cue QA defaults', () => {
    expect(REEL_SAFE_AREA).toEqual({ x: 60, y: 240, width: 960, height: 1380 });
  });

  it('passes a crop inside the safe area', () => {
    const findings = runCueQa([frameCue({ crop: { x: 100, y: 300, width: 200, height: 200 } })], {
      safeArea: REEL_SAFE_AREA,
    });
    expect(findings).toEqual([]);
  });

  it('passes a crop exactly on the safe area edges', () => {
    const findings = runCueQa([frameCue({ crop: { ...REEL_SAFE_AREA } })], {
      safeArea: REEL_SAFE_AREA,
    });
    expect(findings).toEqual([]);
  });

  it('catches a crop crossing the right safe edge', () => {
    const findings = runCueQa([frameCue({ crop: { x: 900, y: 300, width: 200, height: 200 } })], {
      safeArea: REEL_SAFE_AREA,
    });
    expect(findings.map((item) => item.code)).toEqual([CUE_SAFE_AREA_CODE]);
    expect(findings[0]?.location?.frame).toBe(210);
  });

  it('catches a crop above the safe top', () => {
    const findings = runCueQa([frameCue({ crop: { x: 100, y: 100, width: 200, height: 200 } })], {
      safeArea: REEL_SAFE_AREA,
    });
    expect(findings.map((item) => item.code)).toEqual([CUE_SAFE_AREA_CODE]);
  });

  it('checks crops against the reel safe area by default', () => {
    const findings = runCueQa([frameCue({ crop: { x: 0, y: 0, width: 50, height: 50 } })]);
    expect(findings.map((item) => item.code)).toEqual([CUE_SAFE_AREA_CODE]);
  });

  it('catches a zero-width crop as outside the safe area', () => {
    const findings = runCueQa([frameCue({ crop: { x: 100, y: 300, width: 0, height: 200 } })]);
    expect(findings.map((item) => item.code)).toEqual([CUE_SAFE_AREA_CODE]);
  });

  it('catches a negative-height crop as outside the safe area', () => {
    const findings = runCueQa([frameCue({ crop: { x: 100, y: 300, width: 200, height: -5 } })]);
    expect(findings.map((item) => item.code)).toEqual([CUE_SAFE_AREA_CODE]);
  });

  it('catches a crop with a non-finite edge as outside the safe area', () => {
    const findings = runCueQa([
      frameCue({ crop: { x: Number.NaN, y: 300, width: 200, height: 200 } }),
    ]);
    expect(findings.map((item) => item.code)).toEqual([CUE_SAFE_AREA_CODE]);
  });

  it('skips cues without a crop', () => {
    const findings = runCueQa([frameCue()], { safeArea: REEL_SAFE_AREA });
    expect(findings).toEqual([]);
  });
});

describe('runCueQa cueIndex labels (P5.03 review)', () => {
  it('labels a word-timing finding with the cue cueIndex, not the filtered position', () => {
    const findings = runCueQa([{ ...wordCue(212), cueIndex: 7 }], { words: TEST_WORDS });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('Cue 7');
    expect(findings[0]?.data?.cueIndex).toBe(7);
  });

  it('labels overlap findings with the cue cueIndex values of a filtered list', () => {
    const findings = runCueQa([
      { ...frameCue({ startFrame: 100, endFrame: 160 }), cueIndex: 3 },
      { ...frameCue({ startFrame: 140, endFrame: 200 }), cueIndex: 9 },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('Cues 3 and 9');
    expect(findings[0]?.data?.cueIndexes).toEqual([3, 9]);
  });

  it('labels a safe-area finding with the cue cueIndex, not the filtered position', () => {
    const findings = runCueQa([
      { ...frameCue({ crop: { x: 0, y: 0, width: 50, height: 50 } }), cueIndex: 11 },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('Cue 11');
    expect(findings[0]?.data?.cueIndex).toBe(11);
  });
});

describe('runCueQa invalid frames (P5.03 review)', () => {
  it('reports a negative cue start as a finding instead of throwing', () => {
    const findings = runCueQa([frameCue({ startFrame: -5, endFrame: 20 })], { words: TEST_WORDS });
    expect(findings.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
    expect(findings[0]?.location?.frame).toBeUndefined();
    expect(findings[0]?.message).toContain('series/counter');
  });

  it('reports a fractional cue start as a finding instead of throwing', () => {
    const findings = runCueQa([frameCue({ startFrame: 210.5, endFrame: 240 })]);
    expect(findings.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
    expect(findings[0]?.message).toContain('210.5');
  });

  it('reports a fractional cue end as a finding', () => {
    const findings = runCueQa([frameCue({ startFrame: 210, endFrame: 240.5 })]);
    expect(findings.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
    expect(findings[0]?.message).toContain('240.5');
  });

  it('reports a NaN cue span instead of silently passing word timing', () => {
    const findings = runCueQa([wordCue(Number.NaN)], { words: TEST_WORDS });
    expect(findings.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
  });

  it('reports a cue whose end is not after its start', () => {
    const empty = runCueQa([frameCue({ startFrame: 100, endFrame: 100 })]);
    expect(empty.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
    expect(empty[0]?.location?.frame).toBe(100);
    const inverted = runCueQa([frameCue({ startFrame: 100, endFrame: 90 })]);
    expect(inverted.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
  });

  it('accepts a zero-length word span but reports an inverted one', () => {
    // A word shorter than one frame rounds to startFrame === endFrame
    // in migrated reels; that is usable, an inverted span is not.
    const emptyWords: readonly CueQaWord[] = [
      ...TEST_WORDS,
      { segmentId: 'L04', text: 'و', startFrame: 500, endFrame: 500 },
    ];
    expect(runCueQa([frameCue()], { words: emptyWords })).toEqual([]);
    const invertedWords: readonly CueQaWord[] = [
      ...TEST_WORDS,
      { segmentId: 'L04', text: 'و', startFrame: 500, endFrame: 490 },
    ];
    const findings = runCueQa([frameCue()], { words: invertedWords });
    expect(findings.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
  });

  it('reports an invalid word frame instead of silently passing timing', () => {
    const badWords: readonly CueQaWord[] = [
      ...TEST_WORDS,
      { segmentId: 'L04', text: 'بد', startFrame: Number.NaN, endFrame: 300 },
    ];
    const findings = runCueQa([frameCue()], { words: badWords });
    expect(findings.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE]);
    expect(findings[0]?.message).toContain('بد');
  });

  it('reports a word anchor missing its word', () => {
    const cue = { ...wordCue(210), anchor: { kind: 'word', segmentId: 'L04' } };
    const findings = runCueQa([cue], { words: TEST_WORDS });
    expect(findings.map((item) => item.code)).toEqual([CUE_WORD_TIMING_CODE]);
    expect(findings[0]?.message).toContain('word');
  });

  it('reports a word anchor missing its segment', () => {
    const cue = { ...wordCue(210), anchor: { kind: 'word', word: '۱۴۰۰' } };
    const findings = runCueQa([cue], { words: TEST_WORDS });
    expect(findings.map((item) => item.code)).toEqual([CUE_WORD_TIMING_CODE]);
    expect(findings[0]?.message).toContain('segment');
  });

  it('keeps checking other cues after an invalid-span cue', () => {
    const findings = runCueQa([
      frameCue({ startFrame: -10, endFrame: 20 }),
      frameCue({ startFrame: 100, endFrame: 160 }),
      frameCue({ startFrame: 140, endFrame: 200 }),
    ]);
    expect(findings.map((item) => item.code)).toEqual([CUE_INVALID_FRAME_CODE, CUE_OVERLAP_CODE]);
  });
});

describe('runCueQa ordering (P5.03)', () => {
  it('groups findings by check in timing, overlap, safe-area order', () => {
    const findings = runCueQa(
      [
        wordCue(212),
        frameCue({ block: 'series/paper-sheet', layer: 'full', startFrame: 212, endFrame: 230 }),
        frameCue({
          block: 'series/paper-sheet',
          layer: 'full',
          startFrame: 220,
          endFrame: 250,
          crop: { x: 0, y: 0, width: 10, height: 10 },
        }),
      ],
      { words: TEST_WORDS, safeArea: REEL_SAFE_AREA },
    );
    expect(findings.map((item) => item.code)).toEqual([
      CUE_WORD_TIMING_CODE,
      CUE_OVERLAP_CODE,
      CUE_SAFE_AREA_CODE,
    ]);
  });

  it('returns no findings for an empty cue list', () => {
    expect(runCueQa([], { words: TEST_WORDS, safeArea: REEL_SAFE_AREA })).toEqual([]);
  });
});
