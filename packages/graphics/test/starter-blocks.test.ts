import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { discoverBlocks, lintBlock } from '../src/registry.js';
import type { LoadedBlock } from '../src/registry.js';

/**
 * Pins the starter set (task P5.11, as corrected by the P5.11 review):
 * twenty Cutroom-authored talking-head blocks under `blocks/starter/`
 * that discover and lint clean, carry Persian-safe text variables, move
 * on seek-driven timelines, and ship a golden still each.
 *
 * These blocks are authored starters, not HyperFrames registry installs;
 * real registry items still arrive through `blocks add` into
 * `blocks/registry/<name>/`. A proposed ruling recording that
 * redefinition lives in the P5.11 fix-round report, because workers may
 * not edit `plan/decisions.md`.
 */

/** Repository root, three folders above `packages/graphics/test/`. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The twenty starter blocks, in the sorted order discovery returns. */
const EXPECTED_BLOCK_NAMES = [
  'starter/bar-chart',
  'starter/callout-card',
  'starter/chapter-title',
  'starter/checklist-card',
  'starter/comment-bubble',
  'starter/compare-card',
  'starter/donut-chart',
  'starter/logo-reveal',
  'starter/lt-accent-rule',
  'starter/lt-clean-bar',
  'starter/lt-dark-card',
  'starter/lt-kicker-name',
  'starter/poll-card',
  'starter/progress-bar',
  'starter/question-card',
  'starter/quote-card',
  'starter/stat-counter',
  'starter/steps-row',
  'starter/subscribe-cta',
  'starter/trend-card',
];

/**
 * Interim golden pin (P5.11 review finding 3): SHA-256 of each
 * `golden.png`, recorded because the frame comparator required by
 * `plan/testing.md` section 3 (PSNR >= 45 dB for browser paths) does not
 * exist in this repo yet. Replacing this pin with comparator checks is a
 * lead-owned follow-up shared with later golden suites (P5.05, P5.07).
 * Updating a hash needs a fresh snapshot at the block's midpoint plus a
 * commit that says why the still changed.
 */
const GOLDEN_SHA256_BY_BLOCK = new Map<string, string>([
  ['starter/bar-chart', '29541268d0eb02ca0ef48a4c9b1e9ead3e64edf2f216cd010c9ad87f94b0f09b'],
  ['starter/callout-card', '1a370dafb47bcdf0108955a5428a5cf7b00dca4363f732316b2bbcbd34ccb046'],
  ['starter/chapter-title', 'caec0d1199ca90ff0d3bae7dcd5e4e39ccc58e56488e4fc392f5c717d4a4833d'],
  ['starter/checklist-card', 'c20fb31fe6d50753a03abf8c9dd93bee7f3a73e0d3aeaa26d7ed602d0c20caea'],
  ['starter/comment-bubble', '606000d2b0e89662f24da469b583e051beca67a739417465afeb3fb11f4c7639'],
  ['starter/compare-card', 'ef387df8d2be801846a72f4b1374aee8d6d3e0f59ba39e739871e9de92eb4120'],
  ['starter/donut-chart', 'a4fa516f0b9104bfa881a7281373f1ee0bbdf22498c2ec7dedc956dd2d72d166'],
  ['starter/logo-reveal', 'a1b732251fbcaaf0e391af96a30763678db873659b7c158e90aaaf1a1cfac778'],
  ['starter/lt-accent-rule', '8fe41abf5289f24e5fde64b72b798e937bff3ec6705d45c69b7fe6ce0449dc68'],
  ['starter/lt-clean-bar', '9aa0124e835f4becdbfd122c3a699e033e7f9f1cefbc2ace3a60900f611344f7'],
  ['starter/lt-dark-card', '019d14fa76ca3f5dd76e5bfc8cb480eab8bc9cc3a475244ee1374203ad8323c4'],
  ['starter/lt-kicker-name', '9666ad07a644f659aa4c4cbc1b1d8ed130d69f5dc8b0dda9a6154800779f7163'],
  ['starter/poll-card', 'f992341029aa842900df1a416da1ca5dcf5150a0c4f45e90b9d910d2b13fce6e'],
  ['starter/progress-bar', '4909a771a27fc510082bef1d22a726d625ef37be5dde87d6bad73cf8a592991e'],
  ['starter/question-card', 'efc7646217608e2d0a9fc4c05cdb54c4b787abc01d3c18f5a7db84662c4c76e8'],
  ['starter/quote-card', '6cdca9a2bad2e9970992aeb5dde65bfa105a7f6a02674c39f65c7c57e7700528'],
  ['starter/stat-counter', 'ccd250d58450a178476f10351424895c7e35f96d9d408312fa7153cf7fc21e1b'],
  ['starter/steps-row', '944256c4c85470899760ba3c705e22761497731ef21ef65400c723f01a472301'],
  ['starter/subscribe-cta', 'db51b18ea7d02c820a87ed8cc1c57ef84d2333cca88fbfbdcea15f34b363c265'],
  ['starter/trend-card', '6fdeb1eebbeb87241fdb670765601627d894a3ee92bdcb1a6e5c30a913f97196'],
]);

