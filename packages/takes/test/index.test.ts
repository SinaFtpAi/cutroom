import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/takes` package.
 */
describe('@cutroom/takes', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/takes');
  });
});
