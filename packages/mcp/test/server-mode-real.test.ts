import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, describe, expect, it } from 'vitest';

import type { CommandEnvelope } from '../src/runner.js';
import { createServerModeMcpServer } from '../src/server-mode/index.js';

/**
 * Real-server integration test for the server-mode role gate (fix
 * round P10.12): the fake-fetch suite in `server-mode.test.ts` cannot
 * prove what a documented token may actually do, because it never
 * talks to the factory server. This suite spawns the real dev server
 * (`cutwright serve --dev`, the documented path in
 * `docs/claude-code.md`), creates the documented viewer account
 * through the real CLI, promotes a second account the documented
 * dev way, signs both in over HTTP, and drives the server-mode MCP
 * tools over real HTTP with each session token.
 *
 * The pinned behaviour is the role gate `docs/claude-code.md` now
 * states: `metrics` and `note_add` need operator or above
 * (`packages/server/src/routes/route-table.ts`), so the viewer
 * account `cutwright user add` creates is refused with `CR-E9502`,
 * while the promoted operator passes both gates. Passing the gate
 * is asserted, not handler success: the metrics and notes handlers
 * are not built yet in this codebase and answer the not-implemented
 * finding (`CR-E0001`) after the gate, so an operator result must
 * carry no `CR-E9502` finding. When those handlers land, the same
 * assertions keep passing with successful results.
 */

/** Repository root, three levels above `packages/mcp/test`. */
const repoRoot = new URL('../../../', import.meta.url).pathname;

/** The real CLI binary the dev server and account commands run through. */
const CLI_BIN = join(repoRoot, 'packages', 'cli', 'bin', 'cutwright');

/** Password both spawned-CLI accounts are created with; never printed. */
const ACCOUNT_PASSWORD = 'real-server-test-password';

/** Scratch folders created by this suite, removed after it. */
const scratchDirs: string[] = [];

/**
 * Runs the real CLI binary to completion and captures its output.
 *
 * @param args - CLI arguments after the binary name.
 * @param env - Extra environment values, such as the accounts file.
 * @returns The exit code and captured stdout and stderr text.
 */
async function runCliBin(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(CLI_BIN, [...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectRun);
    child.on('close', (code: number | null) => {
      resolveRun({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Picks one free loopback port by binding port 0 and releasing it, so
 * the spawned dev server gets a port no other test worker holds.
 *
 * @returns A currently free TCP port on 127.0.0.1.
 */
async function freePort(): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : -1;
      probe.close(() => {
        resolvePort(port);
      });
    });
  });
}

/**
 * Signs one account in over real HTTP and returns the session token
 * from the `cutwright_session` cookie, which is the same bearer
 * credential the MCP server-mode token carries (`docs/claude-code.md`
 * section 3). The token itself is never printed by this test.
 *
 * @param baseUrl - Dev server base URL.
 * @param name - Sign-in name of the account.
 * @returns The session token value from the sign-in cookie.
 */
async function loginToken(baseUrl: string, name: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, password: ACCOUNT_PASSWORD }),
  });
  expect(response.status, `sign-in for ${name}`).toBe(200);
  const setCookie = response.headers.get('set-cookie') ?? '';
  const cookiePair = setCookie.split(';')[0] ?? '';
  const [cookieName, ...cookieValueParts] = cookiePair.split('=');
  expect(cookieName).toBe('cutwright_session');
  const token = cookieValueParts.join('=');
  expect(token.length).toBeGreaterThan(0);
  return token;
}

/**
 * Connects an SDK client to a server-mode MCP server bound to the
 * real dev server at `baseUrl` with one session token.
 *
 * @param baseUrl - Dev server base URL.
 * @param token - Session token for the account under test.
 * @returns The connected client and a closer.
 */
async function connectServerModeClient(
  baseUrl: string,
  token: string,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServerModeMcpServer({ baseUrl, token });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'real-server-test-client', version: '0.0.0' });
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

/**
 * Finding codes of one tool result envelope, in order.
 *
 * @param result - Raw SDK tool result.
 * @returns The envelope finding codes.
 */
function findingCodesOf(result: Awaited<ReturnType<Client['callTool']>>): string[] {
  return envelopeOf(result).findings.map((item) => item.code);
}

/**
 * Waits a fixed delay while the spawned dev server starts.
 *
 * @param milliseconds - How long to wait.
 * @returns A promise resolving after the delay.
 */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

