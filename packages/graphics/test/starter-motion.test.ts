import { describe, expect, it } from 'vitest';

import type { LoadedBlock } from '../src/registry.js';
import {
  compositionTextOf,
  clipElementIdOf,
  discoverStarterBlocks,
  loadBlockTimeline,
  manifestDefaultVars,
  numberFromPersianText,
  starterBlockBySlug,
} from './starter-harness.js';
import type { FakeElement } from './starter-harness.js';

/**
 * Pins starter-block seek behaviour (task P5.11 review findings 2 to 4):
 * every block animates on a seek-driven timeline, derived Persian
 * labels track their number variables, the distinctive motion of the
 * staggered, sparkline, and reveal blocks actually moves at mid-seek
 * (not only the shared card entrance), and non-finite cue numbers fall
 * back to the manifest defaults in every numeric block.
 *
 * The vm harness (`starter-harness.ts`) is strict: it only creates
 * elements the real markup carries, so a deleted row, column, or spark
 * bar fails the count and motion assertions below instead of animating
 * a fabricated element.
 */

/**
 * Reads one fake element's inline opacity as a number.
 *
 * @param element - Fake element the script wrote, when it exists.
 * @returns Its opacity, or NaN when nothing wrote one.
 */
function opacityOf(element: FakeElement | undefined): number {
  return Number(element?.style.opacity ?? 'NaN');
}

/**
 * Reads the single numeric argument of one element's inline transform.
 *
 * @param element - Fake element the script wrote, when it exists.
 * @param functionName - Transform function to read (scale, scaleX, ...).
 * @returns That argument, or NaN when the transform carries none.
 */
function transformValueOf(element: FakeElement | undefined, functionName: string): number {
  const match = new RegExp(`${functionName}\\(([-\\d.]+)`).exec(element?.style.transform ?? '');
  return match?.[1] === undefined ? Number.NaN : Number(match[1]);
}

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

/**
 * Reads one numeric manifest default for assertions.
 *
 * @param block - Starter block to read.
 * @param variableId - Number variable id to look up.
 * @returns Its manifest default as a number.
 */
