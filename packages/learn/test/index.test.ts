import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/** Manifest fields of `packages/learn/package.json` asserted by tests. */
interface LearnManifest {
  dependencies?: Record<string, string>;
}

/**
 * Reads the `@cutwright/learn` package manifest.
 *
 * @returns The parsed manifest fields.
 */
function readLearnManifest(): LearnManifest {
  return JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as LearnManifest;
}

/**
 * Skeleton test for the `@cutwright/learn` package.
 */
describe('@cutwright/learn', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/learn');
  });

  it('declares @cutwright/core as a workspace dependency', () => {
    expect(readLearnManifest().dependencies?.['@cutwright/core']).toBe('workspace:*');
  });
});
