import { EnvelopeSchema, envelope } from '@cutroom/core';
import type { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import { CUTROOM_TOKEN_ENV } from '../src/server-mode/client.js';
import type { CommandEnvelope } from '../src/runner.js';
import {
  SERVER_MODE_TOOLS,
  assertServerModeRequestAllowed,
  createServerModeClient,
  createServerModeMcpServer,
  findServerModeTool,
  parseServerModeArgs,
  runServerModeMcpServer,
} from '../src/server-mode/index.js';
import type { ServerModeMcpServerOptions } from '../src/server-mode/index.js';

/**
 * One validated envelope for a canned server reply, the same shape the
 * factory API returns in every envelope.
 *
 * @param command - Envelope command name.
 * @param result - Envelope result value.
 * @returns The validated envelope.
 */
function okEnvelope(command: string, result?: unknown): CommandEnvelope {
  return EnvelopeSchema.parse(envelope(command, result, [], 1));
}

/** One request the fake server-side fetch recorded. */
interface RecordedCall {
  /** Full URL the client requested. */
  url: string;
  /** HTTP method used. */
  method: string;
  /** Headers sent, as a plain record. */
  headers: Record<string, string>;
  /** JSON body text, when the call carried one. */
  body?: string;
}

/**
 * Builds a fake `fetch` that records every call and answers through the
 * given handler, so tests assert the exact HTTP surface without a server.
 *
 * @param handler - Answers one recorded call with a response.
 * @returns The fake fetch and the calls it recorded.
 */
function fakeFetch(handler?: (call: RecordedCall) => Response): {
  calls: RecordedCall[];
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
} {
  const calls: RecordedCall[] = [];
  const fetchFn = (url: string, init?: RequestInit): Promise<Response> => {
    const rawHeaders: unknown = init?.headers;
    const headers: Record<string, string> = {};
    if (typeof rawHeaders === 'object' && rawHeaders !== null) {
      for (const [name, value] of Object.entries(rawHeaders)) {
        headers[name] = String(value);
      }
    }
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      headers,
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
    };
    calls.push(call);
    const answer =
      handler?.(call) ??
      new Response(JSON.stringify(okEnvelope('test', { items: [] })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    return Promise.resolve(answer);
  };
  return { calls, fetchFn };
}

/**
 * Connects an SDK client to a server-mode server over the in-memory
 * transport pair, exactly as a real MCP client would over stdio.
 *
 * @param options - Server options (base URL, token, fetch).
 * @returns The connected client and a closer.
 */
async function connectClient(options: ServerModeMcpServerOptions): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createServerModeMcpServer(options);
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

/** Generic minimal arguments that satisfy every server-mode tool. */
const ALL_TOOL_ARGUMENTS: Readonly<Record<string, Record<string, unknown>>> = {
  inbox: {},
  queue: { editId: 'edit-1' },
  progress: { editId: 'edit-1' },
  edit_status: { editId: 'edit-1' },
  issues: {},
  metrics: {},
  notes_list: { stationId: 'station-1' },
  note_add: { stationId: 'station-1', scope: 'station', text: 'Please look at the opening.' },
};

/** Routes that change a station's state and must never be reachable. */
const FORBIDDEN_ROUTE = /\/(approve|redo|direct-change|request-changes|hold|release|cancel)(\/|$)/u;

describe('server-mode MCP tools', () => {
  it('lists the read and note tools, with only the note tool writable', async () => {
    const { fetchFn } = fakeFetch();
    const { client, close } = await connectClient({
      baseUrl: 'http://server.test',
      fetchFn,
    });
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
        Object.keys(ALL_TOOL_ARGUMENTS).sort(),
      );
      const readOnly = listed.tools
        .filter((tool) => tool.annotations?.readOnlyHint === true)
        .map((tool) => tool.name)
        .sort();
      expect(readOnly).toEqual(
        Object.keys(ALL_TOOL_ARGUMENTS)
          .filter((name) => name !== 'note_add')
          .sort(),
      );
      for (const tool of SERVER_MODE_TOOLS) {
        expect(tool.mode).toBe(tool.name === 'note_add' ? 'note' : 'read');
        expect(FORBIDDEN_ROUTE.test(tool.name)).toBe(false);
      }
      expect(findServerModeTool('approve')).toBeUndefined();
      expect(findServerModeTool('note_add')?.name).toBe('note_add');
    } finally {
      await close();
    }
  });

  it('reads inbox, queue, progress, issues and metrics from the frozen GET routes', async () => {
    const { calls, fetchFn } = fakeFetch();
    const { client, close } = await connectClient({
      baseUrl: 'http://server.test/',
      token: 'token-value',
      fetchFn,
    });
    try {
      for (const name of ['inbox', 'queue', 'progress', 'issues', 'metrics']) {
        const result = await client.callTool({
          name,
          arguments: ALL_TOOL_ARGUMENTS[name] ?? {},
        });
        expect(result.isError, name).toBe(false);
      }
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        'GET http://server.test/api/me/inbox',
        'GET http://server.test/api/jobs?edit=edit-1',
        'GET http://server.test/api/jobs?edit=edit-1',
        'GET http://server.test/api/issues',
        'GET http://server.test/api/metrics',
      ]);
      // The token rides the Authorization header only, never the URL.
      for (const call of calls) {
        expect(call.headers.authorization).toBe('Bearer token-value');
        expect(call.url).not.toContain('token-value');
      }
    } finally {
      await close();
    }
  });

  it('merges the edit and its stations into one edit_status result', async () => {
    const { calls, fetchFn } = fakeFetch((call) => {
      const isStations = call.url.endsWith('/stations');
      return new Response(
        JSON.stringify(
          okEnvelope(isStations ? 'edits.stations.list' : 'edits.get', {
            ...(isStations
              ? { stations: [{ id: 'station-1', state: 'waiting-human' }] }
              : { id: 'edit-1', state: 'in-line' }),
          }),
        ),
        { status: 200 },
      );
    });
    const { client, close } = await connectClient({ baseUrl: 'http://server.test', fetchFn });
    try {
      const result = await client.callTool({
        name: 'edit_status',
        arguments: { editId: 'edit-1' },
      });
      expect(result.isError).toBe(false);
      expect(envelopeOf(result).result).toEqual({
        edit: { id: 'edit-1', state: 'in-line' },
        stations: [{ id: 'station-1', state: 'waiting-human' }],
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://server.test/api/edits/edit-1',
        'http://server.test/api/edits/edit-1/stations',
      ]);
    } finally {
      await close();
    }
  });

  it('adds a note with a POST to the notes route only, and lists notes with a GET', async () => {
    const { calls, fetchFn } = fakeFetch();
    const { client, close } = await connectClient({ baseUrl: 'http://server.test', fetchFn });
    try {
      const listed = await client.callTool({
        name: 'notes_list',
        arguments: { stationId: 'station-1' },
      });
      expect(listed.isError).toBe(false);
      const added = await client.callTool({
        name: 'note_add',
        arguments: {
          stationId: 'station-1',
          scope: 'range',
          startFrame: 120,
          endFrame: 240,
          topic: 'cut',
          text: 'This range drags.',
        },
      });
      expect(added.isError).toBe(false);
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        'GET http://server.test/api/stations/station-1/notes',
        'POST http://server.test/api/stations/station-1/notes',
      ]);
      expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
        scope: 'range',
        startFrame: 120,
        endFrame: 240,
        topic: 'cut',
        text: 'This range drags.',
      });
    } finally {
      await close();
    }
  });

  it('refuses a range note without endFrame before any request is sent', async () => {
    const { calls, fetchFn } = fakeFetch();
    const { client, close } = await connectClient({ baseUrl: 'http://server.test', fetchFn });
    try {
      const result = await client.callTool({
        name: 'note_add',
        arguments: { stationId: 'station-1', scope: 'range', startFrame: 120, text: 'No end.' },
      });
      expect(result.isError).toBe(true);
      expect(envelopeOf(result).findings.map((finding) => finding.code)).toEqual(['CR-E8001']);
      expect(calls).toEqual([]);
    } finally {
      await close();
    }
  });

  it('proves no tool can reach a station-changing route', async () => {
    const { calls, fetchFn } = fakeFetch();
    const { client, close } = await connectClient({ baseUrl: 'http://server.test', fetchFn });
    try {
      for (const [name, args] of Object.entries(ALL_TOOL_ARGUMENTS)) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, name).toBe(false);
      }
    } finally {
      await close();
    }
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const path = new URL(call.url).pathname;
      expect(FORBIDDEN_ROUTE.test(path), path).toBe(false);
      if (call.method === 'POST') {
        expect(path).toBe('/api/stations/station-1/notes');
      } else {
        expect(call.method).toBe('GET');
      }
    }
    // The client itself refuses off-allowlist routes, so no caller can
    // widen the surface by handing it a different path.
    expect(() =>
      assertServerModeRequestAllowed({
        method: 'POST',
        path: '/api/stations/station-1/approve',
      }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertServerModeRequestAllowed({ method: 'POST', path: '/api/me/inbox' }),
    ).toThrow(/not allowed/u);
    expect(() =>
      assertServerModeRequestAllowed({ method: 'GET', path: '/api/actions' }),
    ).toThrow(/not allowed/u);
  });

  it('passes a server error envelope through with its findings', async () => {
    const { fetchFn } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            ...okEnvelope('me.inbox'),
            ok: false,
            result: undefined,
            findings: [
              {
                code: 'CR-E9701',
                severity: 'error',
                message: 'Sign in again.',
                hint: 'Set CUTROOM_TOKEN and call the tool again.',
                data: {},
              },
            ],
          }),
          { status: 401 },
        ),
    );
    const { client, close } = await connectClient({ baseUrl: 'http://server.test', fetchFn });
    try {
      const result = await client.callTool({ name: 'inbox', arguments: {} });
      expect(result.isError).toBe(true);
      expect(envelopeOf(result).findings).toMatchObject([{ code: 'CR-E9701' }]);
    } finally {
      await close();
    }
  });

  it('turns a network failure and a non-envelope reply into CR-E8104 without leaking the token', async () => {
    const failingFetch = vi.fn(() => Promise.reject(new Error('connection refused')));
    const failing = await connectClient({
      baseUrl: 'http://server.test',
      token: 'secret-token-value',
      fetchFn: failingFetch as unknown as (url: string, init?: RequestInit) => Promise<Response>,
    });
    try {
      const result = await failing.client.callTool({ name: 'inbox', arguments: {} });
      expect(result.isError).toBe(true);
      const parsed = envelopeOf(result);
      expect(parsed.findings.map((finding) => finding.code)).toEqual(['CR-E8104']);
      expect(JSON.stringify(parsed)).not.toContain('secret-token-value');
    } finally {
      await failing.close();
    }

    const { fetchFn } = fakeFetch(() => new Response('not an envelope', { status: 200 }));
    const { client, close } = await connectClient({ baseUrl: 'http://server.test', fetchFn });
    try {
      const result = await client.callTool({ name: 'inbox', arguments: {} });
      expect(result.isError).toBe(true);
      expect(envelopeOf(result).findings.map((finding) => finding.code)).toEqual(['CR-E8104']);
    } finally {
      await close();
    }
  });
});

