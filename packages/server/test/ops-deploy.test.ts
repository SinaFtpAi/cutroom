import { execFile } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** Repo root: this file lives in packages/server/test. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The deploy folder under test (task P9.10). */
const DEPLOY_DIR = join(REPO_ROOT, 'deploy');
/** A database URL credential the scripts must never print (checked by name only). */
const SECRET_SENTINEL = 'cutroom-test-secret-value-must-never-print';

interface ScriptRun {
  exitCode: number;
  output: string;
}

/**
 * Runs one deploy script with bash and captures combined output and the
 * exit code without rejecting on a non-zero exit, so usage-error cases
 * can assert on both.
 */
async function runScript(
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<ScriptRun> {
  return await new Promise((resolvePromise) => {
    execFile(
      'bash',
      args,
      { cwd: REPO_ROOT, env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        const code =
          error !== null && typeof error === 'object' && 'code' in error ? Number(error.code) : 0;
        resolvePromise({ exitCode: code, output: `${stdout}\n${stderr}` });
      },
    );
  });
}

/** Writes a factory.yaml copy with the block style install.sh reads. */
async function writeFactoryConfig(
  directory: string,
  overrides: { night: string; backupMode: string },
): Promise<string> {
  const configPath = join(directory, 'factory.yaml');
  const contents = [
    'version: 1',
    'database:',
    '  url_env: CUTROOM_DATABASE_URL',
    '  migrator_url_env: CUTROOM_MIGRATOR_URL',
    '  pool_size: 8',
    'slice:',
    '  day:',
    '    cpu: 8',
    '    memory_gb: 16',
    `  night: ${overrides.night}`,
    'backup:',
    `  mode: ${overrides.backupMode}`,
    `  dir: ${join(directory, 'backups')}`,
    '  retention_days: 14',
    `media_root: ${join(directory, 'media')}`,
    '',
  ].join('\n');
  await writeFile(configPath, contents);
  return configPath;
}

/**
 * Writes one fake `pg_dump` executable into a temp bin directory, so a
 * real-mode backup run can prove where the connection went (and that a
 * failed dump leaves no backup) without a live PostgreSQL.
 */
async function writeFakePgDump(directory: string, body: string): Promise<string> {
  const binDir = join(directory, 'bin');
  await mkdir(binDir, { recursive: true });
  const pgDumpPath = join(binDir, 'pg_dump');
  await writeFile(pgDumpPath, `#!/usr/bin/env bash\n${body}\n`);
  await chmod(pgDumpPath, 0o755);
  return binDir;
}

/** The `--file=` argument one fake pg_dump body extracts from its argv. */
const FAKE_PG_DUMP_FILE_ARG =
  'for arg in "$@"; do case "$arg" in --file=*) file=${arg#--file=};; esac; done';

describe('deploy/install.sh dry runs', () => {
  it('prints every step, sizes the slice from factory.yaml, creates nothing, and migrates only on request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-install-'));
    const configPath = await writeFactoryConfig(directory, {
      night: '\n    cpu: 16\n    memory_gb: 32\n    from: "23:00"\n    to: "07:00"',
      backupMode: 'pg_dump',
    });
    const prefix = join(directory, 'srv-cutroom');

    const withoutMigrate = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--config',
      configPath,
      '--prefix',
      prefix,
    ]);
    expect(withoutMigrate.exitCode).toBe(0);
    // Slice sizing: 8 CPUs is an 800 percent quota, 16 GB memory full stop.
    expect(withoutMigrate.output).toContain('CPUQuota=800%');
    expect(withoutMigrate.output).toContain('MemoryMax=16G');
    expect(withoutMigrate.output).toContain('CPUQuota=1600%');
    expect(withoutMigrate.output).toContain('MemoryMax=32G');
    // Release handling, unit installation and the day and night timers.
    expect(withoutMigrate.output).toMatch(/app\/current/);
    expect(withoutMigrate.output).toContain('cutroom.slice');
    // The root-run installer must hand the layout directories to the
    // cutroom user, or every User=cutroom service is denied writes.
    expect(withoutMigrate.output).toContain('chown cutroom:cutroom');
    expect(withoutMigrate.output).toMatch(/chown cutroom:cutroom .*media/);
    expect(withoutMigrate.output).toMatch(/chown cutroom:cutroom .*backups/);
    expect(withoutMigrate.output).toContain('cutroom-serve.service');
    expect(withoutMigrate.output).toContain('cutroom-worker@.service');
    expect(withoutMigrate.output).toContain('cutroom-backup.timer');
    expect(withoutMigrate.output).toContain('OnCalendar=*-*-* 23:00:00');
    expect(withoutMigrate.output).toContain('OnCalendar=*-*-* 07:00:00');
    expect(withoutMigrate.output).toContain('systemctl daemon-reload');
    // No migration without the flag, and the dry run wrote nothing.
    expect(withoutMigrate.output).not.toContain('cutroom db migrate');
    expect(withoutMigrate.output).toMatch(/skip.*migration/i);
    await expect(access(prefix)).rejects.toThrow();

    const withMigrate = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--migrate',
      '--config',
      configPath,
      '--prefix',
      prefix,
    ]);
    expect(withMigrate.exitCode).toBe(0);
    expect(withMigrate.output.match(/cutroom db migrate/g)).toHaveLength(1);
    await expect(access(prefix)).rejects.toThrow();
  });

  it('skips the night timers when factory.yaml sets night to null', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-install-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'pg_dump',
    });
    const run = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--config',
      configPath,
      '--prefix',
      join(directory, 'srv-cutroom'),
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain('CPUQuota=800%');
    expect(run.output).toMatch(/no night size/i);
    expect(run.output).not.toContain('OnCalendar=*-*-* 23:00:00');
    expect(run.output).not.toContain('cutroom db migrate');
  });

  it('fails loudly on a non-numeric slice cpu instead of rendering CPUQuota=0%', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-install-'));
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'slice:',
        '  day:',
        '    cpu: abc',
        '    memory_gb: 16',
        '  night: null',
        '',
      ].join('\n'),
    );
    const run = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--config',
      configPath,
      '--prefix',
      join(directory, 'srv-cutroom'),
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/slice\.day\.cpu/);
    expect(run.output).not.toContain('CPUQuota=0%');
  });

  it('fails loudly on a partial night block, with or without its window', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-install-'));
    const sizeWithoutWindow = join(directory, 'size-only.yaml');
    await writeFile(
      sizeWithoutWindow,
      [
        'version: 1',
        'slice:',
        '  day:',
        '    cpu: 8',
        '    memory_gb: 16',
        '  night:',
        '    cpu: 16',
        '    memory_gb: 32',
        '',
      ].join('\n'),
    );
    const sizeRun = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--config',
      sizeWithoutWindow,
      '--prefix',
      join(directory, 'srv-cutroom'),
    ]);
    expect(sizeRun.exitCode).toBe(1);
    expect(sizeRun.output).toMatch(/slice\.night/);

    const windowWithoutSize = join(directory, 'window-only.yaml');
    await writeFile(
      windowWithoutSize,
      [
        'version: 1',
        'slice:',
        '  day:',
        '    cpu: 8',
        '    memory_gb: 16',
        '  night:',
        '    from: "23:00"',
        '    to: "07:00"',
        '',
      ].join('\n'),
    );
    const windowRun = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--config',
      windowWithoutSize,
      '--prefix',
      join(directory, 'srv-cutroom'),
    ]);
    expect(windowRun.exitCode).toBe(1);
    expect(windowRun.output).toMatch(/slice\.night/);
  });

  it('fails loudly on a malformed night time', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-install-'));
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'slice:',
        '  day:',
        '    cpu: 8',
        '    memory_gb: 16',
        '  night:',
        '    cpu: 16',
        '    memory_gb: 32',
        '    from: "25:00"',
        '    to: "07:00"',
        '',
      ].join('\n'),
    );
    const run = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--config',
      configPath,
      '--prefix',
      join(directory, 'srv-cutroom'),
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/slice\.night\.from/);
  });

  it('rejects unknown flags with a usage error and answers --help', async () => {
    const unknown = await runScript([join(DEPLOY_DIR, 'install.sh'), '--bogus']);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.output).toMatch(/usage/i);

    const help = await runScript([join(DEPLOY_DIR, 'install.sh'), '--help']);
    expect(help.exitCode).toBe(0);
    expect(help.output).toMatch(/usage/i);
    expect(help.output).toContain('--migrate');
  });
});

