import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/bridge` package.
 */
describe('@cutwright/bridge', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/bridge');
  });
});
