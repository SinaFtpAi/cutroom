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
const SECRET_SENTINEL = 'cutwright-test-secret-value-must-never-print';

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
    '  url_env: CUTWRIGHT_DATABASE_URL',
    '  migrator_url_env: CUTWRIGHT_MIGRATOR_URL',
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

/**
 * Writes stubbed host-provisioning commands into a temp bin directory so
 * a real-mode install.sh run stays inside the test's temp folders:
 * identity, ownership, package install and systemd calls are no-ops,
 * while cp copies everything except the full source-tree copy (which
 * only the release-folder step uses), so units and helpers land for real
 * and the secret-file handling under test runs unmodified.
 *
 * @param directory - Temp directory to place the stub bin folder in.
 * @returns The stub bin directory to prepend to PATH.
 */
async function writeInstallStubs(directory: string): Promise<string> {
  const binDir = join(directory, 'bin');
  await mkdir(binDir, { recursive: true });
  const stubs: Record<string, string> = {
    id: 'exit 0',
    chown: 'exit 0',
    pnpm: 'exit 0',
    systemctl: 'exit 0',
    useradd: 'exit 0',
    cp: [
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    */.) exit 0 ;;',
      '  esac',
      'done',
      'exec /bin/cp "$@"',
    ].join('\n'),
  };
  for (const [name, body] of Object.entries(stubs)) {
    const stubPath = join(binDir, name);
    await writeFile(stubPath, `#!/usr/bin/env bash\n${body}\n`);
    await chmod(stubPath, 0o755);
  }
  return binDir;
}

/**
 * Runs install.sh for real against temp folders with stubbed host
 * commands, seeding one service env file for the legacy credential move.
 *
 * @param directory - Temp folder holding config, env file and prefix.
 * @param envContent - Initial contents of the service env file.
 * @returns The script run plus the env and migrator file paths.
 */
async function runRealInstall(
  directory: string,
  envContent: string,
): Promise<{ run: ScriptRun; envFile: string; migratorEnvFile: string }> {
  const configPath = await writeFactoryConfig(directory, {
    night: 'null',
    backupMode: 'external',
  });
  const envFile = join(directory, 'env');
  await writeFile(envFile, envContent);
  await chmod(envFile, 0o644);
  const systemdDir = join(directory, 'systemd');
  await mkdir(systemdDir, { recursive: true });
  const stubBin = await writeInstallStubs(directory);
  const run = await runScript(
    [
      join(DEPLOY_DIR, 'install.sh'),
      '--config',
      configPath,
      '--prefix',
      join(directory, 'srv-cutwright'),
    ],
    {
      PATH: `${stubBin}:${process.env.PATH ?? ''}`,
      CUTWRIGHT_RELEASE: 'testrelease',
      CUTWRIGHT_SYSTEMD_DIR: systemdDir,
    },
  );
  return { run, envFile, migratorEnvFile: join(directory, 'migrator.env') };
}

