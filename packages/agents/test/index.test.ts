import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutwright/agents` package.
 */
describe('@cutwright/agents', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutwright/agents');
  });
});
