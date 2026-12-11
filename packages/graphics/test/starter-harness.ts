import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { expect } from 'vitest';

import { discoverBlocks } from '../src/registry.js';
import type { LoadedBlock } from '../src/registry.js';

/**
 * Shared harness for the starter-set suites (tasks P5.11 review findings
 * 3 and 7): discovery, composition reading, Persian-digit helpers, and
 * the strict vm fake-DOM that runs one block script per test. Split out
 * of `starter-blocks.test.ts` so the static pins (discovery, manifests,
 * goldens) and the seek-behaviour pins (motion, derived labels) share
 * one harness instead of duplicating the sandbox wiring, and so neither
 * test file carries the other suite's case tables.
 *
 * The fake DOM is strict (finding 3): elements exist only when the real
 * markup carries their id or class, seeded with the authored text and
 * inline width/height. A block whose spark bar, row, or column was
 * deleted from its markup therefore fails the motion tests instead of
 * animating a fabricated element.
 */

/** Repository root, three folders above `packages/graphics/test/`. */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The twenty starter blocks, in the sorted order discovery returns. */
export const EXPECTED_BLOCK_NAMES = [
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

/** Persian digits in order, for reading a derived label back to a number. */
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/**
 * Discovers the built-in blocks of this checkout.
 *
 * @returns The discovered starter blocks, sorted by name.
 */
export function discoverStarterBlocks(): LoadedBlock[] {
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
export function compositionTextOf(block: LoadedBlock): string {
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
export function declaredVariablesOf(compositionText: string) {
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
export function fallbackTextOf(compositionText: string, variableId: string): string | undefined {
  const pattern = new RegExp(`data-var-text="${variableId}"[^>]*>([^<]+)<`);
  return pattern.exec(compositionText)?.[1]?.trim();
}

/**
 * Converts Persian and Arabic-Indic digits in text back to a Latin number.
 *
 * @param text - Text that may carry Persian digits and a percent sign.
 * @returns The numeric value of its digits, or NaN when it has none.
 */
export function numberFromPersianText(text: string): number {
  let latinText = '';
  for (const character of text) {
    const persianIndex = PERSIAN_DIGITS.indexOf(character);
    latinText += persianIndex === -1 ? character : String(persianIndex);
  }
  const digits = /\d+/.exec(latinText)?.[0];
  return digits === undefined ? Number.NaN : Number(digits);
}

/** One element of the real markup the strict harness seeds from. */
interface MarkupElement {
  /** Element id, when the tag carries one. */
  id: string | undefined;
  /** Class tokens of the tag, in authored order. */
  classes: readonly string[];
  /** Text directly inside the tag, trimmed; empty for wrapper elements. */
  textContent: string;
  /** Authored inline `width` percent, when the style carries one. */
  width: string;
  /** Authored inline `height` in px, when the style carries one. */
  height: string;
}

/**
 * Inventories the elements of one composition's markup (everything
 * before its script), in document order. Script text is excluded so a
 * string in the script can never fabricate a markup element.
 *
 * @param compositionText - Composition source text.
 * @returns Markup elements with id, classes, text, and seeded sizes.
 */
function markupElementsOf(compositionText: string): MarkupElement[] {
  const markupText = compositionText.split('<script>')[0] ?? compositionText;
  const elements: MarkupElement[] = [];
  const tagPattern = /<[a-zA-Z][\w-]*([^>]*)>/g;
  for (const tagMatch of markupText.matchAll(tagPattern)) {
    const attributes = tagMatch[1] ?? '';
    const afterTag = markupText.slice(tagMatch.index + tagMatch[0].length);
    const textMatch = /^[^<]*/.exec(afterTag);
    const classAttribute = /class="([^"]+)"/.exec(attributes)?.[1] ?? '';
    const widthMatch = /style="[^"]*width:\s*([0-9.]+)%/.exec(attributes)?.[1];
    const heightMatch = /style="[^"]*height:\s*([0-9.]+)px/.exec(attributes)?.[1];
    elements.push({
      id: /id="([^"]+)"/.exec(attributes)?.[1],
      classes: classAttribute.split(/\s+/).filter((token) => token !== ''),
      textContent: (textMatch?.[0] ?? '').trim(),
      width: widthMatch === undefined ? '' : `${widthMatch}%`,
      height: heightMatch === undefined ? '' : `${heightMatch}px`,
    });
  }
  return elements;
}