afterAll(() => {
  for (const directory of scratchDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('server-mode tools against a real serve --dev server', () => {
  it('refuses metrics and note_add for the viewer user add creates, and passes both gates for a promoted operator', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-server-mode-real-'));
    scratchDirs.push(scratchDir);
    const accountsFile = join(scratchDir, '.cutwright', 'accounts.json');
    const accountEnv = {
      CUTWRIGHT_ACCOUNTS_FILE: accountsFile,
      CUTWRIGHT_USER_PASSWORD: ACCOUNT_PASSWORD,
    };

    // The documented account path: `cutwright user add` creates viewer
    // accounts only, whatever name is passed.
    for (const name of ['viewer1', 'operator1']) {
      const added = await runCliBin(['user', 'add', name, '--json'], accountEnv);
      expect(added.code, `user add ${name}: ${added.stderr}`).toBe(0);
      const envelope = JSON.parse(added.stdout) as {
        result: { name: string; role: string };
      };
      expect(envelope.result).toMatchObject({ name, role: 'viewer' });
    }

    // The documented dev promotion: while no server runs, set the
    // account's role to operator in the accounts file the CLI wrote.
    const stored = JSON.parse(readFileSync(accountsFile, 'utf8')) as {
      users: { name: string; role: string }[];
    };
    for (const user of stored.users) {
      if (user.name === 'operator1') {
        user.role = 'operator';
      }
    }
    writeFileSync(accountsFile, `${JSON.stringify(stored, null, 2)}\n`, 'utf8');

    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    const baseUrl = `http://127.0.0.1:${String(port)}`;
    const serverChild = spawn(CLI_BIN, ['serve', '--dev'], {
      cwd: scratchDir,
      env: {
        ...process.env,
        CUTWRIGHT_ACCOUNTS_FILE: accountsFile,
        CUTWRIGHT_SERVE_PORT: String(port),
        CUTWRIGHT_SERVE_HOST: '127.0.0.1',
      },
    });
    let serverOutput = '';
    serverChild.stdout.setEncoding('utf8');
    serverChild.stderr.setEncoding('utf8');
    serverChild.stdout.on('data', (chunk: string) => {
      serverOutput += chunk;
    });
    serverChild.stderr.on('data', (chunk: string) => {
      serverOutput += chunk;
    });

    const closers: (() => Promise<void>)[] = [];
    try {
      // Wait for the real server to answer before calling tools.
      const deadline = Date.now() + 60_000;
      let healthy = false;
      while (Date.now() < deadline) {
        if (serverChild.exitCode !== null) {
          break;
        }
        try {
          const health = await fetch(`${baseUrl}/api/health`);
          if (health.status === 200) {
            healthy = true;
            break;
          }
        } catch {
          // Not listening yet; the deadline below reports the output.
        }
        await delay(200);
      }
      expect(healthy, `dev server never answered; output so far: ${serverOutput}`).toBe(true);

      const viewerToken = await loginToken(baseUrl, 'viewer1');
      const operatorToken = await loginToken(baseUrl, 'operator1');

      // The forgot-to-document case: with the viewer token the docs
      // used to hand out, metrics and note_add are refused (403,
      // CR-E9502) before any handler runs.
      const viewer = await connectServerModeClient(baseUrl, viewerToken);
      closers.push(viewer.close);
      const viewerMetrics = await viewer.client.callTool({ name: 'metrics', arguments: {} });
      expect(findingCodesOf(viewerMetrics)).toEqual(['CR-E9502']);
      const viewerNote = await viewer.client.callTool({
        name: 'note_add',
        arguments: {
          stationId: 'station-1',
          scope: 'station',
          text: 'A real-server integration note.',
        },
      });
      expect(findingCodesOf(viewerNote)).toEqual(['CR-E9502']);

      // A viewer-level read passes the viewer gate: the refusal
      // above is specific to the two operator routes, not a dead
      // token. The notes handler is not built yet, so the result
      // carries its not-implemented finding, never CR-E9502.
      const viewerNotes = await viewer.client.callTool({
        name: 'notes_list',
        arguments: { stationId: 'station-1' },
      });
      expect(findingCodesOf(viewerNotes)).not.toContain('CR-E9502');

      // The promoted operator passes both operator gates. Neither
      // result may carry the forbidden finding; handler success is
      // not asserted because those handlers are stubs today.
      const operator = await connectServerModeClient(baseUrl, operatorToken);
      closers.push(operator.close);
      const operatorMetrics = await operator.client.callTool({ name: 'metrics', arguments: {} });
      expect(findingCodesOf(operatorMetrics)).not.toContain('CR-E9502');
      const operatorNote = await operator.client.callTool({
        name: 'note_add',
        arguments: {
          stationId: 'station-1',
          scope: 'station',
          text: 'A real-server integration note.',
        },
      });
      expect(findingCodesOf(operatorNote)).not.toContain('CR-E9502');
    } finally {
      for (const close of closers.splice(0)) {
        await close();
      }
      // Stop the spawned server by its exact pid, escalating once.
      if (serverChild.exitCode === null) {
        serverChild.kill('SIGTERM');
        const exited = await Promise.race([
          new Promise<boolean>((resolveExit) => {
            serverChild.once('exit', () => {
              resolveExit(true);
            });
          }),
          delay(5000).then(() => false),
        ]);
        if (!exited) {
          serverChild.kill('SIGKILL');
        }
      }
    }
  }, 180_000);
});
