import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { CutwrightError, FINDINGS } from '../../core/src/index.js';
import { discoverBlocks, lintBlock } from '../../graphics/src/registry.js';
import { loadTimelineFromCompositionText } from '../../graphics/test/starter-vm-harness.js';
import { transitionStateAt as packageTransitionStateAt } from '../src/index.js';
import {
  MAX_FLASH_PER_SECOND,
  MIN_TRANSITION_FRAMES,
  TRANSITION_KINDS,
  buildXfadeFilter,
  isTransitionKind,
  lintTransitionFlashes,
  transitionProgressAtFrame,
  transitionStateAt,
  transitionStateAtFrame,
  transitionWindowFrames,
} from '../src/transitions/index.js';
import type { TransitionDirection, TransitionFrameState } from '../src/transitions/index.js';

/**
 * Transitions (task P5.10, feature F-48): cut, fade, slide, wipe,
 * zoom and blur on segment joins, plus HyperFrames shader
 * transitions as blocks. These tests pin the pure timeline math
 * (progress, per-kind frame state, ffmpeg `xfade` mapping), the
 * flash lint (`CR-W6201`: at least 4 frames, at most 3 per second),
 * and the seven `blocks/transitions/` blocks: discovery and lint,
 * a hash-pinned golden still at each midpoint, and seek behaviour
 * at the midpoint through the strict vm harness.
 */

/** Repository root, three folders above `packages/render/test/`. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The seven transition blocks, in the sorted order discovery returns. */
const EXPECTED_TRANSITION_BLOCKS = [
  'transitions/blur',
  'transitions/cut',
  'transitions/fade',
  'transitions/shader-wipe',
  'transitions/slide',
  'transitions/wipe',
  'transitions/zoom',
];

/**
 * Interim golden pins: SHA-256 of each block's committed
 * `golden.png`, the midpoint still rendered with the pinned
 * HyperFrames. Recorded because the frame comparator of
 * `plan/testing.md` section 3 does not exist in this repo yet, the
 * same stand-in the starter set uses (task P5.11).
 *
 * TODO(#P5.05/P5.07|lead): replace the SHA-256 golden pins with frame
 * comparator checks; fix when the `plan/testing.md` section 3 comparator
 * (PSNR >= 45 dB) lands in this repo, shared with the P5.05/P5.07 suites.
 */
const GOLDEN_SHA256_BY_BLOCK = new Map<string, string>([
  ['transitions/blur', '9622558bb166022ac2ee43a9078fd3ec81051cd2bb742c5d3b543cff563ff27f'],
  ['transitions/cut', 'def5cfc0a5f3a0290cb476b12387dd68a09eb13dd0ce03b300795b2381374977'],
  ['transitions/fade', 'f92be8972cd78c3df12ff51076e8007811537ce803875faebdc8e49204fd6a38'],
  ['transitions/shader-wipe', '106d18e6e865178b57a8eddd0241a7728f485f64c124c1bccccbdae98975b5b8'],
  ['transitions/slide', '341f70d7b82acb8cdf9aa16583e0f87a2d774a4e3d9f1a684d317d631607502c'],
  ['transitions/wipe', 'b675c4c8437504b8083a02828c43b347b58c989f1fb312d45dc65382433c4a01'],
  ['transitions/zoom', '58e0a724b7b5e0aa21565108087fba0e0d169973ea3dd06e9ea488a459750ebf'],
]);

/** PNG file signature bytes every golden still must start with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 30 fps timeline rate used across these cases. */
const RATE_30 = { num: 30, den: 1 };

/**
 * Reads the single numeric argument of one transform function from a
 * fake element's inline transform.
 *
 * @param transform - Inline transform text the block script wrote.
 * @param functionName - Transform function to read, such as `scale`.
 * @returns The first numeric argument, or NaN when absent.
 */
function transformArgument(transform: string, functionName: string): number {
  const match = new RegExp(`${functionName}\\(([-\\d.]+)`).exec(transform);
  return match?.[1] === undefined ? Number.NaN : Number(match[1]);
}

/**
 * Reads one extra inline style property (clip-path or filter) that
 * the strict fake DOM does not type.
 *
 * @param style - Fake element style bag.
 * @param property - Style property name to read.
 * @returns The written value, or empty when never written.
 */
