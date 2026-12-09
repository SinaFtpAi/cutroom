import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/nodes` package.
 */
describe('@cutroom/nodes', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/nodes');
  });
});
