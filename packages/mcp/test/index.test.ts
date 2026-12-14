import { describe, expect, it } from 'vitest';

import { MCP_TOOLS, STATION_WRITABLE_FILES } from '../src/index.js';

/**
 * Smoke test for the `@cutroom/mcp` package surface: the package exposes
 * the tool table and the station file list every consumer reads.
 */
describe('@cutroom/mcp', () => {
  it('exports the tool table and the station files', () => {
    expect(MCP_TOOLS.map((tool) => tool.name)).toContain('plan');
    expect(STATION_WRITABLE_FILES).toContain('edit.yaml');
  });
});
