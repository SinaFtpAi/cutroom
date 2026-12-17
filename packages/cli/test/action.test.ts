import { describe, expect, it, vi } from 'vitest';

import { ACTION_REGISTRY } from '@cutwright/server';

import {
  actionCliBindings,
  actionCommand,
  createServerActionExecutor,
  type ActionCliExecutorRequest,
  type CommandContext,
} from '../src/index.js';
import { runCli } from '../src/main.js';
import { captureCli } from './support.js';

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
      expect(binding?.usage).toContain(`cutwright action ${definition.name}`);
      expect(binding?.options.map((option) => option.flag)).not.toContain('--actor');
      expect(binding?.options.map((option) => option.flag)).not.toContain('--role');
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
      },
      context(),
      execute,
    );
    expect(done.findings).toEqual([]);
    expect(done.result).toEqual({ created: true });
    // The request carries no actor or role: the server derives them.
    expect(calls).toEqual([
      {
        name: 'pick-take',
        input: { stationId: 's1', line: 'L1', take: 'T1' },
        confirmed: false,
      },
    ]);
    expect(Object.keys(calls[0] ?? {})).not.toContain('actor');
    expect(Object.keys(calls[0] ?? {})).not.toContain('role');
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
      },
      context(),
      execute,
    );
    expect(confirmed.findings.map((finding) => finding.code)).toEqual(['CR-E9352']);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.confirmed).toBe(true);
  });

  it('is registered in the CLI entry and runs through runCli', async () => {
    const calls: ActionCliExecutorRequest[] = [];
    const capture = captureCli({
      actionExecutor: (request) => {
        calls.push(request);
        return Promise.resolve({ ok: true, result: { projectId: 'p1' } });
      },
    });
    const code = await runCli(
      ['action', 'new-project', '--input', JSON.stringify({ name: 'Demo' }), '--json'],
      capture.io,
    );
    expect(code).toBe(0);
    expect(calls).toEqual([{ name: 'new-project', input: { name: 'Demo' }, confirmed: false }]);
    expect(capture.stdoutText()).toContain('"projectId":"p1"');
  });

  it('refuses a named action when no server transport is configured', async () => {
    const outcome = await actionCommand(
      { action: 'pick-take', input: JSON.stringify({ stationId: 's1', line: 'L1', take: 'T1' }) },
      context(),
    );
    expect(outcome.findings.map((finding) => finding.code)).toEqual(['CR-E9356']);
    expect(outcome.findings[0]?.message).toContain('no server transport');
  });

  it('maps a failed executor reply without findings onto CR-E9356', async () => {
    const outcome = await actionCommand(
      {
        action: 'pick-take',
        input: JSON.stringify({ stationId: 's1', line: 'L1', take: 'T1' }),
      },
      context(),
      () => Promise.resolve({ ok: false }),
    );
    expect(outcome.findings.map((finding) => finding.code)).toEqual(['CR-E9356']);
  });

  it('builds the server transport from CUTWRIGHT_TOKEN and posts only the input', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            result: { actionId: 'a1' },
            findings: [],
          }),
      });
    });
    try {
      const controller = new AbortController();
      const executor = createServerActionExecutor({
        cwd: process.cwd(),
        env: {
          CUTWRIGHT_SERVER_URL: 'http://server.example///',
          CUTWRIGHT_TOKEN: 'server-token',
        },
        repoRoot: process.cwd(),
        signal: controller.signal,
      });
      expect(executor).toBeDefined();
      const outcome = await actionCommand(
        {
          action: 'pick-take',
          input: JSON.stringify({ stationId: 's1', line: 'L1', take: 'T1' }),
        },
        { cwd: process.cwd(), env: {}, repoRoot: process.cwd() },
        executor,
      );
      expect(outcome.findings).toEqual([]);
      expect(outcome.result).toEqual({ actionId: 'a1' });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('http://server.example/api/actions/pick-take');
      const init = calls[0]?.init ?? {};
      expect(init.method).toBe('POST');
      expect(init.signal).toBe(controller.signal);
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toBe('Bearer server-token');
      // The frozen body carries the input only: no actor, role or confirm.
      expect(init.body).toBe(
        JSON.stringify({ input: { stationId: 's1', line: 'L1', take: 'T1' } }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('posts without an authorization header when no session token is set', async () => {
    const inits: RequestInit[] = [];
    vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) => {
      inits.push(init ?? {});
      return Promise.resolve({
        ok: false,
        json: () =>
          Promise.resolve({
            ok: false,
            findings: [
              {
                code: 'CR-E9352',
                severity: 'error',
                message: 'Role is too low.',
                hint: 'Ask an owner.',
              },
            ],
          }),
      });
    });
    try {
      const executor = createServerActionExecutor({
        cwd: process.cwd(),
        env: { CUTWRIGHT_SERVER_URL: 'http://server.example' },
        repoRoot: process.cwd(),
      });
      const result = await executor?.({
        name: 'pick-take',
        input: { stationId: 's1', line: 'L1', take: 'T1' },
        confirmed: false,
      });
      expect(result?.ok).toBe(false);
      expect(result?.findings?.map((finding) => finding.code)).toEqual(['CR-E9352']);
      expect((inits[0]?.headers as Record<string, string>).authorization).toBeUndefined();
      expect(inits[0]?.signal).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports an unreachable server as CR-E9356', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('connection refused')));
    try {
      const executor = createServerActionExecutor({
        cwd: process.cwd(),
        env: { CUTWRIGHT_SERVER_URL: 'http://server.example' },
        repoRoot: process.cwd(),
      });
      const result = await executor?.({
        name: 'pick-take',
        input: { stationId: 's1', line: 'L1', take: 'T1' },
        confirmed: false,
      });
      expect(result?.ok).toBe(false);
      expect(result?.findings?.map((finding) => finding.code)).toEqual(['CR-E9356']);
      expect(result?.findings?.[0]?.message).toContain('connection refused');
      expect(result?.findings?.[0]?.hint).toContain('CUTWRIGHT_TOKEN');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores the old CUTWRIGHT_SESSION_TOKEN variable', async () => {
    const inits: RequestInit[] = [];
    vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) => {
      inits.push(init ?? {});
      return Promise.resolve({
        ok: false,
        json: () => Promise.resolve({ ok: false, findings: [] }),
      });
    });
    try {
      const executor = createServerActionExecutor({
        cwd: process.cwd(),
        env: {
          CUTWRIGHT_SERVER_URL: 'http://server.example',
          CUTWRIGHT_SESSION_TOKEN: 'old-token',
        },
        repoRoot: process.cwd(),
      });
      await executor?.({
        name: 'pick-take',
        input: { stationId: 's1', line: 'L1', take: 'T1' },
        confirmed: false,
      });
      expect((inits[0]?.headers as Record<string, string>).authorization).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('has no transport without a server URL', () => {
    expect(createServerActionExecutor(context())).toBeUndefined();
    expect(
      createServerActionExecutor({
        cwd: process.cwd(),
        env: { CUTWRIGHT_SERVER_URL: '   ' },
        repoRoot: process.cwd(),
      }),
    ).toBeUndefined();
  });

  it('refuses the removed --actor and --role flags through runCli', async () => {
    const capture = captureCli({
      actionExecutor: () => Promise.resolve({ ok: true }),
    });
    const code = await runCli(
      [
        'action',
        'pick-take',
        '--input',
        JSON.stringify({ stationId: 's1', line: 'L1', take: 'T1' }),
        '--actor',
        'user:owner-1',
        '--json',
      ],
      capture.io,
    );
    expect(code).toBe(2);
    expect(capture.stdoutText()).toContain('CR-E8001');
  });
});