function extraStyleValue(style: Record<string, unknown>, property: 'clipPath' | 'filter'): string {
  const value = style[property];
  return typeof value === 'string' ? value : '';
}

/**
 * Reads the incoming panel clip insets of one frame state in CSS
 * `inset(top right bottom left)` order, so a wipe test can pin the
 * exact revealed edge for its direction.
 *
 * @param state - Frame state to read.
 * @returns The four clip insets, in CSS order.
 */
function incomingClipInsets(state: TransitionFrameState): [number, number, number, number] {
  return [
    state.incomingClipTopPercent,
    state.incomingClipRightPercent,
    state.incomingClipBottomPercent,
    state.incomingClipLeftPercent,
  ];
}

/**
 * Discovers the transition blocks of this checkout.
 *
 * @returns The seven transition blocks, sorted by name.
 */
function discoverTransitionBlocks() {
  const discovered = discoverBlocks({ builtinBlocksDir: join(REPO_ROOT, 'blocks') }, {});
  expect(discovered.findings).toEqual([]);
  const transitionBlocks = discovered.blocks.filter((block) =>
    block.name.startsWith('transitions/'),
  );
  expect(transitionBlocks.map((block) => block.name)).toEqual(EXPECTED_TRANSITION_BLOCKS);
  return transitionBlocks;
}

/**
 * Loads one transition block composition into the vm harness.
 *
 * @param slug - Block slug after `transitions/`.
 * @returns The loaded timeline and its fake elements.
 */
function loadTransitionTimeline(slug: string) {
  const block = discoverTransitionBlocks().find(
    (candidate) => candidate.name === `transitions/${slug}`,
  );
  if (block?.manifest === undefined) {
    throw new Error(`expected transition block ${slug} to be discovered`);
  }
  const compositionText = readFileSync(join(block.directory, block.manifest.composition), 'utf8');
  return loadTimelineFromCompositionText(compositionText, block.name, {});
}

