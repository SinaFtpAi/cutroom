import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/qa` package.
 */
describe('@cutwright/qa', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/qa');
  });
});