/** One fake DOM element the vm harness lets a block script write to. */
export interface FakeElement {
  /** Inline style values the script assigns or the markup seeded. */
  style: {
    opacity: string;
    transform: string;
    transformOrigin: string;
    width: string;
    height: string;
    background: string;
  };
  /** Text content the script reads or assigns. */
  textContent: string;
}

/**
 * Creates one fake element seeded from a markup element.
 *
 * @param markupElement - Inventory entry the element is seeded from.
 * @returns The fake element.
 */
function makeFakeElement(markupElement: MarkupElement): FakeElement {
  return {
    style: {
      opacity: '',
      transform: '',
      transformOrigin: '',
      width: markupElement.width,
      height: markupElement.height,
      background: '',
    },
    textContent: markupElement.textContent,
  };
}

/** What {@link loadBlockTimeline} hands back for assertions. */
export interface LoadedTimeline {
  /** The registered timeline under the block's composition id. */
  timeline: { duration: () => number; seek: (timeSeconds: number) => void };
  /** Fake elements by id; only ids present in the markup appear. */
  elementsById: Map<string, FakeElement>;
  /** Fake elements by class selector, in markup (document) order. */
  elementsBySelector: Map<string, FakeElement[]>;
}

/**
 * Runs one composition's script in a vm sandbox with a strict fake DOM,
 * so a test can seek its timeline and watch styles and derived labels
 * move. Lookups follow real DOM semantics: an id or class absent from
 * the markup returns null / an empty list instead of a fabricated
 * element, and ids listed in `missingIds` simulate a missing element.
 * This stays one function because the inventory, caches, and sandbox
 * share closure state; splitting them would thread the same maps
 * through several signatures for one harness.
 *
 * @param block - Starter block whose script runs.
 * @param vars - Cue variables exposed as `window.__CUTROOM__.vars`.
 * @param missingIds - Ids whose lookup must return null.
 * @returns The registered timeline and the fake elements it wrote to.
 */
export function loadBlockTimeline(
  block: LoadedBlock,
  vars: Readonly<Record<string, unknown>>,
  missingIds: ReadonlySet<string> = new Set<string>(),
): LoadedTimeline {
  const compositionText = compositionTextOf(block);
  const scripts = [...compositionText.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (match) => match[1] ?? '',
  );
  expect(scripts.length, block.name).toBeGreaterThan(0);
  const markupElements = markupElementsOf(compositionText);
  const markupById = new Map<string, MarkupElement>();
  for (const element of markupElements) {
    if (element.id !== undefined && !markupById.has(element.id)) {
      markupById.set(element.id, element);
    }
  }

  const elementsById = new Map<string, FakeElement>();
  const elementsBySelector = new Map<string, FakeElement[]>();

  const documentStub = {
    getElementById: (id: string): FakeElement | null => {
      if (missingIds.has(id)) {
        return null;
      }
      const markupElement = markupById.get(id);
      if (markupElement === undefined) {
        return null;
      }
      const existing = elementsById.get(id);
      if (existing !== undefined) {
        return existing;
      }
      const element = makeFakeElement(markupElement);
      elementsById.set(id, element);
      return element;
    },
    querySelectorAll: (selector: string): FakeElement[] => {
      const existing = elementsBySelector.get(selector);
      if (existing !== undefined) {
        return existing;
      }
      // Only single-class selectors are used by the starter scripts;
      // anything else matches nothing, as an unsupported selector would
      // in a real page that never carries it.
      const className = selector.startsWith('.') ? selector.slice(1) : '';
      const created =
        className === ''
          ? []
          : markupElements
              .filter((element) => element.classes.includes(className))
              .map((element) => makeFakeElement(element));
      elementsBySelector.set(selector, created);
      return created;
    },
    querySelector: (selector: string): FakeElement | null => {
      const matches = documentStub.querySelectorAll(selector);
      return matches[0] ?? null;
    },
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
export function manifestDefaultVars(block: LoadedBlock): Record<string, unknown> {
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
export function starterBlockBySlug(blocks: readonly LoadedBlock[], slug: string): LoadedBlock {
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
export function clipElementIdOf(compositionText: string): string {
  const match = /id="([^"]+)"[^>]*class="clip/.exec(compositionText);
  if (match?.[1] === undefined) {
    throw new Error('expected a clip element with an id');
  }
  return match[1];
}
