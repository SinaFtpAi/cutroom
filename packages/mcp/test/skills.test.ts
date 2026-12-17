import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import type { CommandEnvelope } from '../src/runner.js';
import { createMcpServer } from '../src/server.js';

/** Repository root, three levels above `packages/mcp/test`. */
const repoRoot = new URL('../../../', import.meta.url).pathname;

/**
 * Connects an SDK client to an in-memory server for resource tests.
 *
 * @returns The client and a closer.
 */
async function connectClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const runner = vi.fn((): Promise<CommandEnvelope> => Promise.reject(new Error('unused')));
  const server = createMcpServer({ cwd: repoRoot, runner });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'skills-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('@cutwright/mcp skill resources (P11.20)', () => {
  it('lists the skill pack files as resources and reads a skill verbatim', async () => {
    const { client, close } = await connectClient();
    try {
      const listed = await client.listResources();
      const uris = listed.resources.map((resource) => resource.uri);
      expect(uris).toContain('cutwright://skills/INDEX.md');
      expect(uris).toContain('cutwright://skills/cutwright/SKILL.md');
      expect(uris).toContain('cutwright://skills/cutwright-spec/references/generated/spec-keys.md');
      const entry = listed.resources.find(
        (resource) => resource.uri === 'cutwright://skills/cutwright/SKILL.md',
      );
      expect(entry?.mimeType).toBe('text/markdown');

      const read = await client.readResource({ uri: 'cutwright://skills/cutwright/SKILL.md' });
      const first = read.contents[0];
      if (first === undefined || !('text' in first)) {
        throw new Error('resource read returned no text content');
      }
      expect(first.text).toBe(
        readFileSync(join(repoRoot, 'skills', 'cutwright', 'SKILL.md'), 'utf8'),
      );
    } finally {
      await close();
    }
  });
});
