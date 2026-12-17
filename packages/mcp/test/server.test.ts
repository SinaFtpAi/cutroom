import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EnvelopeSchema, envelope } from '@cutwright/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { CommandEnvelope } from '../src/runner.js';
import { createSpawnRunner } from '../src/runner.js';
import { ACTION_MCP_TOOLS } from '../src/actions.js';
import { createMcpServer } from '../src/server.js';
import type { McpServerOptions } from '../src/server.js';

/**
 * Builds one validated envelope for a fake runner, so a canned tool result
 * is the same shape the real command prints.
 *
 * @param command - Envelope command name.
 * @param result - Envelope result value.
 * @returns The validated envelope.
 */
function okEnvelope(command: string, result?: unknown): CommandEnvelope {
  return EnvelopeSchema.parse(envelope(command, result, [], 1));
}

/** Repository root, three levels above `packages/mcp/test`. */
const repoRoot = new URL('../../../', import.meta.url).pathname;

/** Scratch folder holding the scoped edit the tests point at. */
let scratchDir = '';
/** Absolute edit folder inside {@link scratchDir}. */
let editDir = '';
/** Absolute edit folder outside the scope. */
let otherEditDir = '';

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-'));
  editDir = join(scratchDir, 'edit');
  otherEditDir = join(scratchDir, 'other');
  for (const dir of [editDir, otherEditDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(editDir, 'edit.yaml'), 'version: 1\n');
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

/**
 * Connects an SDK client to a server over the in-memory transport pair,
 * exactly as a real MCP client would over stdio.
 *
 * @param options - Server options (scope, cwd, runner).
 * @returns The connected client and a closer.
 */
async function connectClient(
  options: McpServerOptions,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/**
 * Reads the JSON envelope a tool result carries.
 *
 * @param result - Raw SDK tool result.
 * @returns The parsed envelope.
 */
function envelopeOf(result: Awaited<ReturnType<Client['callTool']>>): CommandEnvelope {
  const content: unknown = result.content;
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error('tool result has no content');
  }
  const first: unknown = content[0];
  if (typeof first !== 'object' || first === null) {
    throw new Error('tool result content is not a block');
  }
  const record = first as Record<string, unknown>;
  if (record.type !== 'text' || typeof record.text !== 'string') {
    throw new Error('tool result content is not text');
  }
  return JSON.parse(record.text) as CommandEnvelope;
}

describe('@cutwright/mcp server', () => {
  it('lists the ten tools with read-only tools separate from mutating ones', async () => {
    const runner = vi.fn(() => Promise.resolve(okEnvelope('lint')));
    const { client, close } = await connectClient({ cwd: repoRoot, runner });
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
        [
          'blocks_list',
          'cache_stats',
          'check',
          'lint',
          'plan',
          'preset_explain',
          'report',
          'run',
          'schema',
          'stills',
          ...ACTION_MCP_TOOLS.map((tool) => tool.name),
        ].sort(),
      );
      const readOnly = listed.tools
        .filter((tool) => tool.annotations?.readOnlyHint === true)
        .map((tool) => tool.name)
        .sort();
      expect(readOnly).toEqual(
        ['blocks_list', 'cache_stats', 'check', 'lint', 'plan', 'preset_explain', 'schema'].sort(),
      );
      expect(runner).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('refuses a scoped lint whose edit references a file outside the edit', async () => {
    const refScratch = mkdtempSync(join(tmpdir(), 'cutwright-mcp-ref-'));
    try {
      const refEditDir = join(refScratch, 'edit');
      mkdirSync(refEditDir, { recursive: true });
      writeFileSync(join(refScratch, 'outside.yaml'), 'lines: []\n');
      writeFileSync(join(refEditDir, 'edit.yaml'), 'version: 1\nscript: ../outside.yaml\n');
      const runner = vi.fn(() => Promise.resolve(okEnvelope('lint')));
      const { client, close } = await connectClient({
        cwd: repoRoot,
        scope: { editDir: refEditDir },
        runner,
      });
      try {
        const result = await client.callTool({ name: 'lint', arguments: { path: refEditDir } });
        expect(result.isError).toBe(true);
        const parsed = envelopeOf(result);
        expect(parsed.findings.map((item) => item.code)).toContain('CR-E8101');
        expect(runner).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    } finally {
      rmSync(refScratch, { recursive: true, force: true });
    }
  });

  it('refuses a scoped lint whose edit.yaml is a symlink to outside the edit', async () => {
    const refScratch = mkdtempSync(join(tmpdir(), 'cutwright-mcp-ref-'));
    try {
      const refEditDir = join(refScratch, 'edit');
      mkdirSync(refEditDir, { recursive: true });
      const outsideEditFile = join(refScratch, 'outside-edit.yaml');
      writeFileSync(outsideEditFile, 'version: 1\nscript: ../outside.yaml\n');
      symlinkSync(outsideEditFile, join(refEditDir, 'edit.yaml'));
      const runner = vi.fn(() => Promise.resolve(okEnvelope('lint')));
      const { client, close } = await connectClient({
        cwd: repoRoot,
        scope: { editDir: refEditDir },
        runner,
      });
      try {
        const result = await client.callTool({ name: 'lint', arguments: { path: refEditDir } });
        expect(result.isError).toBe(true);
        const parsed = envelopeOf(result);
        expect(parsed.findings.map((item) => item.code)).toContain('CR-E8101');
        expect(runner).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    } finally {
      rmSync(refScratch, { recursive: true, force: true });
    }
  });

  it('validates a spec through the real schema command', async () => {
    const { client, close } = await connectClient({
      cwd: repoRoot,
      runner: createSpawnRunner({ repoRoot }),
    });
    try {
      const result = await client.callTool({ name: 'schema', arguments: { kind: 'edit' } });
      const parsed = envelopeOf(result);
      expect(result.isError).toBe(false);
      expect(parsed.command).toBe('schema');
      expect(parsed.ok).toBe(true);
      expect(JSON.stringify(parsed.result)).toContain('properties');
    } finally {
      await close();
    }
  }, 30_000);

  it('plans examples/story-min through the real plan command', async () => {
    const { client, close } = await connectClient({
      cwd: repoRoot,
      runner: createSpawnRunner({ repoRoot }),
    });
    try {
      const result = await client.callTool({
        name: 'plan',
        arguments: { path: join(repoRoot, 'examples', 'story-min') },
      });
      const parsed = envelopeOf(result);
      expect(result.isError).toBe(false);
      expect(parsed.command).toBe('plan');
      expect(parsed.ok).toBe(true);
    } finally {
      await close();
    }
  }, 60_000);

  it('runs examples/story-min through the run command once confirmed', async () => {
    const calls: string[][] = [];
    const runner = vi.fn((argv: readonly string[]) => {
      calls.push([...argv]);
      return Promise.resolve(okEnvelope('run', { runId: 'story-min-run' }));
    });
    const { client, close } = await connectClient({ cwd: repoRoot, runner });
    try {
      const result = await client.callTool({
        name: 'run',
        arguments: { path: join(repoRoot, 'examples', 'story-min'), confirm: true },
      });
      const parsed = envelopeOf(result);
      expect(result.isError).toBe(false);
      expect(parsed.command).toBe('run');
      expect(parsed.ok).toBe(true);
      expect(calls).toEqual([['run', join(repoRoot, 'examples', 'story-min')]]);
    } finally {
      await close();
    }
  });

  it('registers the generated action tools with the write and confirm guard', async () => {
    const calls: string[][] = [];
    const runner = vi.fn((argv: readonly string[]) => {
      calls.push([...argv]);
      return Promise.resolve(okEnvelope('action', { ok: true }));
    });
    const { client, close } = await connectClient({ cwd: repoRoot, runner });
    try {
      const listed = await client.listTools();
      for (const name of ['action_pick_take', 'action_delete_edit', 'action_new_project']) {
        expect(
          listed.tools.some((tool) => tool.name === name),
          name,
        ).toBe(true);
      }
      expect(listed.tools.some((tool) => tool.name === 'action_approve_station')).toBe(false);
      const unconfirmed = await client.callTool({
        name: 'action_pick_take',
        arguments: { stationId: 's1', line: 'L1', take: 'T1' },
      });
      expect(envelopeOf(unconfirmed).findings[0]?.code).toBe('CR-E8103');
      expect(calls).toEqual([]);
      const confirmed = await client.callTool({
        name: 'action_pick_take',
        arguments: { stationId: 's1', line: 'L1', take: 'T1', confirm: true },
      });
      expect(confirmed.isError).toBe(false);
      expect(calls).toEqual([
        [
          'action',
          'pick-take',
          '--input',
          JSON.stringify({ stationId: 's1', line: 'L1', take: 'T1' }),
          '--confirm',
        ],
      ]);
      calls.length = 0;
      await client.callTool({
        name: 'action_delete_edit',
        arguments: { editId: 'edit-1', confirm: true },
      });
      expect(calls).toEqual([
        ['action', 'delete-edit', '--input', JSON.stringify({ editId: 'edit-1' }), '--confirm'],
      ]);
    } finally {
      await close();
    }
  });

  it('refuses a caller-supplied actor or role on an action tool', async () => {
    const calls: string[][] = [];
    const runner = vi.fn((argv: readonly string[]) => {
      calls.push([...argv]);
      return Promise.resolve(okEnvelope('action'));
    });
    const { client, close } = await connectClient({ cwd: repoRoot, runner });
    try {
      const result = await client.callTool({
        name: 'action_pick_take',
        arguments: {
          stationId: 's1',
          line: 'L1',
          take: 'T1',
          confirm: true,
          actor: 'user:owner-1',
          role: 'owner',
        },
      });
      expect(result.isError).toBe(false);
      // The SDK strips the unknown keys and the build never forwards them:
      // the server derives the actor and role from its own session.
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toContain('--actor');
      expect(calls[0]).not.toContain('--role');
      expect(JSON.parse(calls[0]?.[3] ?? '{}')).toEqual({
        stationId: 's1',
        line: 'L1',
        take: 'T1',
      });
    } finally {
      await close();
    }
  });

  it('refuses a path outside a scoped edit with CR-E8101', async () => {
    const runner = vi.fn(() => Promise.resolve(okEnvelope('run')));
    const { client, close } = await connectClient({
      cwd: repoRoot,
      scope: { editDir },
      runner,
    });
    try {
      const result = await client.callTool({
        name: 'run',
        arguments: { path: otherEditDir, confirm: true },
      });
      const parsed = envelopeOf(result);
      expect(result.isError).toBe(true);
      expect(parsed.findings.map((finding) => finding.code)).toEqual(['CR-E8101']);
      expect(runner).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('injects the scoped edit as the path when a scoped call omits it', async () => {
    const calls: string[][] = [];
    const runner = vi.fn((argv: readonly string[]) => {
      calls.push([...argv]);
      return Promise.resolve(okEnvelope(argv[0] ?? 'run'));
    });
    const { client, close } = await connectClient({
      cwd: repoRoot,
      scope: { editDir },
      runner,
    });
    try {
      // No path: the CLI would otherwise default to the server cwd
      // (the workspace or caller folder), outside the scoped edit.
      const runResult = await client.callTool({ name: 'run', arguments: { confirm: true } });
      expect(runResult.isError).toBe(false);
      const planResult = await client.callTool({ name: 'plan', arguments: {} });
      expect(planResult.isError).toBe(false);
      expect(calls).toEqual([
        ['run', editDir],
        ['plan', editDir],
      ]);
    } finally {
      await close();
    }
  });

  it('refuses a mutating tool while station-scoped, even inside the edit', async () => {
    const calls: string[][] = [];
    const runner = vi.fn((argv: readonly string[]) => {
      calls.push([...argv]);
      return Promise.resolve(okEnvelope(argv[0] ?? 'run'));
    });
    const { client, close } = await connectClient({
      cwd: repoRoot,
      scope: { editDir, station: 'captions' },
      runner,
    });
    try {
      const runResult = await client.callTool({
        name: 'run',
        arguments: { path: editDir, confirm: true },
      });
      expect(runResult.isError).toBe(true);
      expect(envelopeOf(runResult).findings.map((finding) => finding.code)).toEqual(['CR-E8102']);
      const checkResult = await client.callTool({
        name: 'check',
        arguments: { path: editDir, snapshots: true, confirm: true },
      });
      expect(checkResult.isError).toBe(true);
      expect(envelopeOf(checkResult).findings.map((finding) => finding.code)).toEqual(['CR-E8102']);
      expect(calls).toEqual([]);
      // Read tools still run inside the edit while station-scoped.
      const lintResult = await client.callTool({ name: 'lint', arguments: { path: editDir } });
      expect(lintResult.isError).toBe(false);
      expect(calls).toEqual([['lint', editDir]]);
    } finally {
      await close();
    }
  });

  it('builds the remaining tool commands from their inputs', async () => {
    const calls: string[][] = [];
    const runner = vi.fn((argv: readonly string[]) => {
      calls.push([...argv]);
      return Promise.resolve(okEnvelope(argv[0] ?? 'run'));
    });
    const { client, close } = await connectClient({ cwd: repoRoot, runner });
    try {
      await client.callTool({
        name: 'preset_explain',
        arguments: { preset: 'demo/reel', key: 'format.width' },
      });
      await client.callTool({ name: 'blocks_list', arguments: {} });
      await client.callTool({ name: 'cache_stats', arguments: {} });
      await client.callTool({
        name: 'stills',
        arguments: { path: editDir, at: ['1', '2'], confirm: true },
      });
      await client.callTool({
        name: 'check',
        arguments: { path: editDir, at: ['1'], snapshots: true, confirm: true },
      });
      await client.callTool({
        name: 'report',
        arguments: { kind: 'wrong', text: 'slow thing', edit: editDir, at: '12', confirm: true },
      });
      expect(calls).toEqual([
        ['preset', 'explain', 'demo/reel', '--key', 'format.width'],
        ['blocks', 'list'],
        ['cache', 'stats'],
        ['stills', editDir, '--at', '1', '--at', '2'],
        ['check', editDir, '--at', '1', '--snapshots'],
        ['report', 'wrong', 'slow thing', '--edit', editDir, '--at', '12'],
      ]);
    } finally {
      await close();
    }
  });

  it('lets a non-cutwright runner failure propagate as a tool error', async () => {
    const runner = vi.fn((): Promise<never> => Promise.reject(new Error('boom')));
    const { client, close } = await connectClient({ cwd: repoRoot, runner });
    try {
      // The SDK turns a handler throw into an error tool result rather
      // than a refusal envelope, so the client sees the failure text.
      const result = await client.callTool({ name: 'schema', arguments: { kind: 'edit' } });
      expect(result.isError).toBe(true);
      const first: unknown = Array.isArray(result.content) ? result.content[0] : undefined;
      expect(JSON.stringify(first)).toContain('boom');
    } finally {
      await close();
    }
  });

  it('requires confirm: true on a mutating tool and forwards the command once confirmed', async () => {
    const calls: string[][] = [];
    const runner = vi.fn((argv: readonly string[]) => {
      calls.push([...argv]);
      return Promise.resolve(okEnvelope('run', { runId: 'r1' }));
    });
    const { client, close } = await connectClient({ cwd: repoRoot, runner });
    try {
      const refused = await client.callTool({ name: 'run', arguments: { path: editDir } });
      expect(refused.isError).toBe(true);
      expect(envelopeOf(refused).findings.map((finding) => finding.code)).toEqual(['CR-E8103']);
      expect(runner).not.toHaveBeenCalled();

      const confirmed = await client.callTool({
        name: 'run',
        arguments: { path: editDir, confirm: true, jobs: 2 },
      });
      expect(confirmed.isError).toBe(false);
      expect(calls).toEqual([['run', editDir, '--jobs', '2']]);
      expect(envelopeOf(confirmed).command).toBe('run');
    } finally {
      await close();
    }
  });
});
