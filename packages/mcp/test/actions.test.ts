import { describe, expect, it } from 'vitest';

import { ACTION_MCP_TOOLS, findActionTool, findActionToolByAction } from '../src/index.js';

describe('MCP action bindings (P12.08)', () => {
  it('generates one write tool per agent-allowed action', () => {
    expect(ACTION_MCP_TOOLS.length).toBeGreaterThan(0);
    expect(new Set(ACTION_MCP_TOOLS.map((tool) => tool.name)).size).toBe(ACTION_MCP_TOOLS.length);
    for (const tool of ACTION_MCP_TOOLS) {
      expect(tool.mode).toBe('write');
      expect(tool.name).toMatch(/^action_[a-z0-9_]+$/);
      expect(tool.schema.safeParse({})).toBeDefined();
      expect(tool.schema.safeParse({ confirm: true })).toBeDefined();
    }
    expect(findActionToolByAction('delete-edit')?.requiresConfirmation).toBe(true);
    expect(findActionToolByAction('pick-take')?.requiresConfirmation).toBe(false);
    expect(findActionToolByAction('new-project')?.name).toBe('action_new_project');
    expect(findActionTool('action_create_project')?.action).toBe('create-project');
    expect(findActionTool('missing-tool')).toBeUndefined();
    expect(findActionToolByAction('approve-station')).toBeUndefined();
  });

  it('has no agent binding for approve, request-changes or decide-proposal', () => {
    const forbidden = ['approve-station', 'request-changes', 'decide-proposal'];
    for (const action of forbidden) {
      expect(
        ACTION_MCP_TOOLS.some((tool) => tool.action === action),
        action,
      ).toBe(false);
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
    expect(tool.build(input)).toEqual(['action', 'pick-take', '--input', JSON.stringify(input)]);
  });

  it('passes --confirm for a confirmed destructive action and never forwards the flag', () => {
    const tool = findActionToolByAction('delete-edit');
    expect(tool).toBeDefined();
    if (tool === undefined) {
      return;
    }
    expect(tool.build({ editId: 'edit-1', confirm: true })).toEqual([
      'action',
      'delete-edit',
      '--input',
      JSON.stringify({ editId: 'edit-1' }),
      '--confirm',
    ]);
    expect(tool.build({ editId: 'edit-1' })).toEqual([
      'action',
      'delete-edit',
      '--input',
      JSON.stringify({ editId: 'edit-1' }),
    ]);
  });

  it('scopes the path inputs an action carries and refuses caller identity', () => {
    expect(findActionToolByAction('import-shoots')?.pathKeys).toEqual(['sourceDir']);
    const tool = findActionToolByAction('pick-take');
    expect(tool).toBeDefined();
    if (tool === undefined) {
      return;
    }
    // Actor and role are server-derived: the strict schema refuses them.
    expect(
      tool.schema.safeParse({
        stationId: 's1',
        line: 'L1',
        take: 'T1',
        actor: 'user:owner-1',
        role: 'owner',
      }).success,
    ).toBe(false);
  });
});
