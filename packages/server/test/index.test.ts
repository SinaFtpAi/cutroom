import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/server` package.
 */
describe('@cutwright/server', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/server');
  });
});