/** Arabic-script letters, so a default is Persian text and not Latin placeholder copy. */
const ARABIC_SCRIPT_PATTERN = /[\u0600-\u06FF]/;

/** Em dash and en dash, banned from user-visible text (constitution C8). */
const BANNED_DASH_PATTERN = /[\u2013\u2014]/;

/** PNG file signature bytes every golden still must start with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Persian digits in order, for reading a derived label back to a number. */
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/**
 * Discovers the built-in blocks of this checkout.
 *
 * @returns The discovered starter blocks, sorted by name.
 */
function discoverStarterBlocks() {
  const discovered = discoverBlocks({ builtinBlocksDir: join(REPO_ROOT, 'blocks') }, {});
  expect(discovered.findings).toEqual([]);
  const starterBlocks = discovered.blocks.filter((block) => block.name.startsWith('starter/'));
  // Guarding on the count keeps every caller test from passing vacuously
  // on an empty starter set.
  expect(starterBlocks).toHaveLength(EXPECTED_BLOCK_NAMES.length);
  return starterBlocks;
}

/**
 * Reads one discovered block's composition text.
 *
 * @param block - Starter block to read.
 * @returns Its `index.html` text.
 */
function compositionTextOf(block: LoadedBlock): string {
  if (block.manifest === undefined) {
    throw new Error(`expected a manifest for ${block.name}`);
  }
  return readFileSync(join(block.directory, block.manifest.composition), 'utf8');
}

/**
 * Parses the `data-composition-variables` declarations of one composition.
 *
 * @param compositionText - Composition source text.
 * @returns Declared variables with their declared defaults.
 */
function declaredVariablesOf(compositionText: string) {
  const match = /data-composition-variables='([^']*)'/.exec(compositionText);
  expect(match, 'composition declares its variables').not.toBeNull();
  const parsed = JSON.parse(match?.[1] ?? '[]') as {
    id: string;
    type: string;
    default?: unknown;
  }[];
  return parsed;
}

/**
 * Finds the authored fallback text bound to one variable.
 *
 * @param compositionText - Composition source text.
 * @param variableId - `data-var-text` id to look up.
 * @returns The fallback text, or undefined when nothing binds the id.
 */
function fallbackTextOf(compositionText: string, variableId: string): string | undefined {
  const pattern = new RegExp(`data-var-text="${variableId}"[^>]*>([^<]+)<`);
  return pattern.exec(compositionText)?.[1]?.trim();
}

/**
 * Converts Persian and Arabic-Indic digits in text back to a Latin number.
 *
 * @param text - Text that may carry Persian digits and a percent sign.
 * @returns The numeric value of its digits, or NaN when it has none.
 */
function numberFromPersianText(text: string): number {
  let latinText = '';
  for (const character of text) {
    const persianIndex = PERSIAN_DIGITS.indexOf(character);
    latinText += persianIndex === -1 ? character : String(persianIndex);
  }
  const digits = /\d+/.exec(latinText)?.[0];
  return digits === undefined ? Number.NaN : Number(digits);
}