describe('transition catalog and frame state', () => {
  it('names the six timeline kinds and recognises them', () => {
    expect(TRANSITION_KINDS).toEqual(['cut', 'fade', 'slide', 'wipe', 'zoom', 'blur']);
    expect(isTransitionKind('fade')).toBe(true);
    expect(isTransitionKind('flash')).toBe(false);
    expect(packageTransitionStateAt).toBe(transitionStateAt);
  });

  it('crossfades outgoing and incoming opacities for fade', () => {
    expect(transitionStateAt('fade', 0)).toMatchObject({
      progress: 0,
      outgoingOpacity: 1,
      incomingOpacity: 0,
    });
    expect(transitionStateAt('fade', 0.5)).toMatchObject({
      outgoingOpacity: 0.5,
      incomingOpacity: 0.5,
    });
    expect(transitionStateAt('fade', 1)).toMatchObject({
      outgoingOpacity: 0,
      incomingOpacity: 1,
    });
  });

  it('slides panels along the travel direction', () => {
    const leftAtMid = transitionStateAt('slide', 0.5, 'left');
    expect(leftAtMid.incomingTranslateXPercent).toBe(50);
    expect(leftAtMid.outgoingTranslateXPercent).toBe(-50);
    const rightAtMid = transitionStateAt('slide', 0.5, 'right');
    expect(rightAtMid.incomingTranslateXPercent).toBe(-50);
    const upAtMid = transitionStateAt('slide', 0.5, 'up');
    expect(upAtMid.incomingTranslateYPercent).toBe(50);
    expect(upAtMid.outgoingTranslateYPercent).toBe(-50);
  });

  it('reveals the incoming panel from the edge opposite the wipe travel direction', () => {
    // Direction names the travel of the reveal edge, as in ffmpeg
    // `wipeleft` (incoming appears at the right edge and the edge
    // travels left). At progress 0.25 the hidden 75 percent sits on
    // the side opposite the entry edge, in CSS inset order.
    const quarterInsets: [TransitionDirection, [number, number, number, number]][] = [
      ['left', [0, 0, 0, 75]],
      ['right', [0, 75, 0, 0]],
      ['up', [75, 0, 0, 0]],
      ['down', [0, 0, 75, 0]],
    ];
    for (const [direction, insets] of quarterInsets) {
      const atQuarter = transitionStateAt('wipe', 0.25, direction);
      expect(atQuarter.incomingClipFraction, direction).toBe(0.25);
      expect(incomingClipInsets(atQuarter), direction).toEqual(insets);
    }
    // The default direction is `left`: the right edge reveals first.
    expect(incomingClipInsets(transitionStateAt('wipe', 0.5))).toEqual([0, 0, 0, 50]);
    expect(incomingClipInsets(transitionStateAt('wipe', 0))).toEqual([0, 0, 0, 100]);
    expect(incomingClipInsets(transitionStateAt('wipe', 1))).toEqual([0, 0, 0, 0]);
    expect(transitionStateAt('wipe', 0.5).incomingClipFraction).toBe(0.5);
    expect(transitionStateAt('wipe', 1).incomingClipFraction).toBe(1);
    // Non-wipe kinds clip nothing.
    expect(incomingClipInsets(transitionStateAt('fade', 0.5))).toEqual([0, 0, 0, 0]);
  });

  it('zooms the incoming panel in while the outgoing panel grows', () => {
    const atMid = transitionStateAt('zoom', 0.5);
    expect(atMid.incomingScale).toBeLessThan(1);
    expect(atMid.outgoingScale).toBeGreaterThan(1);
    expect(transitionStateAt('zoom', 0).incomingScale).toBeLessThan(0.9);
    expect(transitionStateAt('zoom', 1).incomingScale).toBe(1);
    expect(transitionStateAt('zoom', 1).outgoingScale).toBeGreaterThan(1);
  });

  it('blurs both panels toward the midpoint and sharpens them at the ends', () => {
    const atMid = transitionStateAt('blur', 0.5);
    expect(atMid.outgoingBlurPx).toBeGreaterThan(0);
    expect(atMid.incomingBlurPx).toBe(atMid.outgoingBlurPx);
    expect(transitionStateAt('blur', 0).outgoingBlurPx).toBe(0);
    expect(transitionStateAt('blur', 0).incomingBlurPx).toBeGreaterThan(0);
    expect(transitionStateAt('blur', 1).incomingBlurPx).toBe(0);
    // Both panels crossfade through the blur peak: half visible each
    // at the midpoint, never one panel hiding the other.
    expect(transitionStateAt('blur', 0)).toMatchObject({
      outgoingOpacity: 1,
      incomingOpacity: 0,
    });
    expect(atMid).toMatchObject({ outgoingOpacity: 0.5, incomingOpacity: 0.5 });
    expect(transitionStateAt('blur', 1)).toMatchObject({
      outgoingOpacity: 0,
      incomingOpacity: 1,
    });
  });

  it('clamps progress and rejects non-finite progress', () => {
    expect(transitionStateAt('fade', -1).progress).toBe(0);
    expect(transitionStateAt('fade', 2).progress).toBe(1);
    expect(() => transitionStateAt('fade', Number.NaN)).toThrow(CutwrightError);
  });
});

describe('transition windows on segment joins', () => {
  it('straddles the join symmetrically for timed transitions', () => {
    expect(transitionWindowFrames({ kind: 'fade', joinFrame: 100, durationFrames: 20 })).toEqual({
      startFrame: 90,
      endFrame: 110,
    });
    expect(
      transitionProgressAtFrame({ kind: 'fade', joinFrame: 100, durationFrames: 20 }, 90),
    ).toBe(0);
    expect(
      transitionProgressAtFrame({ kind: 'fade', joinFrame: 100, durationFrames: 20 }, 100),
    ).toBe(0.5);
    expect(
      transitionProgressAtFrame({ kind: 'fade', joinFrame: 100, durationFrames: 20 }, 110),
    ).toBe(1);
  });

  it('makes a cut instant at the join frame', () => {
    expect(transitionWindowFrames({ kind: 'cut', joinFrame: 42, durationFrames: 0 })).toEqual({
      startFrame: 42,
      endFrame: 42,
    });
    const before = transitionStateAtFrame({ kind: 'cut', joinFrame: 42, durationFrames: 0 }, 41);
    expect(before).toMatchObject({ outgoingOpacity: 1, incomingOpacity: 0 });
    const at = transitionStateAtFrame({ kind: 'cut', joinFrame: 42, durationFrames: 0 }, 42);
    expect(at).toMatchObject({ outgoingOpacity: 0, incomingOpacity: 1 });
  });

  it('rejects zero-duration timed transitions and invalid frames with CR-E6204', () => {
    const cases: (() => unknown)[] = [
      () => transitionWindowFrames({ kind: 'fade', joinFrame: 10, durationFrames: 0 }),
      () => transitionWindowFrames({ kind: 'fade', joinFrame: -1, durationFrames: 10 }),
      () => transitionWindowFrames({ kind: 'fade', joinFrame: 10.5, durationFrames: 10 }),
      () => transitionWindowFrames({ kind: 'cut', joinFrame: 10, durationFrames: 5 }),
      () => transitionProgressAtFrame({ kind: 'fade', joinFrame: 10, durationFrames: 10 }, -1),
    ];
    for (const runCase of cases) {
      try {
        runCase();
        expect.unreachable('invalid transition input must throw');
      } catch (error) {
        expect(error).toBeInstanceOf(CutwrightError);
        expect((error as CutwrightError).finding.code).toBe('CR-E6204');
      }
    }
  });
});

