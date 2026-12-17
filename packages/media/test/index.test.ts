import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/media` package.
 */
describe('@cutwright/media', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/media');
  });
});
