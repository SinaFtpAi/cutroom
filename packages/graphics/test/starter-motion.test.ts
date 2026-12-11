import { describe, expect, it } from 'vitest';

import type { LoadedBlock } from '../src/registry.js';
import {
  clipElementIdOf,
  compositionTextOf,
  discoverStarterBlocks,
  manifestDefaultVars,
  numberFromPersianText,
  starterBlockBySlug,
} from './starter-harness.js';
import { loadBlockTimeline, opacityOf, transformValueOf } from './starter-vm-harness.js';

/**
 * Pins starter-block seek motion (task P5.11 review findings 2 to 4):
 * every block animates on a seek-driven timeline and the distinctive
 * motion of the staggered, sparkline, and reveal blocks actually
 * moves at mid-seek (not only the shared card entrance).
 *
 * Numeric-label derivation and non-finite fallbacks live in
 * `starter-numeric.test.ts`, and the vm harness in
 * `starter-vm-harness.ts` (fix-round finding 5): this file exceeded
 * the roughly 300-line bar in `plan/quality.md`, so the numeric cases
 * split out by theme instead of threading shared case tables through
 * one oversize suite.
 *
 * The vm harness is strict: it only creates elements the real markup
 * carries, so a deleted row, column, or spark bar fails the count and
 * motion assertions below instead of animating a fabricated element.
 */

/**
 * Pins one staggered block's row/column motion at start, mid-seek, and
 * end. The blocks share the timing shape (rows start at `startSeconds`,
 * each next row `stepSeconds` later, each span 0.45s) but not the
 * selector or count, so this helper takes those as case data. Its size
 * is the price of one mid-seek ordering proof per staggered block
 * instead of three near-identical copies (finding 7).
 *
 * @param blocks - Discovered starter blocks.
 * @param slug - Block slug after `starter/`.
 * @param selector - Class selector the stagger animates.
 * @param expectedCount - Elements the markup carries for the selector.
 * @param startSeconds - Seek time at which the first element starts.
 * @param stepSeconds - Delay between successive elements.
 */
function expectStaggerMotion(
  blocks: readonly LoadedBlock[],
  slug: string,
  selector: string,
  expectedCount: number,
  startSeconds: number,
  stepSeconds: number,
): void {
  const block = starterBlockBySlug(blocks, slug);
  const harness = loadBlockTimeline(block, manifestDefaultVars(block));
  // The strict harness counts elements from the markup, so this length
  // fails when a row or column is deleted from the composition.
  const elements = harness.elementsBySelector.get(selector) ?? [];
  expect(elements, `${block.name} ${selector} count`).toHaveLength(expectedCount);
  harness.timeline.seek(0);
  for (const element of elements) {
    expect(opacityOf(element), `${block.name} ${selector} at 0s`).toBe(0);
  }
  harness.timeline.seek(startSeconds);
  for (const element of elements) {
    expect(opacityOf(element), `${block.name} ${selector} at start`).toBe(0);
  }
  // At the second element's start the first has moved and it has not.
  harness.timeline.seek(startSeconds + stepSeconds);
  expect(opacityOf(elements[0]), `${block.name} first at second start`).toBeGreaterThan(0);
  expect(opacityOf(elements[1]), `${block.name} second at its start`).toBe(0);
  // Mid-stagger the opacities strictly decrease in document order: a
  // block that regressed to animating every row together fails here.
  harness.timeline.seek(startSeconds + stepSeconds + 0.1);
  const midOpacities = elements.map((element) => opacityOf(element));
  for (let index = 1; index < midOpacities.length; index += 1) {
    expect(
      midOpacities[index - 1] ?? Number.NaN,
      `${block.name} mid-stagger order at ${String(index)}`,
    ).toBeGreaterThan(midOpacities[index] ?? Number.NaN);
  }
  harness.timeline.seek(harness.timeline.duration());
  for (const element of elements) {
    expect(element.style.opacity, `${block.name} ${selector} at end`).toBe('1');
    expect(element.style.transform, `${block.name} ${selector} settled`).toBe('translateY(0px)');
  }
}