describe('ffmpeg xfade mapping', () => {
  it('builds fade, slide, wipe and zoom filters at the join offset', () => {
    expect(buildXfadeFilter({ kind: 'fade', joinFrame: 90, durationFrames: 30 }, RATE_30)).toBe(
      'xfade=transition=fade:duration=1:offset=2.5',
    );
    expect(
      buildXfadeFilter(
        { kind: 'slide', joinFrame: 90, durationFrames: 30, direction: 'left' },
        RATE_30,
      ),
    ).toBe('xfade=transition=slideleft:duration=1:offset=2.5');
    expect(
      buildXfadeFilter(
        { kind: 'wipe', joinFrame: 90, durationFrames: 30, direction: 'up' },
        RATE_30,
      ),
    ).toBe('xfade=transition=wipeup:duration=1:offset=2.5');
    // Every wipe direction maps to its same-named xfade transition,
    // with no direction defaulting or renaming along the way.
    for (const direction of ['left', 'right', 'up', 'down'] as const) {
      expect(
        buildXfadeFilter({ kind: 'wipe', joinFrame: 90, durationFrames: 30, direction }, RATE_30),
        direction,
      ).toBe(`xfade=transition=wipe${direction}:duration=1:offset=2.5`);
    }
    expect(buildXfadeFilter({ kind: 'wipe', joinFrame: 90, durationFrames: 30 }, RATE_30)).toBe(
      'xfade=transition=wipeleft:duration=1:offset=2.5',
    );
    expect(buildXfadeFilter({ kind: 'zoom', joinFrame: 90, durationFrames: 30 }, RATE_30)).toBe(
      'xfade=transition=zoomin:duration=1:offset=2.5',
    );
  });

  it('returns no filter for a hard cut and refuses blur in xfade', () => {
    expect(buildXfadeFilter({ kind: 'cut', joinFrame: 90, durationFrames: 0 }, RATE_30)).toBeNull();
    expect(() =>
      buildXfadeFilter({ kind: 'blur', joinFrame: 90, durationFrames: 30 }, RATE_30),
    ).toThrow(CutwrightError);
  });

  it('rejects an invalid rate', () => {
    expect(() =>
      buildXfadeFilter({ kind: 'fade', joinFrame: 90, durationFrames: 30 }, { num: 0, den: 1 }),
    ).toThrow(CutwrightError);
  });
});

