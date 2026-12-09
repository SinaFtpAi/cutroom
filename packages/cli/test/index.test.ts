import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/cli` package.
 */
describe('@cutroom/cli', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/cli');
  });
});