describe('deploy/install.sh dry runs', () => {
  it('prints every step, sizes the slice from factory.yaml, creates nothing, and migrates only on request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-'));
    const configPath = await writeFactoryConfig(directory, {
      night: '\n    cpu: 16\n    memory_gb: 32\n    from: "23:00"\n    to: "07:00"',
      backupMode: 'pg_dump',
    });
    const prefix = join(directory, 'srv-cutwright');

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
    expect(withoutMigrate.output).toContain('cutwright.slice');
    // The root-run installer must hand the data directories to the
    // cutwright user, or every User=cutwright service is denied writes;
    // the app release tree stays root-owned so the service account
    // can never alter code that root-run helpers execute (fix round).
    expect(withoutMigrate.output).toContain('chown cutwright:cutwright');
    expect(withoutMigrate.output).toMatch(/chown cutwright:cutwright .*media/);
    expect(withoutMigrate.output).toMatch(/chown cutwright:cutwright .*backups/);
    expect(withoutMigrate.output).not.toMatch(/chown cutwright:cutwright [^\n]*\/app[ \n]/);
    expect(withoutMigrate.output).toContain('chown -R root:root');
    // An upgrade must also reclaim an existing app directory and every
    // old release under it as root-owned (fix round).
    expect(withoutMigrate.output).toContain(`chown -R -h root:root ${prefix}/app`);
    expect(withoutMigrate.output).toMatch(/chmod 0700 .*backups .*state/);
    // The migrator credential gets its own root-only file (fix round):
    // the service env file the unprivileged units load never carries it.
    expect(withoutMigrate.output).toContain('migrator.env');
    expect(withoutMigrate.output).toMatch(/migrator file .*0600 root-only/);
    // Timers whose commands exist are started, not merely enabled for
    // boot (fix round): backup is started. The export timer and agents
    // service are installed as unit files but stay disabled until their
    // commands land (P9.13 export, P12 agents), so they cannot boot-loop
    // or fail nightly before the CLI can answer them.
    expect(withoutMigrate.output).toMatch(/systemctl enable --now .*cutwright-backup\.timer/);
    expect(withoutMigrate.output).not.toMatch(/systemctl enable[^\n]*cutwright-export\.timer/);
    expect(withoutMigrate.output).not.toMatch(/systemctl enable[^\n]*cutwright-agents\.service/);
    expect(withoutMigrate.output).toMatch(
      /leave cutwright-export\.timer installed but disabled until cutwright export lands \(P9\.13\)/,
    );
    expect(withoutMigrate.output).toMatch(
      /leave cutwright-agents\.service installed but disabled until cutwright agents lands \(P12\)/,
    );
    // The full section 18 unit set is installed, including the nightly
    // export timer and the agent runner (fix round).
    expect(withoutMigrate.output).toContain('cutwright-agents.service');
    expect(withoutMigrate.output).toContain('cutwright-export.service');
    expect(withoutMigrate.output).toContain('cutwright-export.timer');
    expect(withoutMigrate.output).toContain('cutwright-serve.service');
    expect(withoutMigrate.output).toContain('cutwright-worker@.service');
    expect(withoutMigrate.output).toContain('cutwright-backup.timer');
    expect(withoutMigrate.output).toContain('OnCalendar=*-*-* 23:00:00');
    expect(withoutMigrate.output).toContain('OnCalendar=*-*-* 07:00:00');
    expect(withoutMigrate.output).toContain('systemctl daemon-reload');
    // No migration without the flag, and the dry run wrote nothing.
    expect(withoutMigrate.output).not.toContain('cutwright db migrate');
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
    expect(withMigrate.output.match(/cutwright db migrate/g)).toHaveLength(1);
    // Migration runs the root-owned release just copied, never the
    // service-visible current symlink (fix round).
    expect(withMigrate.output).toMatch(
      new RegExp(
        `${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/app/[0-9a-f]+/packages/cli/bin/cutwright db migrate`,
      ),
    );
    expect(withMigrate.output).not.toContain(
      `${prefix}/app/current/packages/cli/bin/cutwright db migrate`,
    );
    await expect(access(prefix)).rejects.toThrow();
  });

  it('moves a legacy migrator credential out of the service env file without printing it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-'));
    const etcDir = join(directory, 'etc');
    await mkdir(etcDir, { recursive: true });
    const configPath = join(etcDir, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'database:',
        '  url_env: CUTWRIGHT_DATABASE_URL',
        '  migrator_url_env: CUTWRIGHT_MIGRATOR_URL',
        'slice:',
        '  day:',
        '    cpu: 8',
        '    memory_gb: 16',
        '  night: null',
        '',
      ].join('\n'),
    );
    const legacySecret = `${SECRET_SENTINEL}-migrator`;
    await writeFile(
      join(etcDir, 'env'),
      `CUTWRIGHT_DATABASE_URL=postgres-placeholder\nCUTWRIGHT_MIGRATOR_URL=${legacySecret}\n`,
    );
    const run = await runScript([
      join(DEPLOY_DIR, 'install.sh'),
      '--dry-run',
      '--config',
      configPath,
      '--prefix',
      join(directory, 'srv-cutwright'),
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.output).toMatch(/move legacy CUTWRIGHT_MIGRATOR_URL/);
    expect(run.output).not.toContain(legacySecret);
  });

  it('skips the night timers when factory.yaml sets night to null', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-'));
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
      join(directory, 'srv-cutwright'),
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.output).toContain('CPUQuota=800%');
    expect(run.output).toMatch(/no night size/i);
    expect(run.output).not.toContain('OnCalendar=*-*-* 23:00:00');
    expect(run.output).not.toContain('cutwright db migrate');
  });

  it('fails loudly on a non-numeric slice cpu instead of rendering CPUQuota=0%', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-'));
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
      join(directory, 'srv-cutwright'),
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/slice\.day\.cpu/);
    expect(run.output).not.toContain('CPUQuota=0%');
  });

  it('fails loudly on a partial night block, with or without its window', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-'));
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
      join(directory, 'srv-cutwright'),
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
      join(directory, 'srv-cutwright'),
    ]);
    expect(windowRun.exitCode).toBe(1);
    expect(windowRun.output).toMatch(/slice\.night/);
  });

  it('fails loudly on a malformed night time', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-'));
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
      join(directory, 'srv-cutwright'),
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

describe('deploy/install.sh real runs', () => {
  it('moves a legacy migrator credential atomically with owner-only modes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-real-'));
    const legacySecret = `${SECRET_SENTINEL}-migrator`;
    const { run, envFile, migratorEnvFile } = await runRealInstall(
      directory,
      [
        'CUTWRIGHT_DATABASE_URL=postgres-placeholder',
        `CUTWRIGHT_MIGRATOR_URL=${legacySecret}`,
        'CUTWRIGHT_EXTRA=keep-me',
        '',
      ].join('\n'),
    );
    expect(run.exitCode).toBe(0);
    expect(run.output).not.toContain(legacySecret);
    await expect(readFile(envFile, 'utf8')).resolves.toBe(
      'CUTWRIGHT_DATABASE_URL=postgres-placeholder\nCUTWRIGHT_EXTRA=keep-me\n',
    );
    await expect(readFile(migratorEnvFile, 'utf8')).resolves.toBe(
      `CUTWRIGHT_MIGRATOR_URL=${legacySecret}\n`,
    );
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);
    expect((await stat(migratorEnvFile)).mode & 0o777).toBe(0o600);
    // The temp sibling is renamed in and removed on every path, so no
    // secret-bearing leftover stays beside the env file.
    const leftovers = (await readdir(directory)).filter((entry) => entry.includes('.cutwright.'));
    expect(leftovers).toEqual([]);
  });

  it('empties the service env file when the migrator line was its only content', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-install-onlyline-'));
    const legacySecret = `${SECRET_SENTINEL}-only`;
    const { run, envFile, migratorEnvFile } = await runRealInstall(
      directory,
      `CUTWRIGHT_MIGRATOR_URL=${legacySecret}\n`,
    );
    expect(run.exitCode).toBe(0);
    expect(run.output).not.toContain(legacySecret);
    await expect(readFile(envFile, 'utf8')).resolves.toBe('');
    await expect(readFile(migratorEnvFile, 'utf8')).resolves.toBe(
      `CUTWRIGHT_MIGRATOR_URL=${legacySecret}\n`,
    );
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);
    expect((await stat(migratorEnvFile)).mode & 0o777).toBe(0o600);
  });
});

