import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/server` package.
 */
describe('@cutroom/server', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/server');
  });
});
