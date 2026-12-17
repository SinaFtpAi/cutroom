import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/db` package.
 */
describe('@cutwright/db', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/db');
  });
});
