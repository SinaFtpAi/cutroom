import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { discoverBlocks, lintBlock } from '../src/registry.js';

/**
 * Pins the registry starter set (task P5.11): twenty talking-head blocks
 * under `blocks/registry/` that discover and lint clean, carry
 * Persian-safe text variables, and ship a golden still each.
 */

/** Repository root, three folders above `packages/graphics/test/`. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The twenty starter blocks, in the sorted order discovery returns. */
const EXPECTED_BLOCK_NAMES = [
  'registry/bar-chart',
  'registry/callout-card',
  'registry/chapter-title',
  'registry/checklist-card',
  'registry/comment-bubble',
  'registry/compare-card',
  'registry/donut-chart',
  'registry/logo-reveal',
  'registry/lt-accent-rule',
  'registry/lt-clean-bar',
  'registry/lt-dark-card',
  'registry/lt-kicker-name',
  'registry/poll-card',
  'registry/progress-bar',
  'registry/question-card',
  'registry/quote-card',
  'registry/stat-counter',
  'registry/steps-row',
  'registry/subscribe-cta',
  'registry/trend-card',
];

/** Arabic-script letters, so a default is Persian text and not Latin placeholder copy. */
const ARABIC_SCRIPT_PATTERN = /[\u0600-\u06FF]/;

/** Em dash and en dash, banned from user-visible text (constitution C8). */
const BANNED_DASH_PATTERN = /[\u2013\u2014]/;

/** PNG file signature bytes every golden still must start with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Discovers the built-in blocks of this checkout.
 *
 * @returns The discovered registry starter blocks, sorted by name.
 */
function discoverStarterBlocks() {
  const discovered = discoverBlocks(
    { builtinBlocksDir: join(REPO_ROOT, 'blocks') },
    {},
  );
  expect(discovered.findings).toEqual([]);
  const starterBlocks = discovered.blocks.filter((block) => block.name.startsWith('registry/'));
  // Guarding on the count keeps every caller test from passing vacuously
  // on an empty starter set.
  expect(starterBlocks).toHaveLength(EXPECTED_BLOCK_NAMES.length);
  return starterBlocks;
}

describe('registry starter set (P5.11)', () => {
  it('discovers exactly the twenty starter blocks', () => {
    const blocks = discoverStarterBlocks();
    expect(blocks.map((block) => block.name)).toEqual(EXPECTED_BLOCK_NAMES);
  });

  it('lints every starter block clean', async () => {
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
      const compositionText = readFileSync(join(block.directory, manifest.composition), 'utf8');
      const manifestText = readFileSync(join(block.directory, 'block.yaml'), 'utf8');
      expect(compositionText, block.name).toContain('data-composition-variables');
      expect(compositionText, block.name).toContain('dir="rtl"');
      expect(compositionText, block.name).not.toMatch(BANNED_DASH_PATTERN);
      expect(manifestText, block.name).not.toMatch(BANNED_DASH_PATTERN);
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

  it('ships a small PNG golden still for every starter block', () => {
    for (const block of discoverStarterBlocks()) {
      const goldenFile = join(block.directory, 'golden.png');
      const goldenBytes = readFileSync(goldenFile);
      expect(goldenBytes.subarray(0, PNG_SIGNATURE.length), block.name).toEqual(PNG_SIGNATURE);
      const goldenSize = statSync(goldenFile).size;
      expect(goldenSize, block.name).toBeGreaterThan(1024);
      // Golden stills stay small (plan/testing.md section 3: under 200 KB).
      expect(goldenSize, block.name).toBeLessThan(200 * 1024);
    }
  });

  it('records the starter set and its font in NOTICE', () => {
    const noticeText = readFileSync(join(REPO_ROOT, 'NOTICE'), 'utf8');
    expect(noticeText).toContain('Registry starter blocks');
    expect(noticeText).toContain('Vazirmatn');
  });
});
