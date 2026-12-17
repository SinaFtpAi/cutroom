import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/app` package.
 */
describe('@cutwright/app', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/app');
  });
});
