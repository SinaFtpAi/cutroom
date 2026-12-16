import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/** Manifest fields of `packages/learn/package.json` asserted by tests. */
interface LearnManifest {
  dependencies?: Record<string, string>;
}

/**
 * Reads the `@cutroom/learn` package manifest.
 *
 * @returns The parsed manifest fields.
 */
function readLearnManifest(): LearnManifest {
  return JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as LearnManifest;
}

/**
 * Skeleton test for the `@cutroom/learn` package.
 */
describe('@cutroom/learn', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/learn');
  });

  it('declares @cutroom/core as a workspace dependency', () => {
    expect(readLearnManifest().dependencies?.['@cutroom/core']).toBe('workspace:*');
  });
});
