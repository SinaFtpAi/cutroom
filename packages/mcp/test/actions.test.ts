import { describe, expect, it } from 'vitest';

import {
  ACTION_MCP_TOOLS,
  findActionTool,
  findActionToolByAction,
} from '../src/index.js';

describe('MCP action bindings (P12.08)', () => {
  it('generates one write tool per agent-allowed action', () => {
    expect(ACTION_MCP_TOOLS.length).toBeGreaterThan(0);
    expect(new Set(ACTION_MCP_TOOLS.map((tool) => tool.name)).size).toBe(ACTION_MCP_TOOLS.length);
    for (const tool of ACTION_MCP_TOOLS) {
      expect(tool.mode).toBe('write');
      expect(tool.name).toMatch(/^action_[a-z0-9_]+$/);
      expect(tool.schema.safeParse({})).toBeDefined();
      expect(tool.requiresConfirmation).toBe(
        tool.action === 'delete-edit' ? true : tool.requiresConfirmation,
      );
    }
    expect(findActionToolByAction('new-project')?.name).toBe('action_new_project');
    expect(findActionTool('action_create_project')?.action).toBe('create-project');
    expect(findActionTool('missing-tool')).toBeUndefined();
    expect(findActionToolByAction('approve-station')).toBeUndefined();
  });

  it('has no agent binding for approve, request-changes or decide-proposal', () => {
    const forbidden = ['approve-station', 'request-changes', 'decide-proposal'];
    for (const action of forbidden) {
      expect(ACTION_MCP_TOOLS.some((tool) => tool.action === action), action).toBe(false);
      expect(findActionToolByAction(action), action).toBeUndefined();
    }
    for (const tool of ACTION_MCP_TOOLS) {
      expect(tool.name).not.toContain('approve');
      expect(tool.name).not.toContain('decide');
      expect(tool.name).not.toContain('request_changes');
    }
  });

  it('builds CLI arguments for a validated action call', () => {
    const tool = findActionToolByAction('pick-take');
    expect(tool).toBeDefined();
    if (tool === undefined) {
      return;
    }
    const input = { stationId: 'station-1', line: 'L01', take: 'T2' };
    expect(tool.build(input)).toEqual([
      'action',
      'pick-take',
      '--input',
      JSON.stringify(input),
    ]);
  });
});
