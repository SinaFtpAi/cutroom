import { describe, expect, it } from 'vitest';

import { ACTION_REGISTRY } from '@cutroom/server';

import type { CommandContext } from '../src/index.js';
import type { ActionCliExecutorRequest } from '../src/index.js';
import { actionCliBindings, actionCommand } from '../src/index.js';

/**
 * Minimal command context for the CLI action command tests.
 *
 * @returns A context rooted at the current folder.
 */
function context(): CommandContext {
  return { cwd: process.cwd(), env: {}, repoRoot: process.cwd() };
}

describe('CLI action bindings and command (P12.08)', () => {
  it('generates one binding for every registry action', () => {
    const bindings = actionCliBindings();
    expect(bindings).toHaveLength(ACTION_REGISTRY.length);
    for (const definition of ACTION_REGISTRY) {
      const binding = bindings.find((candidate) => candidate.action === definition.name);
      expect(binding, definition.name).toBeDefined();
      expect(binding?.command).toBe('action');
      expect(binding?.usage).toContain(`cutroom action ${definition.name}`);
      if (definition.destructive || definition.publish) {
        expect(binding?.usage).toContain('--confirm');
      }
    }
  });

  it('lists the registry when no action is named', async () => {
    const outcome = await actionCommand({}, context());
    expect(outcome.command).toBe('action');
    expect(outcome.findings).toEqual([]);
    const result = outcome.result as { actions: { action: string }[] };
    expect(result.actions).toHaveLength(ACTION_REGISTRY.length);
    expect(outcome.humanLines?.length).toBeGreaterThan(0);
  });

  it('validates the action name, JSON input and schema before calling the executor', async () => {
    const calls: ActionCliExecutorRequest[] = [];
    const execute = (request: ActionCliExecutorRequest) => {
      calls.push(request);
      return Promise.resolve({ ok: true, result: { created: true } });
    };
    const unknown = await actionCommand({ action: 'missing', input: '{}' }, context(), execute);
    expect(unknown.findings.map((finding) => finding.code)).toEqual(['CR-E9350']);
    const badJson = await actionCommand(
      { action: 'pick-take', input: '{not json' },
      context(),
      execute,
    );
    expect(badJson.findings.map((finding) => finding.code)).toEqual(['CR-E9351']);
    const badInput = await actionCommand(
      { action: 'pick-take', input: JSON.stringify({ stationId: 's1' }) },
      context(),
      execute,
    );
    expect(badInput.findings.map((finding) => finding.code)).toEqual(['CR-E9351']);
    expect(calls).toEqual([]);

    const done = await actionCommand(
      {
        action: 'pick-take',
        input: JSON.stringify({ stationId: 's1', line: 'L1', take: 'T1' }),
        actor: 'user:operator-1',
        role: 'operator',
      },
      context(),
      execute,
    );
    expect(done.findings).toEqual([]);
    expect(done.result).toEqual({ created: true });
    expect(calls).toEqual([
      {
        name: 'pick-take',
        input: { stationId: 's1', line: 'L1', take: 'T1' },
        actor: 'user:operator-1',
        role: 'operator',
        confirmed: false,
      },
    ]);
  });

  it('requires --confirm for destructive actions and forwards executor findings', async () => {
    const requests: ActionCliExecutorRequest[] = [];
    const execute = (request: ActionCliExecutorRequest) => {
      requests.push(request);
      return Promise.resolve({
        ok: false,
        findings: [
          {
            code: 'CR-E9352',
            severity: 'error' as const,
            message: 'Role is too low.',
            hint: 'Ask an owner.',
          },
        ],
      });
    };
    const unconfirmed = await actionCommand(
      {
        action: 'delete-edit',
        input: JSON.stringify({ editId: 'e1' }),
        actor: 'user:owner-1',
        role: 'owner',
      },
      context(),
      execute,
    );
    expect(unconfirmed.findings.map((finding) => finding.code)).toEqual(['CR-E9354']);
    expect(requests).toEqual([]);
    const confirmed = await actionCommand(
      {
        action: 'delete-edit',
        input: JSON.stringify({ editId: 'e1' }),
        confirm: true,
        actor: 'user:owner-1',
        role: 'owner',
      },
      context(),
      execute,
    );
    expect(confirmed.findings.map((finding) => finding.code)).toEqual(['CR-E9352']);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.confirmed).toBe(true);
  });
});
