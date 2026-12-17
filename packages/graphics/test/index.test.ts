import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/graphics` package.
 */
describe('@cutwright/graphics', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/graphics');
  });
});
