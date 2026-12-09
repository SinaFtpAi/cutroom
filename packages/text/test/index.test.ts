import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/text` package.
 */
describe('@cutroom/text', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/text');
  });
});
