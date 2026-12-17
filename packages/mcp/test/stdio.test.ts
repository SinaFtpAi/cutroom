import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';

/** Repository root, three levels above `packages/mcp/test`. */
const repoRoot = new URL('../../../', import.meta.url).pathname;

/**
 * Reads the JSON envelope a tool result carries.
 *
 * @param result - Raw SDK tool result.
 * @returns The parsed envelope record.
 */
function envelopeOf(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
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
  return JSON.parse(record.text) as Record<string, unknown>;
}

/**
 * Waits until a pid no longer exists, so the test can prove the spawned
 * `cutwright mcp` process exited after the client closed instead of
 * merely stopping answering.
 *
 * @param pid - Process identifier to watch.
 * @param timeoutMs - Longest wait before giving up.
 * @returns True when the process is gone within the timeout.
 */
async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 50);
    });
  }
  return false;
}

describe('@cutwright/mcp stdio transport', () => {
  it('speaks JSON-RPC over bin/cutwright mcp and leaves stdout protocol-clean', async () => {
    const transport = new StdioClientTransport({
      command: join(repoRoot, 'packages', 'cli', 'bin', 'cutwright'),
      args: ['mcp', '--edit', join(repoRoot, 'examples', 'story-min')],
      cwd: repoRoot,
      stderr: 'pipe',
    });
    let stderrText = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
    });
    const errors: Error[] = [];
    const client = new Client({ name: 'stdio-test-client', version: '0.0.0' });
    client.onerror = (error: Error): void => {
      errors.push(error);
    };
    let closed = false;
    transport.onclose = (): void => {
      closed = true;
    };
    await client.connect(transport);
    const pid = transport.pid;
    expect(pid).not.toBeNull();
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toContain('schema');
      const result = await client.callTool({ name: 'schema', arguments: { kind: 'edit' } });
      expect(result.isError).toBe(false);
      expect(envelopeOf(result).command).toBe('schema');
    } finally {
      await client.close();
    }
    // Clean exit: the transport saw the process close and the pid is
    // gone. Exit code 0 itself is pinned by the cli real-child test,
    // because the transport does not surface the child's exit code.
    expect(closed).toBe(true);
    expect(pid).not.toBeNull();
    expect(await waitForExit(pid ?? -1, 10_000)).toBe(true);
    // Any non-protocol line on stdout (for example a parent CLI `mcp: ok`
    // render after the session) makes the transport's JSON-RPC reader
    // raise a parse error through onerror; there must be none. The
    // session render belongs on stderr only.
    expect(errors).toEqual([]);
    expect(stderrText).toContain('mcp: ok');
  }, 60_000);
});
