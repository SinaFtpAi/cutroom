import { describe, expect, it } from 'vitest';

import {
  discoverStarterBlocks,
  manifestDefaultVars,
  manifestNumberDefault,
  numberFromPersianText,
  starterBlockBySlug,
} from './starter-harness.js';
import { loadBlockTimeline } from './starter-vm-harness.js';

/**
 * Pins starter-block numeric behaviour (task P5.11 review findings 2
 * to 4, split out by fix-round finding 5): derived Persian labels
 * track their number variables, and non-finite cue numbers fall back
 * to the manifest defaults in every numeric block. Seek motion of
 * the staggered, sparkline, and reveal blocks lives in
 * `starter-motion.test.ts`; splitting by theme keeps both suites
 * under the roughly 300-line bar in `plan/quality.md`.
 */

describe('starter numeric labels and fallbacks (P5.11)', () => {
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

  it('reads numeric targets from scoped HyperFrames variables, not cue vars', () => {
    // Regression (finding 3): the five numeric starters read their
    // targets from window.__CUTROOM__.vars at load, so per-mount
    // HyperFrames overrides (getVariables()) were silently ignored.
    // Two mounts with different scoped values must settle on their
    // own scoped numbers even when the cue vars disagree, in every
    // numeric block.
    const blocks = discoverStarterBlocks();
    const mounts: {
      slug: string;
      scoped: Readonly<Record<string, unknown>>;
      fillId: string;
      expected: string;
      donut?: boolean;
    }[] = [
      {
        slug: 'progress-bar',
        scoped: { percent: 20 },
        fillId: 'progress-bar-fill',
        expected: '20%',
      },
      {
        slug: 'progress-bar',
        scoped: { percent: 80 },
        fillId: 'progress-bar-fill',
        expected: '80%',
      },
      {
        slug: 'donut-chart',
        scoped: { percent: 25 },
        fillId: 'donut-chart-ring',
        expected: '25%',
        donut: true,
      },
      {
        slug: 'poll-card',
        scoped: { percent1: 10, percent2: 90 },
        fillId: 'poll-card-fill-1',
        expected: '10%',
      },
      {
        slug: 'poll-card',
        scoped: { percent1: 10, percent2: 90 },
        fillId: 'poll-card-fill-2',
        expected: '90%',
      },
      {
        slug: 'bar-chart',
        scoped: { value1: 15, value2: 25, value3: 35 },
        fillId: 'bar-chart-fill-1',
        expected: '15%',
      },
      {
        slug: 'bar-chart',
        scoped: { value1: 15, value2: 25, value3: 35 },
        fillId: 'bar-chart-fill-3',
        expected: '35%',
      },
      {
        slug: 'stat-counter',
        scoped: { percent: 30 },
        fillId: 'stat-counter-fill',
        expected: '30%',
      },
    ];
    for (const mount of mounts) {
      const block = starterBlockBySlug(blocks, mount.slug);
      // Cue vars deliberately disagree with every scoped value.
      const cueVars: Record<string, unknown> = {};
      for (const key of Object.keys(mount.scoped)) {
        cueVars[key] = 99;
      }
      const harness = loadBlockTimeline(block, cueVars, new Set<string>(), mount.scoped);
      harness.timeline.seek(harness.timeline.duration());
      const shown = mount.donut
        ? harness.elementsById.get(mount.fillId)?.style.background
        : harness.elementsById.get(mount.fillId)?.style.width;
      expect(shown, `${block.name}:${mount.fillId}`).toContain(mount.expected);
    }
    // With no scoped override the cue vars still apply (the fallback
    // chain), so hosts that only set __CUTROOM__.vars keep working.
    const progressBlock = starterBlockBySlug(blocks, 'progress-bar');
    const fallbackHarness = loadBlockTimeline(progressBlock, { percent: 55 });
    fallbackHarness.timeline.seek(fallbackHarness.timeline.duration());
    expect(fallbackHarness.elementsById.get('progress-bar-fill')?.style.width).toBe('55%');
  });

  it('lets explicit cue numbers override HyperFrames declared defaults', () => {
    // Regression (Codex R2 finding 2): HyperFrames 0.10.27 returns
    // the declared defaults from getVariables() even with no mount
    // override, so preferring every scoped value silently replaced
    // a Cutroom cue value (55) with the HyperFrames default (70).
    // A scoped value equal to the declared default must defer to an
    // explicit cue value, in every numeric block; the scoped test
    // above pins that a non-default scoped override still wins.
    const blocks = discoverStarterBlocks();
    const cueOnlyCases: {
      slug: string;
      cue: Readonly<Record<string, unknown>>;
      fillId: string;
      expected: string;
      donut?: boolean;
    }[] = [
      { slug: 'progress-bar', cue: { percent: 55 }, fillId: 'progress-bar-fill', expected: '55%' },
      {
        slug: 'donut-chart',
        cue: { percent: 33 },
        fillId: 'donut-chart-ring',
        expected: '33%',
        donut: true,
      },
      {
        slug: 'poll-card',
        cue: { percent1: 11, percent2: 22 },
        fillId: 'poll-card-fill-1',
        expected: '11%',
      },
      {
        slug: 'poll-card',
        cue: { percent1: 11, percent2: 22 },
        fillId: 'poll-card-fill-2',
        expected: '22%',
      },
      {
        slug: 'bar-chart',
        cue: { value1: 12, value2: 34, value3: 56 },
        fillId: 'bar-chart-fill-1',
        expected: '12%',
      },
      {
        slug: 'bar-chart',
        cue: { value1: 12, value2: 34, value3: 56 },
        fillId: 'bar-chart-fill-3',
        expected: '56%',
      },
      { slug: 'stat-counter', cue: {}, fillId: 'stat-counter-fill', expected: '44%' },
    ];
    for (const cueCase of cueOnlyCases) {
      const block = starterBlockBySlug(blocks, cueCase.slug);
      // getVariables() returns the declared defaults, exactly as
      // HyperFrames 0.10.27 does with no per-mount override.
      const scopedDefaults: Record<string, unknown> = {};
      for (const variable of block.manifest?.variables ?? []) {
        if (variable.type === 'number') {
          scopedDefaults[variable.id] = manifestNumberDefault(block, variable.id);
        }
      }
      const cueVars: Record<string, unknown> =
        cueCase.slug === 'stat-counter'
          ? { ...manifestDefaultVars(block), percent: 44 }
          : { ...cueCase.cue };
      const harness = loadBlockTimeline(block, cueVars, new Set<string>(), scopedDefaults);
      harness.timeline.seek(harness.timeline.duration());
      const shown = cueCase.donut
        ? harness.elementsById.get(cueCase.fillId)?.style.background
        : harness.elementsById.get(cueCase.fillId)?.style.width;
      expect(shown, `${block.name}:${cueCase.fillId}`).toContain(cueCase.expected);
    }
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
