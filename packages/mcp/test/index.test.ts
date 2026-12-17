import { describe, expect, it } from 'vitest';

import { MCP_TOOLS, STATION_WRITABLE_FILES, findTool } from '../src/index.js';

/**
 * Smoke test for the `@cutwright/mcp` package surface: the package exposes
 * the tool table and the station file list every consumer reads.
 */
describe('@cutwright/mcp', () => {
  it('exports the tool table and the station files', () => {
    expect(MCP_TOOLS.map((tool) => tool.name)).toContain('plan');
    expect(STATION_WRITABLE_FILES).toContain('edit.yaml');
  });

  it('finds a tool by name and misses an unknown one', () => {
    expect(findTool('run')?.name).toBe('run');
    expect(findTool('missing-tool')).toBeUndefined();
  });
});
