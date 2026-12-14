import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EnvelopeSchema, envelope } from '@cutroom/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { CommandEnvelope } from '../src/runner.js';
import { createSpawnRunner } from '../src/runner.js';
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
  scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-mcp-'));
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

describe('@cutroom/mcp server', () => {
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