describe('deploy/backup.sh', () => {
  it('dry run prints the pg_dump and media-log steps, creates nothing, and never prints the connection secret', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'pg_dump',
    });
    const backupDir = join(directory, 'backups');
    const run = await runScript(
      [join(DEPLOY_DIR, 'backup.sh'), '--dry-run', '--config', configPath],
      {
        CUTWRIGHT_DATABASE_URL: SECRET_SENTINEL,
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
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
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
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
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

  it('inventories only sha256 content objects and excludes staging and temp files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'external',
    });
    const mediaDir = join(directory, 'media');
    await mkdir(join(mediaDir, 'sha256', 'aa'), { recursive: true });
    await writeFile(join(mediaDir, 'sha256', 'aa', 'bb-object-hash'), 'media-bytes');
    // Transient files under the media root (upload staging, atomic
    // media-index writes, upload records, the mutable index itself)
    // change size or vanish after the scan, so listing them would break
    // the restore checklist's file-for-file match.
    await mkdir(join(mediaDir, '.staging'), { recursive: true });
    await writeFile(join(mediaDir, '.staging', 'session.part'), 'partial-upload');
    await writeFile(join(mediaDir, '.incoming-abc.tmp'), 'incoming-bytes');
    await writeFile(join(mediaDir, '.media-index-abc.tmp'), 'index-bytes');
    await mkdir(join(mediaDir, '.uploads'), { recursive: true });
    await writeFile(join(mediaDir, '.uploads', 'uploads.json'), '[]');
    await writeFile(join(mediaDir, 'media-index.json'), '{}');

    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath]);
    expect(run.exitCode).toBe(0);
    const log = await readFile(join(directory, 'backups', 'media-backup.log'), 'utf8');
    expect(log).toContain('sha256/aa/bb-object-hash 11');
    expect(log).not.toContain('.part');
    expect(log).not.toContain('.tmp');
    expect(log).not.toContain('.uploads');
    expect(log).not.toContain('uploads.json');
    expect(log).not.toContain('media-index.json');
  });

  it('real pg_dump run passes the connection as PG* env parts, never prints it, and publishes dump plus completion record', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'pg_dump',
    });
    await mkdir(join(directory, 'media'), { recursive: true });
    const envCapturePath = join(directory, 'pgdump-env.txt');
    const argvCapturePath = join(directory, 'pgdump-argv.txt');
    // The stub emulates libpq: PGDATABASE is a literal database name,
    // so a whole URL there (the old behaviour) fails to connect.
    const binDir = await writeFakePgDump(
      directory,
      [
        FAKE_PG_DUMP_FILE_ARG,
        'printf %s "$*" > "$FAKE_PG_DUMP_ARGV_FILE"',
        'case "$PGDATABASE" in *://*|*=*) echo "libpq: PGDATABASE is a literal name" >&2; exit 1;; esac',
        '[ -n "$PGDATABASE" ] || { echo "libpq: no database" >&2; exit 1; }',
        'printf %s "$PGDATABASE|$PGUSER|$PGPASSWORD|$PGHOST|$PGPORT|$PGSSLMODE|$PGSSLROOTCERT" > "$FAKE_PG_DUMP_ENV_FILE"',
        'printf fake-dump > "$file"',
      ].join('\n'),
    );
    const connectionUrl =
      'postgresql://appuser:p%40ss%3Aword@db.internal:5433/cutwright_test?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fca.pem';
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      CUTWRIGHT_DATABASE_URL: connectionUrl,
      CUTWRIGHT_STATE_DIR: join(directory, 'state'),
      FAKE_PG_DUMP_ENV_FILE: envCapturePath,
      FAKE_PG_DUMP_ARGV_FILE: argvCapturePath,
    });
    expect(run.exitCode).toBe(0);
    // The credential reaches pg_dump only as separate PG* env parts
    // (percent-decoded, including TLS URL options), never in argv or
    // backup.sh output, and no env wrapper carries PGPASSWORD as an
    // argument (fix round).
    expect(run.output).not.toContain(connectionUrl);
    expect(run.output).not.toContain('p@ss:word');
    await expect(readFile(envCapturePath, 'utf8')).resolves.toBe(
      'cutwright_test|appuser|p@ss:word|db.internal|5433|verify-full|/etc/ssl/ca.pem',
    );
    const capturedArgv = await readFile(argvCapturePath, 'utf8');
    expect(capturedArgv).not.toContain('p@ss:word');
    expect(capturedArgv).not.toContain('PGPASSWORD');
    expect(capturedArgv).not.toContain(connectionUrl);
    const backupEntries = await readdir(join(directory, 'backups'));
    const dumps = backupEntries.filter((entry) => /^db-\d{8}T\d{6}Z\.dump$/u.test(entry));
    expect(dumps).toHaveLength(1);
    await expect(readFile(join(directory, 'backups', dumps[0] ?? ''), 'utf8')).resolves.toBe(
      'fake-dump',
    );
    expect(backupEntries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
    expect(backupEntries).not.toContain('backup-incomplete');
    // The completed backup record pairs this dump with its media
    // stamp, and the dump itself is owner-only (fix round).
    const stamp = (dumps[0] ?? '').replace(/^db-/, '').replace(/\.dump$/, '');
    const record = JSON.parse(
      await readFile(join(directory, 'backups', `backup-${stamp}.json`), 'utf8'),
    ) as { dump: string; dumpSha256: string; mediaStamp: string; accounts: unknown };
    expect(record.dump).toBe(dumps[0]);
    expect(record.dumpSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(record.mediaStamp).toBe(stamp);
    expect(record.accounts).toBeNull();
    await expect(
      readFile(join(directory, 'backups', 'backup-complete.json'), 'utf8'),
    ).resolves.toContain(stamp);
    const dumpStats = await stat(join(directory, 'backups', dumps[0] ?? ''));
    expect(dumpStats.mode & 0o777).toBe(0o600);
    const mediaLog = await readFile(join(directory, 'backups', 'media-backup.log'), 'utf8');
    expect(mediaLog).toContain(`# ${stamp} media_root=`);
  });

  it('a failing pg_dump leaves no db-*.dump behind', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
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
      CUTWRIGHT_DATABASE_URL: SECRET_SENTINEL,
    });
    expect(run.exitCode).toBe(1);
    expect(run.output).not.toContain(SECRET_SENTINEL);
    const backupEntries = await readdir(join(directory, 'backups'));
    expect(backupEntries.filter((entry) => /^db-\d{8}T\d{6}Z\.dump$/u.test(entry))).toEqual([]);
    expect(backupEntries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
  });

  it('publishes nothing when the media inventory cannot be staged after a good dump', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'pg_dump',
    });
    // No media directory: the inventory stage must fail the run
    // before the dump is published or any record written (fix round:
    // health used to see the fresh dump while the inventory failed).
    const binDir = await writeFakePgDump(
      directory,
      [FAKE_PG_DUMP_FILE_ARG, 'printf fake-dump > "$file"'].join('\n'),
    );
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      CUTWRIGHT_DATABASE_URL: 'postgresql://appuser@db.internal:5432/cutwright_test',
      CUTWRIGHT_STATE_DIR: join(directory, 'state'),
    });
    expect(run.exitCode).toBe(1);
    const backupEntries = await readdir(join(directory, 'backups'));
    expect(backupEntries.filter((entry) => /^db-\d{8}T\d{6}Z\.dump$/u.test(entry))).toEqual([]);
    expect(backupEntries).not.toContain('backup-complete.json');
    expect(backupEntries).not.toContain('media-backup.log');
    expect(backupEntries.some((entry) => entry.includes('.tmp'))).toBe(false);
  });

  it('reads a quoted backup directory containing spaces instead of truncating at the space', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const quotedDir = join(directory, 'my backups');
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'database:',
        '  url_env: CUTWRIGHT_DATABASE_URL',
        'backup:',
        '  mode: external',
        `  dir: "${quotedDir}"`,
        '  retention_days: 14',
        `media_root: ${join(directory, 'media')}`,
        '',
      ].join('\n'),
    );
    await mkdir(join(directory, 'media'), { recursive: true });
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      CUTWRIGHT_STATE_DIR: join(directory, 'state'),
    });
    expect(run.exitCode).toBe(0);
    // The truncated-at-space directory must never be created or used.
    await expect(readFile(join(quotedDir, 'media-backup.log'), 'utf8')).resolves.toContain(
      'media_root=',
    );
    await expect(access(join(directory, 'my'))).rejects.toThrow();
  });

  it('reads unquoted paths with an inline comment and rejects a backup dir that resolves to /', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const backupDir = join(directory, 'backups');
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'database:',
        '  url_env: CUTWRIGHT_DATABASE_URL',
        'backup:',
        '  mode: external',
        `  dir: ${backupDir}  # nightly dumps land here`,
        '  retention_days: 14',
        `media_root: ${join(directory, 'media')}  # media store`,
        '',
      ].join('\n'),
    );
    await mkdir(join(directory, 'media'), { recursive: true });
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      CUTWRIGHT_STATE_DIR: join(directory, 'state'),
    });
    expect(run.exitCode).toBe(0);
    await expect(readFile(join(backupDir, 'media-backup.log'), 'utf8')).resolves.toContain(
      'media_root=',
    );

    const escapeConfig = join(directory, 'escape.yaml');
    await writeFile(
      escapeConfig,
      [
        'version: 1',
        'database:',
        '  url_env: CUTWRIGHT_DATABASE_URL',
        'backup:',
        '  mode: external',
        `  dir: ${directory}/backups/../..`,
        '  retention_days: 14',
        `media_root: ${join(directory, 'media')}`,
        '',
      ].join('\n'),
    );
    const escapeRun = await runScript([
      join(DEPLOY_DIR, 'backup.sh'),
      '--config',
      escapeConfig,
      '--dry-run',
    ]);
    expect(escapeRun.exitCode).toBe(1);
    expect(escapeRun.output).toMatch(/backup\.dir/);
  });

  it('prunes only regular old dumps, never symlinks or directories', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'external',
    });
    await mkdir(join(directory, 'media'), { recursive: true });
    const backupDir = join(directory, 'backups');
    await mkdir(backupDir, { recursive: true });
    const { symlink } = await import('node:fs/promises');
    const targetPath = join(directory, 'keep-me.txt');
    await writeFile(targetPath, 'target-bytes');
    const linkPath = join(backupDir, 'db-20200101T000000Z.dump');
    await symlink(targetPath, linkPath);
    const staleDump = join(backupDir, 'db-20200102T000000Z.dump');
    await writeFile(staleDump, 'stale');
    const staleDir = join(backupDir, 'db-20200103T000000Z.dump');
    await mkdir(staleDir);
    const longAgo = new Date('2020-01-01T00:00:00.000Z');
    await chmod(staleDump, 0o644);
    const { utimes } = await import('node:fs/promises');
    await utimes(staleDump, longAgo, longAgo);
    await utimes(staleDir, longAgo, longAgo);
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      CUTWRIGHT_STATE_DIR: join(directory, 'state'),
    });
    expect(run.exitCode).toBe(0);
    await expect(access(linkPath)).resolves.toBeUndefined();
    await expect(readFile(targetPath, 'utf8')).resolves.toBe('target-bytes');
    await expect(access(staleDump)).rejects.toThrow();
    await expect(access(staleDir)).resolves.toBeUndefined();
  });

  it('copies the accounts file into the completed backup with the same stamp, without sessions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = await writeFactoryConfig(directory, {
      night: 'null',
      backupMode: 'external',
    });
    await mkdir(join(directory, 'media'), { recursive: true });
    const stateDir = join(directory, 'state');
    await mkdir(stateDir, { recursive: true });
    const accounts = {
      users: [{ id: 'user-1', name: 'sara' }],
      sessions: [{ id: 'revoked-or-live-session', userId: 'user-1' }],
    };
    await writeFile(join(stateDir, 'accounts.json'), JSON.stringify(accounts));
    const run = await runScript([join(DEPLOY_DIR, 'backup.sh'), '--config', configPath], {
      CUTWRIGHT_STATE_DIR: stateDir,
    });
    expect(run.exitCode).toBe(0);
    const record = JSON.parse(
      await readFile(join(directory, 'backups', 'backup-complete.json'), 'utf8'),
    ) as { accounts: string; stamp: string };
    expect(record.accounts).toBe(`accounts-${record.stamp}.json`);
    const backedUp = JSON.parse(
      await readFile(join(directory, 'backups', record.accounts), 'utf8'),
    ) as { users: unknown[]; sessions: unknown[] };
    expect(backedUp.users).toEqual(accounts.users);
    // Restoring a session revoked after the snapshot would revive access
    // (fix round): the backup carries users only.
    expect(backedUp.sessions).toEqual([]);
    const accountsStats = await stat(join(directory, 'backups', record.accounts));
    expect(accountsStats.mode & 0o777).toBe(0o600);
  });

  it('fails loudly on flow-style backup config instead of running pg_dump to defaults', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'database:',
        '  url_env: CUTWRIGHT_DATABASE_URL',
        'backup: {mode: external, dir: /srv/cutwright/backups, retention_days: 7}',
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
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backup-'));
    const configPath = join(directory, 'factory.yaml');
    await writeFile(
      configPath,
      [
        'version: 1',
        'database:',
        '  url_env: CUTWRIGHT_DATABASE_URL',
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

describe('deploy/systemd/cutwright-night.sh', () => {
  it('prints the set-property command for the day and night sizes in dry-run mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-slice-'));
    const envFile = join(directory, 'slice.env');
    await writeFile(
      envFile,
      [
        'CUTWRIGHT_SLICE_DAY_CPU_QUOTA=800%',
        'CUTWRIGHT_SLICE_DAY_MEMORY_MAX=16G',
        'CUTWRIGHT_SLICE_NIGHT_CPU_QUOTA=1600%',
        'CUTWRIGHT_SLICE_NIGHT_MEMORY_MAX=32G',
        '',
      ].join('\n'),
    );
    const nightScript = join(DEPLOY_DIR, 'systemd', 'cutwright-night.sh');
    const nightEnv = { CUTWRIGHT_SLICE_DRY_RUN: '1', CUTWRIGHT_SLICE_ENV: envFile };

    const night = await runScript([nightScript, 'night'], nightEnv);
    expect(night.exitCode).toBe(0);
    expect(night.output).toContain(
      'systemctl set-property cutwright.slice CPUQuota=1600% MemoryMax=32G',
    );

    const day = await runScript([nightScript, 'day'], nightEnv);
    expect(day.exitCode).toBe(0);
    expect(day.output).toContain(
      'systemctl set-property cutwright.slice CPUQuota=800% MemoryMax=16G',
    );

    const dayOnlyEnvFile = join(directory, 'slice-day-only.env');
    await writeFile(
      dayOnlyEnvFile,
      'CUTWRIGHT_SLICE_DAY_CPU_QUOTA=800%\nCUTWRIGHT_SLICE_DAY_MEMORY_MAX=16G\n',
    );
    const noNight = await runScript([nightScript, 'night'], {
      CUTWRIGHT_SLICE_DRY_RUN: '1',
      CUTWRIGHT_SLICE_ENV: dayOnlyEnvFile,
    });
    expect(noNight.exitCode).toBe(0);
    expect(noNight.output).toMatch(/no night size/i);
    expect(noNight.output).not.toContain('set-property');
  });
});