describe('flash lint CR-W6201', () => {
  it('registers the warning code', () => {
    expect(FINDINGS['CR-W6201']?.severity).toBe('warning');
  });

  it('passes transitions at least 4 frames long and at most 3 per second', () => {
    expect(MIN_TRANSITION_FRAMES).toBe(4);
    expect(MAX_FLASH_PER_SECOND).toBe(3);
    expect(
      lintTransitionFlashes(
        [
          { kind: 'fade', startFrame: 0, durationFrames: 15 },
          { kind: 'wipe', startFrame: 10, durationFrames: 15 },
          { kind: 'zoom', startFrame: 20, durationFrames: 15 },
          { kind: 'fade', startFrame: 90, durationFrames: 15 },
        ],
        RATE_30,
      ),
    ).toEqual([]);
  });

  it('warns on a timed transition shorter than 4 frames, cuts exempt', () => {
    const findings = lintTransitionFlashes(
      [
        { kind: 'fade', startFrame: 30, durationFrames: 3 },
        { kind: 'cut', startFrame: 60, durationFrames: 0 },
      ],
      RATE_30,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: 'CR-W6201',
      severity: 'warning',
      location: { frame: 30 },
    });
  });

  it('warns when more than 3 transitions fall in one rolling second', () => {
    const findings = lintTransitionFlashes(
      [
        { kind: 'fade', startFrame: 0, durationFrames: 15 },
        { kind: 'wipe', startFrame: 10, durationFrames: 15 },
        { kind: 'zoom', startFrame: 20, durationFrames: 15 },
        { kind: 'blur', startFrame: 25, durationFrames: 15 },
      ],
      RATE_30,
    );
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0]).toMatchObject({
      code: 'CR-W6201',
      location: { frame: 0 },
      data: { count: 4 },
    });
  });

  it('rejects malformed lint input with CR-E6204', () => {
    expect(() =>
      lintTransitionFlashes([{ kind: 'fade', startFrame: -1, durationFrames: 10 }], RATE_30),
    ).toThrow(CutwrightError);
    expect(() =>
      lintTransitionFlashes([{ kind: 'fade', startFrame: 0, durationFrames: 2.5 }], RATE_30),
    ).toThrow(CutwrightError);
    expect(() => lintTransitionFlashes([], { num: 30, den: 0 })).toThrow(CutwrightError);
  });
});