describe('server-mode entry', () => {
  it('parses --server and refuses every other flag with CR-E8001', () => {
    expect(parseServerModeArgs([])).toEqual({});
    expect(parseServerModeArgs(['--server', 'http://127.0.0.1:4310'])).toEqual({
      server: 'http://127.0.0.1:4310',
    });
    expect(() => parseServerModeArgs(['--edit', 'edit-dir'])).toThrow(/Unknown server-mode/u);
    expect(() => parseServerModeArgs(['--server'])).toThrow(/--server needs a value/u);
    expect(() => parseServerModeArgs(['--server', 'not a url'])).toThrow(/--server/u);
    expect(() => parseServerModeArgs(['--server', 'ftp://example.test'])).toThrow(/http/u);
  });

  it('refuses to start without --server and starts with the env token', async () => {
    const writeErr = vi.fn();
    const startServer = vi.fn(() => Promise.resolve());
    expect(
      await runServerModeMcpServer([], {
        cwd: '/work',
        env: {},
        startServer,
        writeErr,
      }),
    ).toBe(2);
    expect(startServer).not.toHaveBeenCalled();
    expect(writeErr.mock.calls[0]?.[0]).toContain('CR-E8001');

    const captured: ServerModeMcpServerOptions[] = [];
    const code = await runServerModeMcpServer(['--server', 'http://127.0.0.1:4310/'], {
      cwd: '/work',
      env: { [CUTROOM_TOKEN_ENV]: 'env-token' },
      startServer: (options) => {
        captured.push(options);
        return Promise.resolve();
      },
      writeErr,
    });
    expect(code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.baseUrl).toBe('http://127.0.0.1:4310');
    expect(captured[0]?.token).toBe('env-token');
  });

  it('sends no token header when the client has none', async () => {
    const { calls, fetchFn } = fakeFetch();
    const client = createServerModeClient({ baseUrl: 'http://server.test', fetchFn });
    await client.request({ method: 'GET', path: '/api/metrics' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });

  it('exports a schema type for test helpers', () => {
    const schema: z.ZodType = EnvelopeSchema;
    expect(schema).toBeDefined();
  });
});
