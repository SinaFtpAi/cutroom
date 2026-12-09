import { describe, expect, it } from 'vitest';

import { packageName } from '../src/index.js';

/**
 * Skeleton test for the `@cutroom/mcp` package.
 */
describe('@cutroom/mcp', () => {
  it('exports its package name', () => {
    expect(packageName).toBe('@cutroom/mcp');
  });
});
