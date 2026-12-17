import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/render` package.
 */
describe('@cutwright/render', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/render');
  });
});
