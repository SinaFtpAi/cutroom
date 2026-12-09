import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/graphics` package.
 */
describe('@cutroom/graphics', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/graphics');
  });
});