/** One fake DOM element the vm harness lets a block script write to. */
interface FakeElement {
  /** Inline style values the script assigns. */
  style: { opacity: string; transform: string; width: string; background: string };
  /** Text content the script reads or assigns. */
  textContent: string;
}

/**
 * Creates one fake element seeded with authored text and inline width.
 *
 * @param textContent - Authored fallback text.
 * @param width - Authored inline `width` percent, when the markup carries one.
 * @returns The fake element.
 */
function makeFakeElement(textContent: string, width: string): FakeElement {
  return {
    style: { opacity: '', transform: '', width, background: '' },
    textContent,
  };
}

/** What {@link loadBlockTimeline} hands back for assertions. */
interface LoadedTimeline {
  /** The registered timeline under the block's composition id. */
  timeline: { duration: () => number; seek: (timeSeconds: number) => void };
  /** Fake elements by id, created on first lookup. */
  elementsById: Map<string, FakeElement>;
  /** Fake elements by selector, three per selector on first lookup. */
  elementsBySelector: Map<string, FakeElement[]>;
}

/**
 * Runs one composition's script in a vm sandbox with a fake DOM, so a
 * test can seek its timeline and watch styles and derived labels move
 * (P5.11 review findings 2, 5 and 7). Element lookups come from the real
 * markup: ids, fallback text, and inline widths are seeded from the HTML.
 *
 * @param block - Starter block whose script runs.
 * @param vars - Cue variables exposed as `window.__CUTROOM__.vars`.
 * @param missingIds - Ids whose lookup must return null.
 * @returns The registered timeline and the fake elements it wrote to.
 */
function loadBlockTimeline(
  block: LoadedBlock,
  vars: Readonly<Record<string, unknown>>,
  missingIds: ReadonlySet<string> = new Set<string>(),
): LoadedTimeline {
  const compositionText = compositionTextOf(block);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/g;
  const scripts = [...compositionText.matchAll(scriptMatch)].map((match) => match[1] ?? '');
  expect(scripts.length, block.name).toBeGreaterThan(0);

  const elementsById = new Map<string, FakeElement>();
  /**
   * Returns the fake element for one id, seeded from the markup.
   *
   * @param id - Element id the script looked up.
   * @returns The seeded fake element.
   */
  const elementForId = (id: string): FakeElement => {
    const existing = elementsById.get(id);
    if (existing !== undefined) {
      return existing;
    }
    const textPattern = new RegExp(`id="${id}"[^>]*>([^<]*)<`);
    const textContent = textPattern.exec(compositionText)?.[1]?.trim() ?? '';
    const widthPattern = new RegExp(`id="${id}"[^>]*style="width:\\s*([0-9.]+)%"`);
    const width = widthPattern.exec(compositionText)?.[1];
    const element = makeFakeElement(textContent, width === undefined ? '' : `${width}%`);
    elementsById.set(id, element);
    return element;
  };

  const elementsBySelector = new Map<string, FakeElement[]>();
  /**
   * Returns fake elements for one selector (rows, bars, columns).
   *
   * @param selector - Selector the script queried.
   * @returns Three fake elements for that selector.
   */
  const elementsForSelector = (selector: string): FakeElement[] => {
    const existing = elementsBySelector.get(selector);
    if (existing !== undefined) {
      return existing;
    }
    const created = [makeFakeElement('', ''), makeFakeElement('', ''), makeFakeElement('', '')];
    elementsBySelector.set(selector, created);
    return created;
  };

  const documentStub = {
    getElementById: (id: string) => (missingIds.has(id) ? null : elementForId(id)),
    querySelector: (selector: string) => elementsForSelector(selector)[0],
    querySelectorAll: (selector: string) => elementsForSelector(selector),
  };
  const sandbox: Record<string, unknown> = { document: documentStub };
  sandbox.window = sandbox;
  sandbox.__CUTROOM__ = { vars };
  for (const script of scripts) {
    runInNewContext(script, sandbox, { filename: `${block.name}/index.html` });
  }
  const timelines = sandbox.__timelines as Record<string, LoadedTimeline['timeline']> | undefined;
  const compositionId = /data-composition-id="([^"]+)"/.exec(compositionText)?.[1] ?? '';
  const timeline = timelines?.[compositionId];
  if (timeline === undefined) {
    throw new Error(`expected a timeline registered as ${compositionId} for ${block.name}`);
  }
  return { timeline, elementsById, elementsBySelector };
}