describe('deploy/backup.sh', () => {
  it('dry run prints the pg_dump and media-log steps, creates nothing, and never prints the connection secret', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'pg_dump',
    });
    const backupDir = join(directory, 'backups');
    const run = await runScript(
      [join(DEPLOY_DIR, 'backup.sh'), '--dry-run', '--config', configPath],
      {
        CUTROOM_DATABASE_URL: SECRET_SENTINEL,
      },
    );
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain('pg_dump');
    expect(run.output).toMatch(/db-\d{8}T\d{6}Z\.dump/);
    expect(run.output).toContain('media-backup.log');
    expect(run.output).not.toContain(SECRET_SENTINEL);
    await expect(access(backupDir)).rejects.toThrow();
  });

  it('dry run with external backups configured runs no database dump', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'external',
    });
    const run = await runScript([
      join(DEPLOY_DIR, 'backup.sh'),
      '--dry-run',
      '--config',
      configPath,
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.output).toMatch(/external/i);
    expect(run.output).not.toContain('pg_dump');
    expect(run.output).toContain('media-backup.log');
  });

  it('real external run writes the media backup log listing every media object', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'external',
    });
    const mediaDir = join(directory, 'media');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(mediaDir, 'sha256', 'aa'), { recursive: true });
    await writeFile(join(mediaDir, 'sha256', 'aa', 'bb-object-hash'), 'media-bytes');
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath]);
    expect(run.exitCode).toBe(0);
    const log = await readFile(join(directory, 'backups', 'media-backup.log'), 'utf8');
    expect(log).toContain('sha256/aa/bb-object-hash');
  });

  it('real pg_dump run passes the connection by environment, never prints it, and renames the dump into place', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'pg_dump',
    });
    await mkdir(join(directory, 'media'), { recursive: true });
    const envCapturePath = join(directory, 'pgdump-env.txt');
    const binDir = await writeFakePgDump(
      directory,
      [
        FAKE_PG_DUMP_FILE_ARG,
        'printf %s "$PGDATABASE" > "$FAKE_PG_DUMP_ENV_FILE"',
        'printf fake-dump > "$file"',
      ].join('\n'),
    );
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      CUTROOM_DATABASE_URL: SECRET_SENTINEL,
      FAKE_PG_DUMP_ENV_FILE: envCapturePath,
    });
    expect(run.exitCode).toBe(0);
    // The sentinel reaches pg_dump only through its environment: never
    // in backup.sh output (the journal), and the dump lands under the
    // final dated name with no temp file left behind.
    expect(run.output).not.toContain(SECRET_SENTINEL);
    await expect(readFile(envCapturePath, 'utf8')).resolves.toBe(SECRET_SENTINEL);
    const backupEntries = await readdir(join(directory, 'backups'));
    const dumps = backupEntries.filter((entry) => /^db-\d{8}T\d{6}Z\.dump$/u.test(entry));
    expect(dumps).toHaveLength(1);
    await expect(readFile(join(directory, 'backups', dumps[0] ?? ''), 'utf8')).resolves.toBe(
      'fake-dump',
    );
    expect(backupEntries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
  });

  it('a failing pg_dump leaves no db-*.dump behind', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'pg_dump',
    });
    await mkdir(join(directory, 'media'), { recursive: true });
    const binDir = await writeFakePgDump(
      directory,
      [FAKE_PG_DUMP_FILE_ARG, 'printf partial-dump > "$file"', 'exit 1'].join('\n'),
    );
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      CUTROOM_DATABASE_URL: SECRET_SENTINEL,
    });
    expect(run.exitCode).toBe(1);
    expect(run.output).not.toContain(SECRET_SENTINEL);
    const backupEntries = await readdir(join(directory, 'backups'));
    expect(backupEntries.filter((entry) => /^db-\d{8}T\d{6}Z\.dump$/u.test(entry))).toEqual([]);
    expect(backupEntries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
  });

  it('fails loudly on flow-style backup config instead of running pg_dump to defaults', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-backup-'));
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'database:',
        '  url_env: CUTROOM_DATABASE_URL',
        'backup: {mode: external, dir: /srv/cutroom/backups, retention_days: 7}',
        `media_root: ${join(directory, 'media')}`,
        '',
      ].join('\n'),
    );
    const run = await runScript([
      join(DEPLOY_DIR, 'backup.sh'),
      '--dry-run',
      '--config',
      configPath,
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/backup:/);
    expect(run.output).not.toContain('pg_dump --format=custom');
  });

  it('fails loudly when a backup key is typoed so mode does not parse', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-backup-'));
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'database:',
        '  url_env: CUTROOM_DATABASE_URL',
        'backup:',
        '  mod: external',
        `  dir: ${join(directory, 'backups')}`,
        `media_root: ${join(directory, 'media')}`,
        '',
      ].join('\n'),
    );
    const run = await runScript([
      join(DEPLOY_DIR, 'backup.sh'),
      '--dry-run',
      '--config',
      configPath,
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/backup\.mode/);
  });
});

