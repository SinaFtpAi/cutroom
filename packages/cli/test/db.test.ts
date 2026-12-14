import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  writeTextFile,
} from './support.js';

/** Temp directories created by these tests, removed after each one. */
const tempDirs: string[] = [];

/** Creates one temp directory and tracks it for cleanup. */
function tempDir(): string {
  const directory = makeTempDir('cutroom-db-');
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    removeTempDir(directory);
  }
});

describe('cutroom db (P9.10 fix round)', () => {
  it('registers db migrate and db status and refuses without the migrator env var', async () => {
    const directory = tempDir();
    // No CUTROOM_MIGRATOR_URL and no CUTROOM_DATABASE_URL: both db
    // commands must answer a named-env-var finding, proving the CLI
    // the installer calls (`db migrate`) and the runbook verifies
    // with (`db status`) actually exists.
    const migrate = captureCli({ cwd: directory, env: {} });
    const migrateExit = await runCli(['db', 'migrate', '--json'], migrate.io);
    expect(migrateExit).toBe(1);
    const migrateEnvelope = parseEnvelopeJson(migrate.stdoutText());
    expect(migrateEnvelope.command).toBe('db migrate');
    expect(migrateEnvelope.findings[0]?.code).toBe('CR-E9505');
    expect(migrateEnvelope.findings[0]?.hint).toContain('CUTROOM_MIGRATOR_URL');
    expect(migrateEnvelope.findings[0]?.hint).toContain('migrator');

    const status = captureCli({ cwd: directory, env: {} });
    const statusExit = await runCli(['db', 'status', '--json'], status.io);
    expect(statusExit).toBe(1);
    const statusEnvelope = parseEnvelopeJson(status.stdoutText());
    expect(statusEnvelope.command).toBe('db status');
    expect(statusEnvelope.findings[0]?.code).toBe('CR-E9505');
  });

  it('reads the env var names from --config and refuses a missing config file', async () => {
    const directory = tempDir();
    const missing = captureCli({ cwd: directory, env: { CUTROOM_MIGRATOR_URL: 'unused' } });
    const missingExit = await runCli(
      ['db', 'migrate', '--config', join(directory, 'nope.yaml'), '--json'],
      missing.io,
    );
    expect(missingExit).toBe(1);
    expect(parseEnvelopeJson(missing.stdoutText()).findings[0]?.message).toContain('nope.yaml');

    // A config naming a custom migrator env var: the refusal names
    // that var, proving the config (not the default) was read.
    const configPath = join(directory, 'factory.yaml');
    writeTextFile(
      configPath,
      [
        'database:',
        '  url_env: CUTROOM_DATABASE_URL',
        '  migrator_url_env: CUTROOM_MIGRATE_URL',
        '',
      ].join('\n'),
    );
    const custom = captureCli({ cwd: directory, env: {} });
    const customExit = await runCli(['db', 'migrate', '--config', configPath, '--json'], custom.io);
    expect(customExit).toBe(1);
    expect(parseEnvelopeJson(custom.stdoutText()).findings[0]?.hint).toContain(
      'CUTROOM_MIGRATE_URL',
    );
  });
});