function manifestNumberDefault(block: LoadedBlock, variableId: string): number {
  const variable = block.manifest?.variables.find((candidate) => candidate.id === variableId);
  if (variable === undefined) {
    throw new Error(`expected manifest variable ${variableId} in ${block.name}`);
  }
  return Number(variable.default);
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

  it('derives percent and value labels from their number variables', () => {
    const blocks = discoverStarterBlocks();
    // Paired text variables are gone: the number is the single source.
    const removedPairs: Readonly<Record<string, readonly string[]>> = {
      'bar-chart': ['valueText1', 'valueText2', 'valueText3'],
      'donut-chart': ['centerText'],
      'poll-card': ['percentText1', 'percentText2'],
      'progress-bar': ['percentText'],
    };
    for (const [slug, removedIds] of Object.entries(removedPairs)) {
      const block = starterBlockBySlug(blocks, slug);
      const variableIds = block.manifest?.variables.map((variable) => variable.id) ?? [];
      for (const removedId of removedIds) {
        expect(variableIds, `${block.name}:${removedId}`).not.toContain(removedId);
      }
    }

    const derivedCases: {
      slug: string;
      fillId: string;
      textId: string;
      percent: boolean;
    }[] = [
      {
        slug: 'bar-chart',
        fillId: 'bar-chart-fill-1',
        textId: 'bar-chart-value-1',
        percent: false,
      },
      {
        slug: 'bar-chart',
        fillId: 'bar-chart-fill-2',
        textId: 'bar-chart-value-2',
        percent: false,
      },
      {
        slug: 'bar-chart',
        fillId: 'bar-chart-fill-3',
        textId: 'bar-chart-value-3',
        percent: false,
      },
      {
        slug: 'donut-chart',
        fillId: 'donut-chart-ring',
        textId: 'donut-chart-center',
        percent: true,
      },
      {
        slug: 'poll-card',
        fillId: 'poll-card-fill-1',
        textId: 'poll-card-percent-1',
        percent: true,
      },
      {
        slug: 'poll-card',
        fillId: 'poll-card-fill-2',
        textId: 'poll-card-percent-2',
        percent: true,
      },
      {
        slug: 'progress-bar',
        fillId: 'progress-bar-fill',
        textId: 'progress-bar-percent-text',
        percent: true,
      },
    ];
    for (const derivedCase of derivedCases) {
      const block = starterBlockBySlug(blocks, derivedCase.slug);
      const { timeline, elementsById } = loadBlockTimeline(block, manifestDefaultVars(block));
      const duration = timeline.duration();
      // Mid-animation the label must describe the current fill, not a
      // separately set text (the desync this review finding names).
      timeline.seek(1);
      const midWidthText =
        derivedCase.slug === 'donut-chart'
          ? /([\d.]+)%/.exec(elementsById.get(derivedCase.fillId)?.style.background ?? '')?.[1]
          : /([\d.]+)%/.exec(elementsById.get(derivedCase.fillId)?.style.width ?? '')?.[1];
      const midShownValue = Number(midWidthText);
      const midTextValue = numberFromPersianText(
        elementsById.get(derivedCase.textId)?.textContent ?? '',
      );
      expect(Number.isFinite(midShownValue), `${block.name}:${derivedCase.fillId}`).toBe(true);
      expect(
        Math.abs(midShownValue - midTextValue),
        `${block.name}:${derivedCase.textId} at 1s`,
      ).toBeLessThanOrEqual(1);
      // At the end the label settles on the number variable's value.
      timeline.seek(duration);
      const endText = elementsById.get(derivedCase.textId)?.textContent ?? '';
      if (derivedCase.percent) {
        expect(endText.endsWith('٪'), `${block.name}:${derivedCase.textId}`).toBe(true);
      }
    }
    // End values are exact Persian renderings of the manifest defaults.
    const endExpectations: readonly (readonly [string, string, string])[] = [
      ['donut-chart', 'donut-chart-center', '۷۰٪'],
      ['poll-card', 'poll-card-percent-1', '۶۵٪'],
      ['poll-card', 'poll-card-percent-2', '۳۵٪'],
      ['progress-bar', 'progress-bar-percent-text', '۷۰٪'],
      ['bar-chart', 'bar-chart-value-1', '۴۰'],
      ['bar-chart', 'bar-chart-value-2', '۷۵'],
      ['bar-chart', 'bar-chart-value-3', '۱۰۰'],
    ];
    for (const [slug, textId, expectedText] of endExpectations) {
      const block = starterBlockBySlug(blocks, slug);
      const { timeline, elementsById } = loadBlockTimeline(block, manifestDefaultVars(block));
      timeline.seek(timeline.duration());
      expect(elementsById.get(textId)?.textContent, `${block.name}:${textId}`).toBe(expectedText);
    }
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

  it('falls back to manifest defaults for non-finite numbers in every numeric block', () => {
    const blocks = discoverStarterBlocks();
    const nan = Number.NaN;
    // Bar chart: every fill and label settles on its manifest default.
    const barBlock = starterBlockBySlug(blocks, 'bar-chart');
    const barCases: readonly (readonly [string, string])[] = [
      ['value1', 'bar-chart-fill-1'],
      ['value2', 'bar-chart-fill-2'],
      ['value3', 'bar-chart-fill-3'],
    ];
    const barHarness = loadBlockTimeline(barBlock, { value1: nan, value2: nan, value3: nan });
    barHarness.timeline.seek(barHarness.timeline.duration());
    for (const [variableId, fillId] of barCases) {
      const expected = manifestNumberDefault(barBlock, variableId);
      expect(barHarness.elementsById.get(fillId)?.style.width, `${barBlock.name}:${fillId}`).toBe(
        `${String(expected)}%`,
      );
    }
    // Donut: the ring percent and its derived center label.
    const donutBlock = starterBlockBySlug(blocks, 'donut-chart');
    const donutHarness = loadBlockTimeline(donutBlock, { percent: nan });
    donutHarness.timeline.seek(donutHarness.timeline.duration());
    const donutDefault = manifestNumberDefault(donutBlock, 'percent');
    expect(
      donutHarness.elementsById.get('donut-chart-ring')?.style.background,
      'donut ring fallback',
    ).toContain(`${String(donutDefault)}%`);
    expect(
      numberFromPersianText(donutHarness.elementsById.get('donut-chart-center')?.textContent ?? ''),
      'donut center fallback',
    ).toBe(donutDefault);
    // Poll: both option fills and labels.
    const pollBlock = starterBlockBySlug(blocks, 'poll-card');
    const pollHarness = loadBlockTimeline(pollBlock, { percent1: nan, percent2: nan });
    pollHarness.timeline.seek(pollHarness.timeline.duration());
    const pollCases: readonly (readonly [string, string, string])[] = [
      ['percent1', 'poll-card-fill-1', 'poll-card-percent-1'],
      ['percent2', 'poll-card-fill-2', 'poll-card-percent-2'],
    ];
    for (const [variableId, fillId, textId] of pollCases) {
      const expected = manifestNumberDefault(pollBlock, variableId);
      expect(pollHarness.elementsById.get(fillId)?.style.width, `${pollBlock.name}:${fillId}`).toBe(
        `${String(expected)}%`,
      );
      expect(
        numberFromPersianText(pollHarness.elementsById.get(textId)?.textContent ?? ''),
        `${pollBlock.name}:${textId}`,
      ).toBe(expected);
    }
    // Progress bar: fill and derived percentage label.
    const progressBlock = starterBlockBySlug(blocks, 'progress-bar');
    const progressHarness = loadBlockTimeline(progressBlock, { percent: nan });
    progressHarness.timeline.seek(progressHarness.timeline.duration());
    const progressDefault = manifestNumberDefault(progressBlock, 'percent');
    expect(
      progressHarness.elementsById.get('progress-bar-fill')?.style.width,
      'progress fill fallback',
    ).toBe(`${String(progressDefault)}%`);
    expect(
      numberFromPersianText(
        progressHarness.elementsById.get('progress-bar-percent-text')?.textContent ?? '',
      ),
      'progress label fallback',
    ).toBe(progressDefault);
    // Stat counter: the track percent falls back while the string value
    // still counts to its authored default.
    const statBlock = starterBlockBySlug(blocks, 'stat-counter');
    const statVars = { ...manifestDefaultVars(statBlock), percent: nan };
    const statHarness = loadBlockTimeline(statBlock, statVars);
    statHarness.timeline.seek(statHarness.timeline.duration());
    expect(
      statHarness.elementsById.get('stat-counter-fill')?.style.width,
      'stat fill fallback',
    ).toBe(`${String(manifestNumberDefault(statBlock, 'percent'))}%`);
    expect(statHarness.elementsById.get('stat-counter-value')?.textContent).toBe('۱۴۰۰');
  });

  it('guards non-finite numbers and missing elements on seek', () => {
    const blocks = discoverStarterBlocks();
    const barBlock = starterBlockBySlug(blocks, 'bar-chart');
    const harness = loadBlockTimeline(
      barBlock,
      { value1: Number.NaN, value2: 75, value3: 100 },
      new Set(['bar-chart-fill-2']),
    );
    expect(() => {
      harness.timeline.seek(harness.timeline.duration());
    }).not.toThrow();
    // NaN never reaches a style: the authored 40% fallback stands.
    expect(harness.elementsById.get('bar-chart-fill-1')?.style.width).toBe('40%');
    expect(harness.elementsById.get('bar-chart-value-1')?.textContent).toBe('۴۰');
    // The surviving fill still animates to its finite target.
    expect(harness.elementsById.get('bar-chart-fill-3')?.style.width).toBe('100%');
  });
});