describe('deploy/systemd/cutroom-night.sh', () => {
  it('prints the set-property command for the day and night sizes in dry-run mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-slice-'));
    const envFile = join(directory, 'slice.env');
    await writeFile(
      envFile,
      [
        'CUTROOM_SLICE_DAY_CPU_QUOTA=800%',
        'CUTROOM_SLICE_DAY_MEMORY_MAX=16G',
        'CUTROOM_SLICE_NIGHT_CPU_QUOTA=1600%',
        'CUTROOM_SLICE_NIGHT_MEMORY_MAX=32G',
        '',
      ].join('\n'),
    );
    const nightScript = join(DEPLOY_DIR, 'systemd', 'cutroom-night.sh');
    const nightEnv = { CUTROOM_SLICE_DRY_RUN: '1', CUTROOM_SLICE_ENV: envFile };

    const night = await runScript([nightScript, 'night'], nightEnv);
    expect(night.exitCode).toBe(0);
    expect(night.output).toContain(
      'systemctl set-property cutroom.slice CPUQuota=1600% MemoryMax=32G',
    );

    const day = await runScript([nightScript, 'day'], nightEnv);
    expect(day.exitCode).toBe(0);
    expect(day.output).toContain(
      'systemctl set-property cutroom.slice CPUQuota=800% MemoryMax=16G',
    );

    const dayOnlyEnvFile = join(directory, 'slice-day-only.env');
    await writeFile(
      dayOnlyEnvFile,
      'CUTROOM_SLICE_DAY_CPU_QUOTA=800%\nCUTROOM_SLICE_DAY_MEMORY_MAX=16G\n',
    );
    const noNight = await runScript([nightScript, 'night'], {
      CUTROOM_SLICE_DRY_RUN: '1',
      CUTROOM_SLICE_ENV: dayOnlyEnvFile,
    });
    expect(noNight.exitCode).toBe(0);
    expect(noNight.output).toMatch(/no night size/i);
    expect(noNight.output).not.toContain('set-property');
  });
});

