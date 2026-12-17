import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/takes` package.
 */
describe('@cutwright/takes', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/takes');
  });
});