describe('transition blocks', () => {
  it('discovers and lints all seven blocks clean', async () => {
    for (const block of discoverTransitionBlocks()) {
      expect(await lintBlock(block), block.name).toEqual([]);
    }
  });

  it('pins a 1080x1920 golden still at each transition midpoint', () => {
    const digests = new Set<string>();
    for (const block of discoverTransitionBlocks()) {
      const goldenFile = join(block.directory, 'golden.png');
      const goldenBytes = readFileSync(goldenFile);
      expect(goldenBytes.subarray(0, PNG_SIGNATURE.length), block.name).toEqual(PNG_SIGNATURE);
      expect(goldenBytes.readUInt32BE(16), `${block.name} width`).toBe(1080);
      expect(goldenBytes.readUInt32BE(20), `${block.name} height`).toBe(1920);
      const goldenSize = statSync(goldenFile).size;
      expect(goldenSize, block.name).toBeGreaterThan(1024);
      expect(goldenSize, block.name).toBeLessThan(200 * 1024);
      const digest = createHash('sha256').update(goldenBytes).digest('hex');
      digests.add(digest);
      expect(digest, block.name).toBe(GOLDEN_SHA256_BY_BLOCK.get(block.name));
    }
    // Distinct midpoints: no two kinds may share a still.
    expect(digests.size).toBe(EXPECTED_TRANSITION_BLOCKS.length);
  });

  it('animates fade panels through half opacity at the midpoint', () => {
    const harness = loadTransitionTimeline('fade');
    const outgoing = harness.elementsById.get('outgoing-panel');
    const incoming = harness.elementsById.get('incoming-panel');
    harness.timeline.seek(0);
    expect(Number(outgoing?.style.opacity)).toBe(1);
    expect(Number(incoming?.style.opacity)).toBe(0);
    harness.timeline.seek(0.5);
    expect(Number(outgoing?.style.opacity)).toBeCloseTo(0.5);
    expect(Number(incoming?.style.opacity)).toBeCloseTo(0.5);
    harness.timeline.seek(1);
    expect(Number(incoming?.style.opacity)).toBe(1);
  });

  it('slides the incoming panel halfway in at the midpoint', () => {
    const harness = loadTransitionTimeline('slide');
    const incoming = harness.elementsById.get('incoming-panel');
    harness.timeline.seek(0);
    expect(transformArgument(incoming?.style.transform ?? '', 'translateX')).toBe(100);
    harness.timeline.seek(0.5);
    expect(transformArgument(incoming?.style.transform ?? '', 'translateX')).toBeCloseTo(50);
    harness.timeline.seek(1);
    expect(transformArgument(incoming?.style.transform ?? '', 'translateX')).toBe(0);
  });

  it('wipes from the right edge moving left, the default direction', () => {
    const harness = loadTransitionTimeline('wipe');
    const incoming = harness.elementsById.get('incoming-panel');
    const style = (incoming?.style ?? {}) as unknown as Record<string, unknown>;
    // Exact clip strings: the left inset hides the not-yet-revealed
    // part, so the incoming panel grows in from the right edge.
    harness.timeline.seek(0);
    expect(extraStyleValue(style, 'clipPath')).toBe('inset(0 0 0 100%)');
    harness.timeline.seek(0.25);
    expect(extraStyleValue(style, 'clipPath')).toBe('inset(0 0 0 75%)');
    harness.timeline.seek(0.5);
    expect(extraStyleValue(style, 'clipPath')).toBe('inset(0 0 0 50%)');
    harness.timeline.seek(1);
    expect(extraStyleValue(style, 'clipPath')).toBe('inset(0 0 0 0%)');
  });

  it('zooms past unit scale on the outgoing panel at the midpoint', () => {
    const harness = loadTransitionTimeline('zoom');
    const outgoing = harness.elementsById.get('outgoing-panel');
    const incoming = harness.elementsById.get('incoming-panel');
    harness.timeline.seek(0.5);
    expect(transformArgument(outgoing?.style.transform ?? '', 'scale')).toBeGreaterThan(1);
    expect(transformArgument(incoming?.style.transform ?? '', 'scale')).toBeLessThan(1);
  });

  it('blurs both panels at the midpoint, each at half opacity there', () => {
    const harness = loadTransitionTimeline('blur');
    const outgoing = harness.elementsById.get('outgoing-panel');
    const incoming = harness.elementsById.get('incoming-panel');
    const styleOf = (element: typeof outgoing): Record<string, unknown> => element?.style ?? {};
    // Opacity crossfades with the blur, so neither panel hides the
    // other at the midpoint (the top panel is the incoming one).
    harness.timeline.seek(0);
    expect(Number(outgoing?.style.opacity)).toBe(1);
    expect(Number(incoming?.style.opacity)).toBe(0);
    expect(extraStyleValue(styleOf(outgoing), 'filter')).toBe('blur(0px)');
    expect(extraStyleValue(styleOf(incoming), 'filter')).toBe('blur(12px)');
    harness.timeline.seek(0.5);
    expect(Number(outgoing?.style.opacity)).toBeCloseTo(0.5);
    expect(Number(incoming?.style.opacity)).toBeCloseTo(0.5);
    expect(extraStyleValue(styleOf(outgoing), 'filter')).toBe('blur(6px)');
    expect(extraStyleValue(styleOf(incoming), 'filter')).toBe('blur(6px)');
    harness.timeline.seek(1);
    expect(Number(outgoing?.style.opacity)).toBe(0);
    expect(Number(incoming?.style.opacity)).toBe(1);
    expect(extraStyleValue(styleOf(outgoing), 'filter')).toBe('blur(12px)');
    expect(extraStyleValue(styleOf(incoming), 'filter')).toBe('blur(0px)');
  });

  it('cuts instantly at the midpoint frame', () => {
    const harness = loadTransitionTimeline('cut');
    const outgoing = harness.elementsById.get('outgoing-panel');
    const incoming = harness.elementsById.get('incoming-panel');
    harness.timeline.seek(0.49);
    expect(Number(outgoing?.style.opacity)).toBe(1);
    expect(Number(incoming?.style.opacity)).toBe(0);
    harness.timeline.seek(0.5);
    expect(Number(outgoing?.style.opacity)).toBe(0);
    expect(Number(incoming?.style.opacity)).toBe(1);
  });

  it('falls back to a panel crossfade when WebGL is unavailable (shader block)', () => {
    const harness = loadTransitionTimeline('shader-wipe');
    expect(harness.elementsById.has('shader-canvas')).toBe(true);
    const outgoing = harness.elementsById.get('outgoing-panel');
    const incoming = harness.elementsById.get('incoming-panel');
    harness.timeline.seek(1);
    expect(Number(incoming?.style.opacity)).toBe(1);
    harness.timeline.seek(0.5);
    expect(Number(outgoing?.style.opacity)).toBeCloseTo(0.5);
    expect(Number(incoming?.style.opacity)).toBeCloseTo(0.5);
  });
});
