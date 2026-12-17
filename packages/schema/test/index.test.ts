import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/schema` package.
 */
describe('@cutwright/schema', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/schema');
  });
});
