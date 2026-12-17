import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FileAccountStore, createServerApp } from '@cutwright/server';

import { runCli } from '../src/index.js';
import type { CliIO } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
  writeTextFile,
} from './support.js';

/** Temp directories created by these tests, removed after each one. */
const tempDirs: string[] = [];

/** Creates one temp directory and tracks it for cleanup. */
function tempDir(): string {
  const directory = makeTempDir('cutwright-user-serve-');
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
 * file inside `directory`, so `cutwright user` and `cutwright serve --dev`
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
  const accountsFile = join(directory, '.cutwright', 'accounts.json');
  const capture = captureCli({
    cwd: directory,
    env: { CUTWRIGHT_ACCOUNTS_FILE: accountsFile, ...extraEnv },
  });
  return { capture, accountsFile };
}

describe('cutwright user (P9.03)', () => {
  it('adds a user from CUTWRIGHT_USER_PASSWORD and lists it without the hash', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory, {
      CUTWRIGHT_USER_PASSWORD: 'a-password-that-is-long-enough',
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

  it('keeps accounts in CUTWRIGHT_STATE_DIR when set, outside any release folder', async () => {
    const directory = tempDir();
    const stateDir = join(directory, 'state');
    const env = {
      CUTWRIGHT_STATE_DIR: stateDir,
      CUTWRIGHT_USER_PASSWORD: 'a-password-that-is-long-enough',
    };
    const add = captureCli({ cwd: directory, env });
    expect(await runCli(['user', 'add', 'nadia', '--json'], add.io)).toBe(0);
    // The store landed in the state directory, not under the cwd
    // release-style `.cutwright` folder (fix round).
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(stateDir, 'accounts.json'))).toBe(true);
    expect(existsSync(join(directory, '.cutwright', 'accounts.json'))).toBe(false);

    const list = captureCli({ cwd: directory, env: { CUTWRIGHT_STATE_DIR: stateDir } });
    expect(await runCli(['user', 'list', '--json'], list.io)).toBe(0);
    const users = parseEnvelopeJson(list.stdoutText()).result as { name: string }[];
    expect(users.map((user) => user.name)).toEqual(['nadia']);
  });

  it('refuses a duplicate user name with CR-E9508', async () => {
    const directory = tempDir();
    const env = { CUTWRIGHT_USER_PASSWORD: 'a-password-that-is-long-enough' };
    await runCli(['user', 'add', 'nadia', '--json'], accountsCapture(directory, env).capture.io);
    const second = accountsCapture(directory, env).capture;
    const exit = await runCli(['user', 'add', 'nadia', '--json'], second.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(second.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9508');
  });

  it('refuses to add a user without CUTWRIGHT_USER_PASSWORD', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory);
    const exit = await runCli(['user', 'add', 'nadia', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('CUTWRIGHT_USER_PASSWORD');
  });

  it('changes a password, after which only the new one signs in', async () => {
    const directory = tempDir();
    const { accountsFile } = accountsCapture(directory);
    await runCli(
      ['user', 'add', 'nadia', '--json'],
      accountsCapture(directory, { CUTWRIGHT_USER_PASSWORD: 'a-password-that-is-long-enough' })
        .capture.io,
    );
    const changeExit = await runCli(
      ['user', 'password', 'nadia', '--json'],
      accountsCapture(directory, { CUTWRIGHT_USER_PASSWORD: 'a-brand-new-password-123456' }).capture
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
      CUTWRIGHT_USER_PASSWORD: 'a-brand-new-password-123456',
    });
    const exit = await runCli(['user', 'password', 'ghost', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9507');
  });
});

/**
 * Writes one factory.yaml for a production `serve --config` run inside
 * `directory`: media and backup folders included, one fresh dump in
 * the backup directory so the backup probe can answer ok.
 *
 * @param directory - Fixture folder holding the config and its dirs.
 * @returns The config path and the folders it points at.
 */
function writeProdFactoryConfig(directory: string): {
  configPath: string;
  mediaDir: string;
  backupDir: string;
} {
  const mediaDir = join(directory, 'media');
  const backupDir = join(directory, 'backups');
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date()
    .toISOString()
    .replaceAll(/[-:]/gu, '')
    .replace(/\.\d+Z$/u, 'Z');
  writeTextFile(join(backupDir, `db-${stamp}.dump`), 'fresh-dump');
  const configPath = join(directory, 'factory.yaml');
  writeTextFile(
    configPath,
    [
      'version: 1',
      'database:',
      '  url_env: CUTWRIGHT_TEST_DATABASE_URL',
      '  pool_size: 3',
      `media_root: ${mediaDir}`,
      'disk_reserve_gb: 0',
      'backup:',
      '  mode: pg_dump',
      `  dir: ${backupDir}`,
      'pools: {heavy: {slots: 2}, render: {slots: 6}, light: {slots: 8}, agent: {slots: 4}}',
      '',
    ].join('\n'),
  );
  return { configPath, mediaDir, backupDir };
}

describe('cutwright serve (P9.03)', () => {
  it('refuses conflicting serve mode flags', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory);
    const exit = await runCli(
      ['serve', '--local', '--config', join(directory, 'factory.yaml'), '--json'],
      capture.io,
    );
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.message).toContain('--local');
  });

  it('serves local mode by default, answers API requests without login and persists under .cutwright/local across a restart', async () => {
    const directory = tempDir();
    const port = 43993;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    /**
     * Starts one local server run against this test folder and port.
     *
     * @param args - CLI arguments after the binary.
     * @returns Its abort controller, run promise and captured stdout getter.
     */
    const startServe = (args: readonly string[]) => {
      const controller = new AbortController();
      let stdout = '';
      const io: CliIO = {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => {
          // The server itself is the system under test.
        },
        cwd: directory,
        env: {
          CUTWRIGHT_SERVE_PORT: String(port),
          CUTWRIGHT_SERVE_HOST: '127.0.0.1',
        },
        signal: controller.signal,
      };
      return {
        controller,
        running: runCli([...args], io),
        stdout: (): string => stdout,
      };
    };

    /**
     * Waits until the local server health route answers 200.
     *
     * @param stdout - Reads captured stdout for diagnostics.
     */
    const waitForHealth = async (stdout: () => string): Promise<void> => {
      const deadline = Date.now() + 15_000;
      let lastError = 'never requested';
      while (Date.now() < deadline) {
        try {
          const response = await fetch(`${baseUrl}/api/health`);
          if (response.status === 200) {
            return;
          }
          lastError = `status ${String(response.status)}`;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      }
      throw new Error(`health never answered (${lastError}); stdout so far: ${stdout()}`);
    };

    // No flags, no factory.yaml and no database URL: fresh install local default.
    let projectId = '';
    let editId = '';
    const first = startServe(['serve', '--json']);
    try {
      await waitForHealth(first.stdout);
      const projectResponse = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'CLI local series' }),
      });
      expect(projectResponse.status).toBe(200);
      const projectBody = (await projectResponse.json()) as {
        result: { id: string };
      };
      projectId = projectBody.result.id;
      expect(projectId).not.toBe('');

      const editResponse = await fetch(`${baseUrl}/api/edits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, title: 'CLI local reel' }),
      });
      expect(editResponse.status).toBe(200);
      const editBody = (await editResponse.json()) as { result: { id: string } };
      editId = editBody.result.id;

      const projectsFile = join(directory, '.cutwright', 'local', 'projects.json');
      expect(readFileSync(projectsFile, 'utf8')).toContain('CLI local series');
      expect(readFileSync(projectsFile, 'utf8')).toContain(editId);
    } finally {
      first.controller.abort();
      await expect(first.running).resolves.toBe(130);
    }

    const second = startServe(['serve', '--local', '--json']);
    try {
      await waitForHealth(second.stdout);
      const projectsResponse = await fetch(`${baseUrl}/api/projects`);
      expect(projectsResponse.status).toBe(200);
      const projectsBody = (await projectsResponse.json()) as {
        result: { projects: { id: string; name: string }[] };
      };
      expect(projectsBody.result.projects).toContainEqual(
        expect.objectContaining({ id: projectId, name: 'CLI local series' }),
      );

      const editsResponse = await fetch(`${baseUrl}/api/edits`);
      expect(editsResponse.status).toBe(200);
      const editsBody = (await editsResponse.json()) as {
        result: { edits: { id: string; title: string }[] };
      };
      expect(editsBody.result.edits).toContainEqual(
        expect.objectContaining({ id: editId, title: 'CLI local reel' }),
      );
    } finally {
      second.controller.abort();
      await expect(second.running).resolves.toBe(130);
    }
  }, 45_000);

  it('answers /api/health under --dev and stops on abort with code 130', async () => {
    const directory = tempDir();
    const accountsFile = join(directory, '.cutwright', 'accounts.json');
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
        CUTWRIGHT_ACCOUNTS_FILE: accountsFile,
        CUTWRIGHT_SERVE_PORT: String(port),
        CUTWRIGHT_SERVE_HOST: '127.0.0.1',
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
    // Server auth pipeline still rejects an unauthenticated API request.
    const devProjects = await fetch(`http://127.0.0.1:${String(port)}/api/projects`);
    expect(devProjects.status).toBe(401);

    controller.abort();
    await expect(running).resolves.toBe(130);
  }, 30_000);

  it('refuses production serving when the config file is missing', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory);
    const exit = await runCli(
      ['serve', '--config', join(directory, 'no-such-factory.yaml'), '--json'],
      capture.io,
    );
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.hint).toContain('--config');
  });

  it('refuses server mode when --server has no factory.yaml to read', async () => {
    const directory = tempDir();
    const { capture } = accountsCapture(directory);
    const exit = await runCli(['serve', '--server', '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.message).toContain('factory.yaml');
  });

  it('refuses production serving when factory.yaml has no media_root', async () => {
    const directory = tempDir();
    const configPath = join(directory, 'factory.yaml');
    writeTextFile(
      configPath,
      ['version: 1', 'database:', '  url_env: CUTWRIGHT_TEST_DATABASE_URL', ''].join('\n'),
    );
    const capture = captureCli({
      cwd: directory,
      env: { CUTWRIGHT_TEST_DATABASE_URL: 'postgres://127.0.0.1:1/cutwright' },
    });
    const exit = await runCli(['serve', '--config', configPath, '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    expect(envelope.findings[0]?.message).toContain('media_root');
  });

  it('refuses production serving when the named database env var is unset', async () => {
    const directory = tempDir();
    const { configPath } = writeProdFactoryConfig(directory);
    const capture = captureCli({ cwd: directory, env: {} });
    const exit = await runCli(['serve', '--config', configPath, '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    expect(envelope.findings[0]?.code).toBe('CR-E9505');
    // The env var is named, its (absent) value never printed.
    expect(envelope.findings[0]?.message).toContain('CUTWRIGHT_TEST_DATABASE_URL');
  });

  it('refuses production serving when an advertised factory config key has an invalid value', async () => {
    const baseConfig = [
      'version: 1',
      'database:',
      '  url_env: CUTWRIGHT_TEST_DATABASE_URL',
      '  listen: direct',
      'instance: {name: demo, language: en, theme: default}',
      'slice:',
      '  day: {cpu: 8, memory_gb: 16}',
      '  night: {cpu: 16, memory_gb: 32, from: "23:00", to: "07:00"}',
      'pressure: {cpu_some_avg10: 40, memory_some_avg10: 10, io_some_avg10: 30}',
      'export: {dir: /srv/cutwright/export, git_mirror: null}',
      'backup:',
      '  mode: pg_dump',
      '  retention_days: 14',
      'media_root: /srv/cutwright/media',
      '',
    ];
    const cases: { name: string; replace: [string, string]; expected: string }[] = [
      { name: 'version', replace: ['version: 1', 'version: 2'], expected: 'version' },
      {
        name: 'instance',
        replace: [
          'instance: {name: demo, language: en, theme: default}',
          'instance: {name: demo, language: en, theme: 7}',
        ],
        expected: 'instance.theme',
      },
      {
        name: 'database.listen',
        replace: ['  listen: direct', '  listen: socket'],
        expected: 'database.listen',
      },
      {
        name: 'slice memory',
        replace: ['  day: {cpu: 8, memory_gb: 16}', '  day: {cpu: 8, memory_gb: 0}'],
        expected: 'slice.day.memory_gb',
      },
      {
        name: 'pressure',
        replace: [
          'pressure: {cpu_some_avg10: 40, memory_some_avg10: 10, io_some_avg10: 30}',
          'pressure: {cpu_some_avg10: -1, memory_some_avg10: 10, io_some_avg10: 30}',
        ],
        expected: 'pressure.cpu_some_avg10',
      },
      {
        name: 'export',
        replace: [
          'export: {dir: /srv/cutwright/export, git_mirror: null}',
          'export: {dir: /srv/cutwright/export, git_mirror: 7}',
        ],
        expected: 'export.git_mirror',
      },
      {
        name: 'retention',
        replace: ['  retention_days: 14', '  retention_days: 0'],
        expected: 'backup.retention_days',
      },
    ];
    for (const testCase of cases) {
      const directory = tempDir();
      const configPath = join(directory, 'factory.yaml');
      const text = baseConfig.join('\n').replace(testCase.replace[0], testCase.replace[1]);
      writeTextFile(configPath, text);
      const capture = captureCli({
        cwd: directory,
        env: { CUTWRIGHT_TEST_DATABASE_URL: 'postgres://127.0.0.1:1/cutwright' },
      });
      const exit = await runCli(['serve', '--config', configPath, '--json'], capture.io);
      expect(exit, testCase.name).toBe(1);
      const envelope = parseEnvelopeJson(capture.stdoutText());
      expect(envelope.findings[0]?.code, testCase.name).toBe('CR-E9505');
      expect(envelope.findings[0]?.message, testCase.name).toContain(testCase.expected);
    }
  });

  it('serves production health from factory.yaml: pools, disk reserve and backup probe are real', async () => {
    const directory = tempDir();
    const accountsFile = join(directory, '.cutwright', 'accounts.json');
    const { configPath } = writeProdFactoryConfig(directory);
    const port = 43992;
    const controller = new AbortController();
    let stdout = '';
    const io: CliIO = {
      writeOut: (text: string): void => {
        stdout += text;
      },
      writeErr: (): void => {
        // The production server itself is the system under test.
      },
      cwd: directory,
      env: {
        CUTWRIGHT_ACCOUNTS_FILE: accountsFile,
        CUTWRIGHT_SERVE_PORT: String(port),
        CUTWRIGHT_SERVE_HOST: '127.0.0.1',
        // Closed port: the database probe must answer down, fast, and
        // the connection secret must never reach the health body.
        CUTWRIGHT_TEST_DATABASE_URL: 'postgres://cutwright:test-password@127.0.0.1:1/cutwright',
      },
      signal: controller.signal,
    };
    const running = runCli(['serve', '--config', configPath, '--json'], io);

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
    expect(healthBody, `health never answered (${lastError}); stdout so far: ${stdout}`).not.toBe(
      '',
    );
    const envelope = JSON.parse(healthBody) as {
      result: {
        status: string;
        database: { status: string; poolSize?: number };
        pools: { pool: string; slots: number }[];
        disk: { status: string; freeBytes?: number; reserveBytes?: number };
        lastBackup: { status: string; lastBackupAt: string | null };
      };
    };
    // No database on the closed port: the probe rejects, so the section
    // reads down (poolSize only rides a resolved ok answer).
    expect(envelope.result.database).toEqual({ status: 'down' });
    expect(envelope.result.status).toBe('degraded');
    // Real probes from factory.yaml: configured slots, measured disk
    // against the zero reserve, and the fresh dump in backup.dir.
    expect(envelope.result.pools).toEqual([
      { pool: 'agent', slots: 4 },
      { pool: 'heavy', slots: 2 },
      { pool: 'light', slots: 8 },
      { pool: 'render', slots: 6 },
    ]);
    expect(envelope.result.disk.status).toBe('ok');
    expect(envelope.result.disk.reserveBytes).toBe(0);
    expect(envelope.result.disk.freeBytes).toBeGreaterThan(0);
    expect(envelope.result.lastBackup.status).toBe('ok');
    expect(envelope.result.lastBackup.lastBackupAt).not.toBeNull();
    expect(healthBody).not.toContain('test-password');
    const projectsResponse = await fetch(`http://127.0.0.1:${String(port)}/api/projects`);
    expect(projectsResponse.status).toBe(401);

    controller.abort();
    await expect(running).resolves.toBe(130);
  }, 30_000);
});
