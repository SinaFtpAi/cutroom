import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FileAccountStore, createServerApp } from '@cutroom/server';

import { runCli } from '../src/index.js';
import type { CliIO } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
} from './support.js';

/** Temp directories created by these tests, removed after each one. */
const tempDirs: string[] = [];

/** Creates one temp directory and tracks it for cleanup. */
function tempDir(): string {
  const directory = makeTempDir('cutroom-user-serve-');
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    removeTempDir(directory);
  }
});

/**
 * Builds capture IO whose environment points the account store at one
 * file inside `directory`, so `cutroom user` and `cutroom serve --dev`
 * tests share the dev accounts the way the real commands do.
 *
 * @param directory - Fixture folder holding the accounts file.
 * @param extraEnv - Extra environment values winning over the defaults.
 * @returns The capture handle and the accounts file path.
 */
function accountsCapture(
  directory: string,
  extraEnv: Readonly<Record<string, string | undefined>> = {},
) {
  const accountsFile = join(directory, '.cutroom', 'accounts.json');
  const capture = captureCli({
    cwd: directory,
    env: { CUTROOM_ACCOUNTS_FILE: accountsFile, ...extraEnv },
  });
  return { capture, accountsFile };
}

describe('cutroom user (P9.03)', () => {
  it('adds a user from CUTROOM_USER_PASSWORD and lists it without the hash', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory, {
      CUTROOM_USER_PASSWORD: 'a-password-that-is-long-enough',
    });
    const addExit = await runCli(['user', 'add', 'nadia', '--json'], capture.io);
    expect(addExit).toBe(0);
    const addEnvelope = parseEnvelopeJson(capture.stdoutText());
    expect(resultRecord(addEnvelope)).toMatchObject({ name: 'nadia', role: 'viewer' });

    const listCapture = accountsCapture(directory).capture;
    const listExit = await runCli(['user', 'list', '--json'], listCapture.io);
    expect(listExit).toBe(0);
    const listEnvelope = parseEnvelopeJson(listCapture.stdoutText());
    const users = listEnvelope.result as { name: string }[];
    expect(users.map((user) => user.name)).toEqual(['nadia']);
    expect(listCapture.stdoutText()).not.toContain('argon2id');
    expect(listCapture.stdoutText()).not.toContain('a-password-that-is-long-enough');
  });

  it('refuses a duplicate user name with CR-E9508', async () => {
    const directory = tempDir();
    const env = { CUTROOM_USER_PASSWORD: 'a-password-that-is-long-enough' };
    await runCli(['user', 'add', 'nadia', '--json'], accountsCapture(directory, env).capture.io);
    const second = accountsCapture(directory, env).capture;
    const exit = await runCli(['user', 'add', 'nadia', '--json'], second.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(second.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9508');
  });

  it('refuses to add a user without CUTROOM_USER_PASSWORD', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory);
    const exit = await runCli(['user', 'add', 'nadia', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('CUTROOM_USER_PASSWORD');
  });

  it('changes a password, after which only the new one signs in', async () => {
    const directory = tempDir();
    const { accountsFile } = accountsCapture(directory);
    await runCli(
      ['user', 'add', 'nadia', '--json'],
      accountsCapture(directory, { CUTROOM_USER_PASSWORD: 'a-password-that-is-long-enough' })
        .capture.io,
    );
    const changeExit = await runCli(
      ['user', 'password', 'nadia', '--json'],
      accountsCapture(directory, { CUTROOM_USER_PASSWORD: 'a-brand-new-password-123456' }).capture
        .io,
    );
    expect(changeExit).toBe(0);

    const app = createServerApp({ store: new FileAccountStore(accountsFile) });
    try {
      const oldLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'nadia', password: 'a-password-that-is-long-enough' },
      });
      expect(oldLogin.statusCode).toBe(401);
      const newLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'nadia', password: 'a-brand-new-password-123456' },
      });
      expect(newLogin.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('reports an unknown user on password change as CR-E9507', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory, {
      CUTROOM_USER_PASSWORD: 'a-brand-new-password-123456',
    });
    const exit = await runCli(['user', 'password', 'ghost', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9507');
  });
});

describe('cutroom serve (P9.03)', () => {
  it('refuses to start without --dev or --config', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory);
    const exit = await runCli(['serve', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('--dev');
  });

  it('answers /api/health under --dev and stops on abort with code 130', async () => {
    const directory = tempDir();
    const accountsFile = join(directory, '.cutroom', 'accounts.json');
    const port = 43991;
    const controller = new AbortController();
    let stdout = '';
    const io: CliIO = {
      writeOut: (text: string): void => {
        stdout += text;
      },
      writeErr: (): void => {
        // The dev server itself is the system under test; keep stderr quiet.
      },
      cwd: directory,
      env: {
        CUTROOM_ACCOUNTS_FILE: accountsFile,
        CUTROOM_SERVE_PORT: String(port),
        CUTROOM_SERVE_HOST: '127.0.0.1',
      },
      signal: controller.signal,
    };
    const running = runCli(['serve', '--dev', '--json'], io);

    const healthUrl = `http://127.0.0.1:${String(port)}/api/health`;
    let healthBody = '';
    const deadline = Date.now() + 15_000;
    let lastError = 'never requested';
    while (Date.now() < deadline) {
      try {
        const response = await fetch(healthUrl);
        healthBody = await response.text();
        if (response.status === 200) {
          break;
        }
        lastError = `status ${String(response.status)}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
    // P9.10: the dev server wires no database, disk or backup probe, so
    // its health report is honestly degraded, never a bare ok.
    expect(healthBody, `health never answered (${lastError}); stdout so far: ${stdout}`).toContain(
      '"status":"degraded"',
    );
    expect(healthBody).toContain('"database":{"status":"not-configured"}');

    controller.abort();
    await expect(running).resolves.toBe(130);
  }, 30_000);
});
