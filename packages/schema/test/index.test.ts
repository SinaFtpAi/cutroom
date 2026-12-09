import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/schema` package.
 */
describe('@cutroom/schema', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/schema');
  });
});
