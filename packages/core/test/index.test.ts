import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/core` package.
 */
describe('@cutroom/core', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/core');
  });
});
