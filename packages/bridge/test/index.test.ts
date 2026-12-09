import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/bridge` package.
 */
describe('@cutroom/bridge', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/bridge');
  });
});