/**
 * Builds the cue-variable values (manifest defaults) for one block.
 *
 * @param block - Starter block to read defaults from.
 * @returns Variable id to manifest default.
 */
function manifestDefaultVars(block: LoadedBlock): Record<string, unknown> {
  if (block.manifest === undefined) {
    throw new Error(`expected a manifest for ${block.name}`);
  }
  const vars: Record<string, unknown> = {};
  for (const variable of block.manifest.variables) {
    if (Object.hasOwn(variable, 'default')) {
      vars[variable.id] = variable.default;
    }
  }
  return vars;
}

/**
 * Finds a starter block by slug, failing the test when it is absent.
 *
 * @param blocks - Discovered starter blocks.
 * @param slug - Block slug after `starter/`.
 * @returns The matching block.
 */
function starterBlockBySlug(blocks: readonly LoadedBlock[], slug: string): LoadedBlock {
  const block = blocks.find((candidate) => candidate.name === `starter/${slug}`);
  if (block === undefined) {
    throw new Error(`expected starter block ${slug} to be discovered`);
  }
  return block;
}

/**
 * The clip element id of one composition (the card or wrap that enters).
 *
 * @param compositionText - Composition source text.
 * @returns The id of the element carrying `class="clip ..."` first.
 */
function clipElementIdOf(compositionText: string): string {
  const match = /id="([^"]+)"[^>]*class="clip/.exec(compositionText);
  if (match?.[1] === undefined) {
    throw new Error('expected a clip element with an id');
  }
  return match[1];
}

