import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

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
  const directory = makeTempDir('cutwright-db-');
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    removeTempDir(directory);
  }
});

describe('cutwright db (P9.10 fix round)', () => {
  it('registers db migrate and db status and refuses without the migrator env var', async () => {
    const directory = tempDir();
    // No CUTWRIGHT_MIGRATOR_URL and no CUTWRIGHT_DATABASE_URL: both db
    // commands must answer a named-env-var finding, proving the CLI
    // the installer calls (`db migrate`) and the runbook verifies
    // with (`db status`) actually exists.
    const migrate = captureCli({ cwd: directory, env: {} });
    const migrateExit = await runCli(['db', 'migrate', '--json'], migrate.io);
    expect(migrateExit).toBe(1);
    const migrateEnvelope = parseEnvelopeJson(migrate.stdoutText());
    expect(migrateEnvelope.command).toBe('db migrate');
    expect(migrateEnvelope.findings[0]?.code).toBe('CR-E9505');
    expect(migrateEnvelope.findings[0]?.hint).toContain('CUTWRIGHT_MIGRATOR_URL');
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
    const missing = captureCli({ cwd: directory, env: { CUTWRIGHT_MIGRATOR_URL: 'unused' } });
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
        '  url_env: CUTWRIGHT_DATABASE_URL',
        '  migrator_url_env: CUTWRIGHT_MIGRATE_URL',
        '',
      ].join('\n'),
    );
    const custom = captureCli({ cwd: directory, env: {} });
    const customExit = await runCli(['db', 'migrate', '--config', configPath, '--json'], custom.io);
    expect(customExit).toBe(1);
    expect(parseEnvelopeJson(custom.stdoutText()).findings[0]?.hint).toContain(
      'CUTWRIGHT_MIGRATE_URL',
    );
  });

  it('accepts --dry-run on db migrate and db status instead of rejecting the frozen flag', async () => {
    const directory = tempDir();
    for (const args of [
      ['db', 'migrate', '--dry-run', '--json'],
      ['db', 'status', '--dry-run', '--json'],
    ]) {
      const capture = captureCli({ cwd: directory, env: {} });
      const exit = await runCli(args, capture.io);
      const envelope = parseEnvelopeJson(capture.stdoutText());
      // The flag parses; the refusal is the missing env var, not a
      // usage error from commander.
      expect(exit).toBe(1);
      expect(envelope.findings[0]?.code).toBe('CR-E9505');
    }
  });
});

const databaseUrl = process.env.CUTWRIGHT_TEST_DATABASE_URL;

describe.skipIf(databaseUrl === undefined)(
  'cutwright db --dry-run on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
  () => {
    it('reports pending migrations and applies nothing, and status stays read-only', async () => {
      const baseUrl = databaseUrl ?? '';
      const schema = `test_${randomBytes(6).toString('hex')}`;
      const admin = new pg.Client({ connectionString: baseUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const migrationUrl = new URL(baseUrl);
      migrationUrl.searchParams.set('options', `-c search_path=${schema}`);
      try {
        const directory = tempDir();
        const migrateCapture = captureCli({
          cwd: directory,
          env: { CUTWRIGHT_MIGRATOR_URL: migrationUrl.toString() },
        });
        const migrateExit = await runCli(
          ['db', 'migrate', '--dry-run', '--json'],
          migrateCapture.io,
        );
        expect(migrateExit).toBe(0);
        const migrateEnvelope = parseEnvelopeJson(migrateCapture.stdoutText());
        expect(migrateEnvelope.command).toBe('db migrate');
        expect(resultRecord(migrateEnvelope)).toMatchObject({
          dryRun: true,
          applied: [],
          skipped: 0,
          pending: [1, 2, 3],
        });
        expect(migrateEnvelope.findings).toEqual([]);
        const tablesAfterMigrationDryRun = await admin.query<{ table_name: string }>(
          'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
          [schema],
        );
        expect(tablesAfterMigrationDryRun.rows).toEqual([]);

        const statusCapture = captureCli({
          cwd: directory,
          env: { CUTWRIGHT_DATABASE_URL: migrationUrl.toString() },
        });
        const statusExit = await runCli(['db', 'status', '--dry-run', '--json'], statusCapture.io);
        expect(statusExit).toBe(1);
        const statusEnvelope = parseEnvelopeJson(statusCapture.stdoutText());
        expect(statusEnvelope.command).toBe('db status');
        expect(resultRecord(statusEnvelope)).toMatchObject({
          applied: [],
          pending: [1, 2, 3],
          ok: false,
          dryRun: true,
        });
        expect(statusEnvelope.findings[0]?.code).toBe('CR-E9505');
        const tablesAfterStatus = await admin.query<{ table_name: string }>(
          'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
          [schema],
        );
        expect(tablesAfterStatus.rows).toEqual([]);
      } finally {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.end();
      }
    });
  },
);
