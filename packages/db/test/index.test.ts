import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/db` package.
 */
describe('@cutroom/db', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/db');
  });
});
