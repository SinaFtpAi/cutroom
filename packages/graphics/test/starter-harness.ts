import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect } from 'vitest';

import { discoverBlocks } from '../src/registry.js';
import type { LoadedBlock } from '../src/registry.js';

/**
 * Shared harness for the starter-set suites (tasks P5.11 review findings
 * 3 and 7): discovery, composition reading, and Persian-digit helpers.
 * Split out of the static suite so the static pins (discovery,
 * manifests, goldens) and the seek-behaviour pins (motion, derived
 * labels) share one harness instead of duplicating the wiring, and so
 * neither test file carries the other suite's case tables. The vm
 * fake-DOM loader lives in `starter-vm-harness.ts` (fix-round finding
 * 5): keeping discovery and sandbox together pushed both files past
 * the roughly 300-line bar in `plan/quality.md`, so the loader moved
 * out and this file keeps only the static helpers both suites read.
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

/** Arabic-Indic digits (U+0660 to U+0669) in order; block scripts accept both scripts. */
const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/**
 * Discovers the twenty P5.11 talking-head starter blocks of this
 * checkout. The P5.15 `starter/map-route` block shares the `starter/`
 * group but has its own motion, safe-zone and golden suite
 * (`map-route.test.ts`), so these generic card contracts keep naming
 * only the twenty P5.11 blocks.
 *
 * @returns The discovered P5.11 starter blocks, sorted by name.
 */
export function discoverStarterBlocks(): LoadedBlock[] {
  const discovered = discoverBlocks({ builtinBlocksDir: join(REPO_ROOT, 'blocks') }, {});
  expect(discovered.findings).toEqual([]);
  const expectedNames = new Set(EXPECTED_BLOCK_NAMES);
  const starterBlocks = discovered.blocks.filter((block) => expectedNames.has(block.name));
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
 * Mirrors the block scripts' own digit handling, which accepts both
 * digit scripts, so a label rendered in either script reads back.
 *
 * @param text - Text that may carry Persian or Arabic-Indic digits and a percent sign.
 * @returns The numeric value of its digits, or NaN when it has none.
 */
export function numberFromPersianText(text: string): number {
  let latinText = '';
  for (const character of text) {
    const persianIndex = PERSIAN_DIGITS.indexOf(character);
    const arabicIndicIndex = ARABIC_INDIC_DIGITS.indexOf(character);
    if (persianIndex !== -1) {
      latinText += String(persianIndex);
    } else if (arabicIndicIndex !== -1) {
      latinText += String(arabicIndicIndex);
    } else {
      latinText += character;
    }
  }
  const digits = /\d+/.exec(latinText)?.[0];
  return digits === undefined ? Number.NaN : Number(digits);
}

/**
 * Reads one numeric manifest default for assertions.
 *
 * @param block - Starter block to read.
 * @param variableId - Number variable id to look up.
 * @returns Its manifest default as a number.
 */
export function manifestNumberDefault(block: LoadedBlock, variableId: string): number {
  const variable = block.manifest?.variables.find((candidate) => candidate.id === variableId);
  if (variable === undefined) {
    throw new Error(`expected manifest variable ${variableId} in ${block.name}`);
  }
  return Number(variable.default);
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
