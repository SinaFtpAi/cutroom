import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/text` package.
 */
describe('@cutwright/text', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/text');
  });
});
