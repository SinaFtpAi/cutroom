import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/core` package.
 */
describe('@cutwright/core', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/core');
  });
});
