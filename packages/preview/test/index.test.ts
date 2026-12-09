import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/preview` package.
 */
describe('@cutroom/preview', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/preview');
  });
});