describe('deploy units, example config and runbook', () => {
  it('puts every service inside cutwright.slice and wires the frozen command lines', async () => {
    const unitDir = join(DEPLOY_DIR, 'systemd');
    const entries = await readdir(unitDir);
    const services = entries.filter((entry) => entry.endsWith('.service')).sort();
    expect(services).toContain('cutwright-serve.service');
    // Every real service must run inside the slice.
    const realServices = services;
    expect(realServices.length).toBeGreaterThanOrEqual(5);
    for (const service of realServices) {
      const contents = await readFile(join(unitDir, service), 'utf8');
      expect(contents, service).toContain('Slice=cutwright.slice');
    }
    const serve = await readFile(join(unitDir, 'cutwright-serve.service'), 'utf8');
    expect(serve).toContain('cutwright serve --config /etc/cutwright/factory.yaml');
    // Account state lives outside the release symlink (fix round).
    expect(serve).toContain('Environment=CUTWRIGHT_STATE_DIR=/srv/cutwright/state');
    const worker = await readFile(join(unitDir, 'cutwright-worker@.service'), 'utf8');
    expect(worker).toContain('cutwright worker --pool %i');
    // The section 18 unit set ships, including the nightly export timer
    // and the agent runner (fix round).
    expect(services).toContain('cutwright-agents.service');
    expect(services).toContain('cutwright-export.service');
    expect(entries).toContain('cutwright-export.timer');
    const exportService = await readFile(join(unitDir, 'cutwright-export.service'), 'utf8');
    expect(exportService).toContain('cutwright export --config /etc/cutwright/factory.yaml');
    const exportTimer = await readFile(join(unitDir, 'cutwright-export.timer'), 'utf8');
    expect(exportTimer).toContain('Unit=cutwright-export.service');
    expect(exportTimer).toContain('OnCalendar=');
    const agentsService = await readFile(join(unitDir, 'cutwright-agents.service'), 'utf8');
    expect(agentsService).toContain('cutwright agents');
    const backupService = await readFile(join(unitDir, 'cutwright-backup.service'), 'utf8');
    expect(backupService).toContain('deploy/backup.sh');
    expect(backupService).toContain('UMask=0077');
    // Root-run slice helpers execute the root-owned /etc copy the
    // installer places there, never a path through current (fix round).
    const nightService = await readFile(join(unitDir, 'cutwright-night.service'), 'utf8');
    expect(nightService).toContain('ExecStart=/etc/cutwright/cutwright-night.sh night');
    expect(nightService).not.toContain('ExecStart=/srv/cutwright/app/current');
    const dayService = await readFile(join(unitDir, 'cutwright-day.service'), 'utf8');
    expect(dayService).toContain('ExecStart=/etc/cutwright/cutwright-night.sh day');
    expect(dayService).not.toContain('ExecStart=/srv/cutwright/app/current');

    for (const timer of [
      'cutwright-night.timer',
      'cutwright-day.timer',
      'cutwright-backup.timer',
    ]) {
      const contents = await readFile(join(unitDir, timer), 'utf8');
      expect(contents, timer).toContain('OnCalendar=');
    }

    const slice = await readFile(join(unitDir, 'cutwright.slice'), 'utf8');
    expect(slice).toContain('CPUQuota=800%');
    expect(slice).toContain('MemoryMax=16G');
  });

  it('ships an executable script set and a secret-free example config with day and night slice sizes', async () => {
    for (const script of ['install.sh', 'backup.sh', join('systemd', 'cutwright-night.sh')]) {
      const stats = await stat(join(DEPLOY_DIR, script));
      expect(stats.mode & 0o111, script).not.toBe(0);
    }
    const example = await readFile(join(DEPLOY_DIR, 'factory.example.yaml'), 'utf8');
    expect(example).toContain('url_env: CUTWRIGHT_DATABASE_URL');
    expect(example).toContain('migrator_url_env: CUTWRIGHT_MIGRATOR_URL');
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
    expect(runbook).toContain('CUTWRIGHT_MIGRATOR_URL');
    expect(runbook).toContain('/api/health');
    expect(runbook).not.toContain('://');
    // Fix-round contracts: separate migrator file, timers started on
    // first start, and a restore paired by its completion record
    // against a verified non-live target.
    expect(runbook).toContain('/etc/cutwright/migrator.env');
    expect(runbook).toContain('systemctl start cutwright-backup.timer');
    expect(runbook).toContain('backup-complete');
    expect(runbook).toContain('unverified');
    expect(runbook).toContain('restore-target');
    expect(runbook).toContain('cutwright-agents.service');
    expect(runbook).toContain('cutwright-export.timer');
    // Upgrade moves old account state out of the release and restores
    // point the service database URL at the verified restore target.
    expect(runbook).toContain('/srv/cutwright/app/current/.cutwright/accounts.json');
    expect(runbook).toContain('CUTWRIGHT_DATABASE_URL` in `/etc/cutwright/env`');
    expect(runbook).toContain('accounts-only copy');
    expect(runbook).not.toContain('--dbname="$CUTWRIGHT_MIGRATOR_URL"');
  });
});