describe('deploy units, example config and runbook', () => {
  it('puts every service inside cutroom.slice and wires the frozen command lines', async () => {
    const unitDir = join(DEPLOY_DIR, 'systemd');
    const entries = await readdir(unitDir);
    const services = entries.filter((entry) => entry.endsWith('.service')).sort();
    expect(services).toContain('cutroom-serve.service');
    // Every real service must run inside the slice.
    const realServices = services;
    expect(realServices.length).toBeGreaterThanOrEqual(6);
    for (const service of realServices) {
      const contents = await readFile(join(unitDir, service), 'utf8');
      expect(contents, service).toContain('Slice=cutroom.slice');
    }
    const serve = await readFile(join(unitDir, 'cutroom-serve.service'), 'utf8');
    expect(serve).toContain('cutroom serve --config /etc/cutroom/factory.yaml');
    const worker = await readFile(join(unitDir, 'cutroom-worker@.service'), 'utf8');
    expect(worker).toContain('cutroom worker --pool %i');
    const agents = await readFile(join(unitDir, 'cutroom-agents.service'), 'utf8');
    expect(agents).toContain('cutroom agents');
    const backupService = await readFile(join(unitDir, 'cutroom-backup.service'), 'utf8');
    expect(backupService).toContain('deploy/backup.sh');
    const exportService = await readFile(join(unitDir, 'cutroom-export.service'), 'utf8');
    expect(exportService).toContain('cutroom export');
    const nightService = await readFile(join(unitDir, 'cutroom-night.service'), 'utf8');
    expect(nightService).toContain('cutroom-night.sh night');
    const dayService = await readFile(join(unitDir, 'cutroom-day.service'), 'utf8');
    expect(dayService).toContain('cutroom-night.sh day');

    for (const timer of [
      'cutroom-night.timer',
      'cutroom-day.timer',
      'cutroom-backup.timer',
      'cutroom-export.timer',
    ]) {
      const contents = await readFile(join(unitDir, timer), 'utf8');
      expect(contents, timer).toContain('OnCalendar=');
    }

    const slice = await readFile(join(unitDir, 'cutroom.slice'), 'utf8');
    expect(slice).toContain('CPUQuota=800%');
    expect(slice).toContain('MemoryMax=16G');
  });

  it('ships an executable script set and a secret-free example config with day and night slice sizes', async () => {
    for (const script of ['install.sh', 'backup.sh', join('systemd', 'cutroom-night.sh')]) {
      const stats = await stat(join(DEPLOY_DIR, script));
      expect(stats.mode & 0o111, script).not.toBe(0);
    }
    const example = await readFile(join(DEPLOY_DIR, 'factory.example.yaml'), 'utf8');
    expect(example).toContain('url_env: CUTROOM_DATABASE_URL');
    expect(example).toContain('migrator_url_env: CUTROOM_MIGRATOR_URL');
    expect(example).toMatch(/day:\s*\n\s*cpu: 8\s*\n\s*memory_gb: 16/);
    expect(example).toMatch(/night:\s*\n\s*cpu: 16\s*\n\s*memory_gb: 32/);
    expect(example).toMatch(/from: ["']23:00["']/);
    expect(example).toMatch(/to: ["']07:00["']/);
    expect(example).toContain('mode: pg_dump');
    expect(example).toMatch(/external/);
    expect(example).toContain('disk_reserve_gb: 50');
    // Secrets are named, never valued: no credential URL anywhere.
    expect(example).not.toContain('://');
    expect(example).not.toContain(SECRET_SENTINEL);
  });

  it('covers install, upgrade, rollback, restore and secret rotation in the runbook', async () => {
    const runbook = await readFile(join(REPO_ROOT, 'docs', 'runbook-server.md'), 'utf8');
    const lowerRunbook = runbook.toLowerCase();
    for (const topic of [
      'external database',
      'bundled database',
      'upgrade',
      'rollback',
      'restore',
      'rotating secrets',
    ]) {
      expect(lowerRunbook, topic).toContain(topic);
    }
    expect(runbook).toMatch(/owner asks/i);
    expect(runbook).toContain('CUTROOM_MIGRATOR_URL');
    expect(runbook).toContain('/api/health');
    expect(runbook).not.toContain('://');
  });
});
