import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/agents` package.
 */
describe('@cutroom/agents', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/agents');
  });
});
