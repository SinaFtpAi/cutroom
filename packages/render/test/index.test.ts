import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/render` package.
 */
describe('@cutroom/render', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/render');
  });
});
