import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/app` package.
 */
describe('@cutroom/app', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/app');
  });
});