describe('starter motion (P5.11)', () => {
  it('animates every starter block on a seek-driven timeline', () => {
    for (const block of discoverStarterBlocks()) {
      if (block.manifest === undefined) {
        throw new Error(`expected a manifest for ${block.name}`);
      }
      const compositionText = compositionTextOf(block);
      const { timeline, elementsById } = loadBlockTimeline(block, manifestDefaultVars(block));
      expect(typeof timeline.seek, block.name).toBe('function');
      expect(timeline.duration(), block.name).toBe(block.manifest.duration.default);
      const cardId = clipElementIdOf(compositionText);
      timeline.seek(0);
      expect(elementsById.get(cardId)?.style.opacity, `${block.name} at 0s`).toBe('0');
      timeline.seek(timeline.duration());
      expect(elementsById.get(cardId)?.style.opacity, `${block.name} at end`).toBe('1');
    }
    // The stat counter counts: its hero number and track move with seek.
    const statBlock = starterBlockBySlug(discoverStarterBlocks(), 'stat-counter');
    const statHarness = loadBlockTimeline(statBlock, manifestDefaultVars(statBlock));
    statHarness.timeline.seek(0);
    expect(statHarness.elementsById.get('stat-counter-fill')?.style.width).toBe('0%');
    statHarness.timeline.seek(1);
    const midCount = numberFromPersianText(
      statHarness.elementsById.get('stat-counter-value')?.textContent ?? '',
    );
    expect(midCount, 'stat-counter counts up at 1s').toBeGreaterThan(0);
    expect(midCount, 'stat-counter has not finished at 1s').toBeLessThan(1400);
    statHarness.timeline.seek(statHarness.timeline.duration());
    expect(statHarness.elementsById.get('stat-counter-value')?.textContent).toBe('۱۴۰۰');
    expect(statHarness.elementsById.get('stat-counter-fill')?.style.width).toBe('70%');
  });

  it('staggers checklist rows, steps rows, and compare columns on seek', () => {
    const blocks = discoverStarterBlocks();
    // Checklist and steps share the .row stagger (0.35s + 0.2s steps);
    // compare staggers its two .col columns from 0.4s. The counts come
    // from the markup through the strict harness, so a deleted row or
    // column fails the length assertion before any motion check.
    expectStaggerMotion(blocks, 'checklist-card', '.row', 3, 0.35, 0.2);
    expectStaggerMotion(blocks, 'steps-row', '.row', 3, 0.35, 0.2);
    expectStaggerMotion(blocks, 'compare-card', '.col', 2, 0.4, 0.2);
  });

  it('grows the trend sparkline bar by bar on seek', () => {
    const block = starterBlockBySlug(discoverStarterBlocks(), 'trend-card');
    const harness = loadBlockTimeline(block, manifestDefaultVars(block));
    const bars = harness.elementsBySelector.get('.spark-bar') ?? [];
    // Six authored bars with authored heights, in document order: the
    // old harness fabricated exactly three unnamed elements for any
    // selector, so this pin only holds with markup-derived elements.
    expect(bars, 'spark-bar count').toHaveLength(6);
    expect(
      bars.map((bar) => bar.style.height),
      'spark-bar authored heights',
    ).toEqual(['36px', '54px', '46px', '74px', '92px', '116px']);
    harness.timeline.seek(0.4);
    for (const bar of bars) {
      expect(transformValueOf(bar, 'scaleY'), 'spark bars at first start').toBe(0);
      expect(bar.style.transformOrigin, 'spark bars grow from the baseline').toBe('bottom');
    }
    // At 1s the first bar is nearly full and the last (start 1.0s) has
    // not begun: a static or all-at-once sparkline fails both.
    harness.timeline.seek(1);
    expect(transformValueOf(bars[0], 'scaleY'), 'first spark bar at 1s').toBeGreaterThan(0.9);
    expect(transformValueOf(bars.at(-1), 'scaleY'), 'last spark bar at 1s').toBe(0);
    harness.timeline.seek(harness.timeline.duration());
    for (const bar of bars) {
      expect(bar.style.transform, 'spark bar at end').toBe('scaleY(1)');
    }
  });

  it('reveals the logo brand, rule, and tagline in sequence on seek', () => {
    const block = starterBlockBySlug(discoverStarterBlocks(), 'logo-reveal');
    const harness = loadBlockTimeline(block, manifestDefaultVars(block));
    const brand = harness.elementsBySelector.get('.brand')?.[0];
    const rule = harness.elementsBySelector.get('.rule')?.[0];
    const tagline = harness.elementsBySelector.get('.tagline')?.[0];
    expect(brand, 'logo brand exists in markup').toBeDefined();
    expect(rule, 'logo rule exists in markup').toBeDefined();
    expect(tagline, 'logo tagline exists in markup').toBeDefined();
    harness.timeline.seek(0.2);
    expect(opacityOf(brand), 'brand at its start').toBe(0);
    expect(transformValueOf(brand, 'scale'), 'brand scale at its start').toBe(0.92);
    expect(transformValueOf(rule, 'scaleX'), 'rule before its start').toBe(0);
    expect(opacityOf(tagline), 'tagline before its start').toBe(0);
    // At 0.7s the brand is nearly settled, the rule is partway, and the
    // tagline (0.9s start) is still hidden: the reveal order is pinned.
    harness.timeline.seek(0.7);
    expect(opacityOf(brand), 'brand at 0.7s').toBeGreaterThan(0.9);
    expect(transformValueOf(brand, 'scale'), 'brand scale at 0.7s').toBeGreaterThan(0.99);
    expect(transformValueOf(rule, 'scaleX'), 'rule at 0.7s').toBeGreaterThan(0);
    expect(transformValueOf(rule, 'scaleX'), 'rule unfinished at 0.7s').toBeLessThan(1);
    expect(opacityOf(tagline), 'tagline at 0.7s').toBe(0);
    harness.timeline.seek(harness.timeline.duration());
    expect(brand?.style.transform, 'brand settled').toBe('scale(1)');
    expect(rule?.style.transform, 'rule settled').toBe('scaleX(1)');
    expect(opacityOf(tagline), 'tagline at end').toBe(1);
  });

  it('reveals the chapter kicker before the title on seek', () => {
    const block = starterBlockBySlug(discoverStarterBlocks(), 'chapter-title');
    const harness = loadBlockTimeline(block, manifestDefaultVars(block));
    const kicker = harness.elementsBySelector.get('.kicker')?.[0];
    const title = harness.elementsBySelector.get('.title')?.[0];
    expect(kicker, 'chapter kicker exists in markup').toBeDefined();
    expect(title, 'chapter title exists in markup').toBeDefined();
    harness.timeline.seek(0.35);
    expect(opacityOf(kicker), 'kicker at 0.35s').toBeGreaterThan(0);
    expect(opacityOf(title), 'title before its 0.45s start').toBe(0);
    expect(title?.style.transform, 'title offset before its start').toBe('translateY(20px)');
    harness.timeline.seek(harness.timeline.duration());
    expect(opacityOf(kicker), 'kicker at end').toBe(1);
    expect(opacityOf(title), 'title at end').toBe(1);
    expect(title?.style.transform, 'title settled').toBe('translateY(0px)');
  });
});