describe('starter set (P5.11)', () => {
  it('discovers exactly the twenty starter blocks', () => {
    const blocks = discoverStarterBlocks();
    expect(blocks.map((block) => block.name)).toEqual(EXPECTED_BLOCK_NAMES);
  });

  // This test pins Cutroom manifest lint only. HyperFrames lint itself is
  // pinned exactly by the CLI `blocks lint` test in
  // `packages/cli/test/blocks.test.ts`, which runs the real runner over
  // the scaffold plus these twenty blocks (P5.11 review finding 8).
  it('lints every starter block clean at the Cutroom manifest level', async () => {
    for (const block of discoverStarterBlocks()) {
      const findings = await lintBlock(block);
      expect(findings, block.name).toEqual([]);
    }
  });

  it('gives every text variable a Persian default bound right-to-left', () => {
    for (const block of discoverStarterBlocks()) {
      expect(block.manifest, block.name).toBeDefined();
      const manifest = block.manifest;
      if (manifest === undefined) {
        throw new Error(`expected a manifest for ${block.name}`);
      }
      const compositionText = compositionTextOf(block);
      const manifestText = readFileSync(join(block.directory, 'block.yaml'), 'utf8');
      expect(compositionText, block.name).toContain('data-composition-variables');
      expect(compositionText, block.name).toContain('dir="rtl"');
      expect(compositionText, block.name).not.toMatch(BANNED_DASH_PATTERN);
      expect(manifestText, block.name).not.toMatch(BANNED_DASH_PATTERN);
      // The per-block font copies carry an owner-and-trigger TODO (finding 6).
      expect(compositionText, block.name).toContain('TODO(owner): dedupe per-block Vazirmatn');
      const stringVariables = manifest.variables.filter((variable) => variable.type === 'string');
      expect(stringVariables.length, block.name).toBeGreaterThan(0);
      for (const variable of stringVariables) {
        expect(typeof variable.default, `${block.name}:${variable.id}`).toBe('string');
        const defaultText = String(variable.default);
        expect(ARABIC_SCRIPT_PATTERN.test(defaultText), `${block.name}:${variable.id}`).toBe(true);
        expect(compositionText, `${block.name}:${variable.id}`).toContain(
          `data-var-text="${variable.id}"`,
        );
      }
    }
  });

  it('keeps declaration, manifest and fallback defaults in agreement', () => {
    for (const block of discoverStarterBlocks()) {
      if (block.manifest === undefined) {
        throw new Error(`expected a manifest for ${block.name}`);
      }
      const compositionText = compositionTextOf(block);
      const manifestById = new Map(
        block.manifest.variables.map((variable) => [variable.id, variable]),
      );
      const declared = declaredVariablesOf(compositionText);
      expect(declared.map((variable) => variable.id).sort(), block.name).toEqual(
        [...manifestById.keys()].sort(),
      );
      for (const declaration of declared) {
        const manifestVariable = manifestById.get(declaration.id);
        expect(manifestVariable, `${block.name}:${declaration.id}`).toBeDefined();
        // Declaration default == manifest (block.yaml) default, always.
        expect(declaration.default, `${block.name}:${declaration.id}`).toEqual(
          manifestVariable?.default,
        );
        if (declaration.type === 'string') {
          // Fallback text == default for every bound string variable.
          expect(
            fallbackTextOf(compositionText, declaration.id),
            `${block.name}:${declaration.id}`,
          ).toBe(String(declaration.default));
        } else if (declaration.type === 'number') {
          // Number default == inline style value (width or conic ring).
          const defaultText = String(declaration.default);
          const inlinePattern = new RegExp(
            `(?:width:\\s*${defaultText}%|conic-gradient\\([^)]*?${defaultText}%)`,
          );
          expect(inlinePattern.test(compositionText), `${block.name}:${declaration.id}`).toBe(true);
        } else if (declaration.type === 'color') {
          // Color default == the CSS fallback hex.
          expect(
            compositionText.includes(String(declaration.default)),
            `${block.name}:${declaration.id}`,
          ).toBe(true);
        }
      }
    }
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

  it('hash-pins a 1080x1920 golden still for every starter block (interim comparator pin)', () => {
    for (const block of discoverStarterBlocks()) {
      const goldenFile = join(block.directory, 'golden.png');
      const goldenBytes = readFileSync(goldenFile);
      expect(goldenBytes.subarray(0, PNG_SIGNATURE.length), block.name).toEqual(PNG_SIGNATURE);
      // PNG IHDR carries width and height as big-endian 32-bit integers.
      expect(goldenBytes.readUInt32BE(16), `${block.name} width`).toBe(1080);
      expect(goldenBytes.readUInt32BE(20), `${block.name} height`).toBe(1920);
      const goldenSize = statSync(goldenFile).size;
      expect(goldenSize, block.name).toBeGreaterThan(1024);
      // Golden stills stay small (plan/testing.md section 3: under 200 KB).
      expect(goldenSize, block.name).toBeLessThan(200 * 1024);
      const digest = createHash('sha256').update(goldenBytes).digest('hex');
      expect(digest, block.name).toBe(GOLDEN_SHA256_BY_BLOCK.get(block.name));
    }
  });

  it('records the starter set and its font in NOTICE', () => {
    const noticeText = readFileSync(join(REPO_ROOT, 'NOTICE'), 'utf8');
    expect(noticeText).toContain('Starter blocks');
    expect(noticeText).toContain('authored starter set');
    expect(noticeText).toContain('not HyperFrames registry installs');
    expect(noticeText).toContain('Vazirmatn');
    expect(noticeText).toContain('TODO(owner): dedupe per-block Vazirmatn');
  });

  it('keeps vendored font licences free of trailing whitespace', () => {
    for (const block of discoverStarterBlocks()) {
      const licenceText = readFileSync(join(block.directory, 'assets/fonts/OFL.txt'), 'utf8');
      for (const line of licenceText.split('\n')) {
        expect(/[ \t]$/.test(line), `${block.name} OFL line`).toBe(false);
      }
    }
  });
});
