import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/cli` package.
 */
describe('@cutwright/cli', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/cli');
  });
});
