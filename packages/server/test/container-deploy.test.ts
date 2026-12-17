import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ENGINE_REGISTRY, parseBenchReport } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

/** Repo root: this file lives in packages/server/test. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The deploy folder under test (task P14.02). */
const DEPLOY_DIR = join(REPO_ROOT, 'deploy');
/** The bench folder holding one report per measured host (task P14.02). */
const BENCH_DIR = join(REPO_ROOT, 'bench');
/**
 * The baseline bench report shipped as staging evidence (P8.12). The
 * file name and the report host carry no machine hostname (C17): they
 * name the measured CPU class only, so the evidence stays usable on
 * any host without identifying the machine that produced it.
 */
const BENCH_FILE = 'baseline--12th-Gen-Intel-R-Core-TM-i7-12700K.json';

/**
 * Reads one repo file as UTF-8 text.
 *
 * @param parts - Path parts below the repo root.
 * @returns The file contents.
 */
async function readRepoFile(...parts: readonly string[]): Promise<string> {
  return await readFile(join(REPO_ROOT, ...parts), 'utf8');
}

/**
 * Extracts the bodies of fenced code blocks in one Markdown document.
 *
 * @param markdown - The Markdown text.
 * @param language - Info-string language to match (for example `sh`).
 * @returns Each matching block body, without its fence lines.
 */
function fencedCodeBlocks(markdown: string, language: string): string[] {
  const blocks: string[] = [];
  const pattern = new RegExp(
    `^[ \\t]*\`\`\`${language}\\n([\\s\\S]*?)^[ \\t]*\`\`\`[ \\t]*$`,
    'gm',
  );
  for (const match of markdown.matchAll(pattern)) {
    blocks.push(match[1] ?? '');
  }
  return blocks;
}

/**
 * Extracts the indented block of one compose service (its key line plus the
 * deeper-indented lines under it), so per-service caps can be asserted
 * without a YAML dependency in this package.
 *
 * @param compose - The compose file text.
 * @param service - Service name as written under `services:`.
 * @returns The service block, or an empty string when absent.
 */
function serviceBlock(compose: string, service: string): string {
  const lines = compose.split('\n');
  const start = lines.findIndex((line) => line === `  ${service}:`);
  if (start < 0) {
    return '';
  }
  const block: string[] = [lines[start] ?? ''];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith('    ')) {
      break;
    }
    block.push(line);
  }
  return block.join('\n');
}

/**
 * The build stage of the Containerfile: from its `FROM ... AS build`
 * line to the next stage's `FROM`. Tool installs that only the build
 * stage runs (fonts fetch, app build) must be asserted inside this
 * segment, never against the runtime stage.
 *
 * @param containerfile - The Containerfile text.
 * @returns The build-stage segment, or an empty string when absent.
 */
function buildStageSegment(containerfile: string): string {
  const start = containerfile.search(/^FROM .* AS build$/m);
  if (start < 0) {
    return '';
  }
  const rest = containerfile.slice(start);
  const next = rest.slice(1).search(/^FROM /m);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

/**
 * Parses the numeric value of one cap line inside a service block.
 *
 * @param block - The service block text.
 * @param pattern - Pattern whose first capture group is the number.
 * @returns The parsed number, or `undefined` when the cap is absent.
 */
function parseCap(block: string, pattern: RegExp): number | undefined {
  const match = block.match(pattern);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

describe('deploy/Containerfile (task P14.02)', () => {
  it('pins Node 22, installs ffmpeg as a separate program, and runs as cutwright', async () => {
    const containerfile = await readRepoFile('deploy', 'Containerfile');
    expect(containerfile).toMatch(/FROM node:22/);
    expect(containerfile).toContain('ffmpeg');
    expect(containerfile).toContain('USER cutwright');
    expect(containerfile).toContain('WORKDIR /srv/cutwright/app/current');
    expect(containerfile).toContain('--frozen-lockfile');
    expect(containerfile).toContain('uv sync --all-packages');
    expect(containerfile).toContain('setup.sh --fonts-only');
    expect(containerfile).toContain('"serve", "--config", "/etc/cutwright/factory.yaml"');
    // No secret value may be baked into the image; names only.
    expect(containerfile).not.toMatch(/PASSWORD=\S+/);
    expect(containerfile).not.toMatch(/_URL=postgres(ql)?:\/\/\S+:\S+@/);
  });

  it('keeps operator secrets and the host venv out of the full COPY layer', async () => {
    const containerfile = await readRepoFile('deploy', 'Containerfile');
    const copyLine = containerfile
      .split('\n')
      .find((line) => line.startsWith('COPY ') && line.endsWith(' . .'));
    expect(copyLine, 'full COPY line').toBeDefined();
    // The runbook creates deploy/.env before building with the repo
    // root as context. The context filter is .dockerignore, not
    // COPY --exclude: that flag needs Dockerfile syntax 1.19 and this
    // file pins 1.9, so --exclude there would fail the build.
    const dockerignore = await readRepoFile('.dockerignore');
    for (const pattern of ['**/.env*', 'py/.venv', '**/node_modules']) {
      expect(dockerignore, pattern).toContain(pattern);
    }
    expect(copyLine).not.toContain('--exclude');
  });

  it('installs curl in the build stage and builds the Vite app there', async () => {
    const containerfile = await readRepoFile('deploy', 'Containerfile');
    const build = buildStageSegment(containerfile);
    expect(build).not.toBe('');
    // setup.sh --fonts-only exits 1 without curl; the runtime stage's
    // install is too late, so curl must be installed in this segment,
    // before the fonts fetch runs.
    expect(build).toMatch(/apt-get install[^\\]*\bcurl\b/);
    expect(build).toMatch(/apt-get install[^\\]*ca-certificates/);
    const fontsAt = build.indexOf('RUN bash setup.sh --fonts-only');
    const curlAt = build.indexOf('apt-get install');
    expect(curlAt).toBeGreaterThan(-1);
    expect(fontsAt).toBeGreaterThan(curlAt);
    // The server serves packages/app/dist, which a clean context does
    // not contain; the app build must run in this stage after the
    // full COPY that brings the app sources in.
    const copyAt = build.search(/^COPY .+ \.$/m);
    const appBuildAt = build.indexOf('pnpm --filter @cutwright/app build');
    expect(copyAt).toBeGreaterThan(-1);
    expect(appBuildAt).toBeGreaterThan(copyAt);
    // pg_dump/pg_restore for the runbook backup path ship in the
    // runtime stage, next to the mounts they write to.
    expect(containerfile).toContain('postgresql-client');
  });
});

describe('deploy/compose.yaml bundled-database install (task P14.02)', () => {
  it('defines server, one worker per pool, agents and bundled PostgreSQL 17', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    for (const service of ['server', 'worker-heavy', 'worker-render', 'worker-light', 'agents']) {
      expect(serviceBlock(compose, service), service).not.toBe('');
    }
    const postgres = serviceBlock(compose, 'postgres');
    expect(postgres).toContain('postgres:17');
    expect(postgres).toContain('bundled-db');
  });

  it('wires the frozen command lines and the health endpoint', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    // Quote style is the formatter's choice; the frozen argument order is the contract.
    expect(serviceBlock(compose, 'server')).toMatch(
      /serve[^\n]*--config[^\n]*\/etc\/cutwright\/factory\.yaml/,
    );
    expect(serviceBlock(compose, 'worker-heavy')).toMatch(/worker[^\n]*--pool[^\n]*heavy/);
    expect(serviceBlock(compose, 'worker-render')).toMatch(/worker[^\n]*--pool[^\n]*render/);
    expect(serviceBlock(compose, 'worker-light')).toMatch(/worker[^\n]*--pool[^\n]*light/);
    expect(serviceBlock(compose, 'agents')).toMatch(/command:.*agents/);
    // The frozen db CLI is `cutwright db migrate|status [--dry-run]`
    // (plan/architecture.md): it takes no --config flag, unlike
    // `serve`. Passing --config would fail with a usage error once
    // the CLI lands, and the one-off service must really migrate,
    // not dry-run. The runbook passes the bare command (see below).
    const migrate = serviceBlock(compose, 'migrate');
    expect(migrate).toMatch(/command:[^\n]*db[^\n]*migrate[^\n]*\]/);
    expect(migrate).not.toMatch(/command:[^\n]*--config/);
    expect(migrate).not.toMatch(/command:[^\n]*--dry-run/);
    expect(serviceBlock(compose, 'server')).toContain('/api/health');
    expect(serviceBlock(compose, 'server')).toContain('healthcheck:');
  });

  it('maps section 18 folders to volumes and mounts config read-only', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    for (const path of [
      '/srv/cutwright/media',
      '/srv/cutwright/cache',
      '/srv/cutwright/export',
      '/srv/cutwright/backups',
      '/etc/cutwright/factory.yaml',
    ]) {
      expect(compose, path).toContain(path);
    }
    // Only factory.yaml is mounted, never the whole /etc/cutwright folder:
    // on a host that also has the systemd install that folder holds the
    // env secret file, which no container may read.
    expect(compose).toContain('/etc/cutwright/factory.yaml:/etc/cutwright/factory.yaml:ro');
    expect(compose).not.toContain('/etc/cutwright:/etc/cutwright:ro');
    for (const volume of [
      'cutwright-media',
      'cutwright-cache',
      'cutwright-export',
      'cutwright-backups',
    ]) {
      expect(compose, volume).toContain(volume);
    }
  });

  it('caps every service inside the day slice and resumes without bundled postgres', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    // The day slice is 8 CPUs / 16 GB across all six services,
    // bundled postgres included; the numbers, not just their
    // presence, are the contract.
    const services = [
      'postgres',
      'server',
      'worker-heavy',
      'worker-render',
      'worker-light',
      'agents',
    ];
    let totalCpus = 0;
    let totalMemGb = 0;
    for (const service of services) {
      const block = serviceBlock(compose, service);
      const cpus = parseCap(block, /cpus:\s*'?(\d+(?:\.\d+)?)'?/);
      const memGb = parseCap(block, /mem_limit:\s*(\d+(?:\.\d+)?)g\b/);
      expect(cpus, service).toBeDefined();
      expect(memGb, service).toBeDefined();
      totalCpus += cpus ?? 0;
      totalMemGb += memGb ?? 0;
    }
    expect(totalCpus).toBeLessThanOrEqual(8);
    expect(totalMemGb).toBeLessThanOrEqual(16);
    // External database: the app must not hard-depend on the bundled one.
    expect(compose).toContain('required: false');
    expect(compose).toContain('CUTWRIGHT_DATABASE_URL');
    expect(compose).toContain('CUTWRIGHT_MIGRATOR_URL');
    expect(compose).not.toMatch(/:\/\/[^/\s]*:[^/\s*@]+@/);
  });

  it('passes the app-role password into postgres and parametrizes the image tag', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    // The bundled psql reads CUTWRIGHT_APP_DB_PASSWORD inside the
    // postgres container; without interpolation it expands empty and
    // the app role cannot authenticate with the configured password.
    expect(serviceBlock(compose, 'postgres')).toContain(
      '${CUTWRIGHT_APP_DB_PASSWORD:?CUTWRIGHT_APP_DB_PASSWORD must be set in deploy/.env}',
    );
    // Upgrade and rollback select the image through CUTWRIGHT_IMAGE;
    // a pinned tag would make both procedures no-ops.
    expect(compose).toContain('${CUTWRIGHT_IMAGE:-cutwright:local}');
  });
});

describe('deploy/compose.external.yaml external-database override (task P14.02)', () => {
  it('requires the operator database URL by name and keeps bundled postgres off', async () => {
    const override = await readRepoFile('deploy', 'compose.external.yaml');
    expect(override).toContain('CUTWRIGHT_DATABASE_URL');
    expect(override).toMatch(/\$\{CUTWRIGHT_DATABASE_URL:\?/);
    expect(override).not.toContain('postgres:17');
    expect(override).not.toMatch(/:\/\/[^/\s]*:[^/\s*@]+@/);
  });
});

describe('bench report (task P14.02)', () => {
  it('parses through the core bench parser and names only registry engines', async () => {
    const raw: unknown = JSON.parse(await readFile(join(BENCH_DIR, BENCH_FILE), 'utf8'));
    const report = parseBenchReport(raw);
    expect(report).toBeDefined();
    if (report === undefined) {
      return;
    }
    expect(report.host).not.toBe('');
    expect(report.generatedAt).toBeDefined();
    expect(report.entries.length).toBeGreaterThan(0);
    const registryKeys = new Set(ENGINE_REGISTRY.map((spec) => `${spec.node}/${spec.name}`));
    // Every entry with measured evidence (a quality value or a peak
    // RSS) must name an engine this base can resolve; the shipped
    // report has zero passing entries, so keying on qualityPass
    // alone checked nothing. Skipped entries (no measured fields)
    // stay gap evidence and may name engines from a later branch.
    // head-track/mediapipe-face is the sole named exception: it was
    // measured by a runner this base does not register yet.
    let measuredCount = 0;
    for (const entry of report.entries) {
      const hasEvidence = entry.qualityValue !== undefined || entry.peakRssMb !== undefined;
      if (!hasEvidence) {
        continue;
      }
      measuredCount += 1;
      const key = `${entry.node}/${entry.engine}`;
      if (key === 'head-track/mediapipe-face') {
        continue;
      }
      expect(registryKeys.has(key), key).toBe(true);
      if (entry.qualityPass === true) {
        expect(entry.qualityMetric, key).toBeDefined();
      }
    }
    expect(measuredCount).toBeGreaterThan(0);
    expect(registryKeys.has('transcribe/taraneh')).toBe(true);
    expect(registryKeys.has('align/wav2vec2-persian-ctc')).toBe(true);
  });

  it('records at least one quality gap so the runbook ruling has evidence', async () => {
    const raw: unknown = JSON.parse(await readFile(join(BENCH_DIR, BENCH_FILE), 'utf8'));
    const report = parseBenchReport(raw);
    expect(report?.entries.some((entry) => entry.qualityPass === false)).toBe(true);
  });
});

describe('docs/runbook-server.md container install (task P14.02)', () => {
  it('takes an operator from empty host to green health for both database ways', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    const lower = runbook.toLowerCase();
    for (const topic of [
      'external database',
      'bundled database',
      'containerfile',
      'compose.external.yaml',
      'cutwright doctor --instance',
      '/api/health',
      'upgrade',
      'rollback',
      'restore',
      'rotating secrets',
    ]) {
      expect(lower, topic).toContain(topic);
    }
    expect(runbook).toMatch(/owner asks/i);
    expect(runbook).toContain('CUTWRIGHT_MIGRATOR_URL');
    expect(runbook).toContain('CUTWRIGHT_DATABASE_URL');
    // Secrets are named, never shown with a value.
    expect(runbook).not.toMatch(/PASSWORD=\S+/);
    expect(runbook).not.toMatch(/:\/\/[^/\s]*:[^/\s*@]+@/);
    expect(runbook).toContain(join(DEPLOY_DIR, 'Containerfile').slice(REPO_ROOT.length + 1));
  });

  it('gives exact compose commands: file first, migration before app services, image by variable', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    // Compose finds no file at the repo root without -f; every
    // command line must name deploy/compose.yaml. Multi-line
    // commands keep the flag on the docker compose line itself.
    for (const line of runbook.split('\n')) {
      if (line.includes('docker compose')) {
        expect(line, line).toContain('-f deploy/compose.yaml');
      }
    }
    // A fresh database has no schema yet, so the migration runs as a
    // one-off container before the app services start, never by exec
    // into a server that is already crash-looping.
    // Migrations run in the profile-gated one-off `migrate` service,
    // the only app-side container that ever receives the migrator URL;
    // the long-running server service never carries it.
    expect(runbook).toContain(
      'docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db migrate',
    );
    expect(runbook).toContain(
      'docker compose -f deploy/compose.yaml -f deploy/compose.external.yaml --profile migrate run --rm migrate cutwright db migrate',
    );
    const migrateAt = runbook.indexOf('run --rm migrate cutwright db migrate');
    const bundledUpAt = runbook.indexOf(
      'docker compose -f deploy/compose.yaml --profile bundled-db up -d server',
    );
    expect(migrateAt).toBeGreaterThan(-1);
    expect(bundledUpAt).toBeGreaterThan(migrateAt);
    // The app-role password reaches the postgres container by name,
    // and the DML grants are exact commands, not prose.
    expect(runbook).toContain('CUTWRIGHT_APP_DB_PASSWORD');
    expect(runbook).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES');
    expect(runbook).toContain('GRANT USAGE, SELECT ON ALL SEQUENCES');
    // Upgrade and rollback select the image tag through CUTWRIGHT_IMAGE.
    expect(runbook).toContain('CUTWRIGHT_IMAGE=cutwright:<new-version>');
    expect(runbook).toContain('CUTWRIGHT_IMAGE=cutwright:<previous-version>');
    // The container backup path exists (pg_dump in the app image,
    // dump in the backups volume) and restore proves itself with
    // db status afterwards.
    expect(runbook).toContain('pg_dump');
    expect(runbook).toContain('cutwright db status');
    // The P9.10 systemd procedures survive beside the container
    // sections; this page extends that runbook, never replaces it.
    for (const systemdTopic of [
      'install.sh --dry-run',
      'install.sh --migrate',
      'cutwright.slice',
      'cutwright-backup.timer',
      'cutwright-export.timer',
      'media-backup.log',
      'systemd-analyze verify',
    ]) {
      expect(runbook, systemdTopic).toContain(systemdTopic);
    }
    expect(runbook).not.toContain('://');
  });

  it('records how bench evidence sets engine choices and pool slots, with gap rulings', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    expect(runbook).toContain('taraneh');
    expect(runbook).toContain('wav2vec2-persian-ctc');
    expect(runbook).toMatch(/R-1/);
    expect(runbook).toMatch(/no passing/i);
    expect(runbook).toContain(BENCH_FILE);
  });
});

describe('deploy security hardening (task P14.02 fix round)', () => {
  it('gives app services only the app database URL, never migrator or superuser secrets', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    // No env_file may load the whole operator env file into a container:
    // every secret in it would reach every app process.
    const anchor = compose.split('\nservices:')[0] ?? '';
    expect(anchor).not.toContain('env_file');
    for (const service of ['server', 'worker-heavy', 'worker-render', 'worker-light', 'agents']) {
      const block = serviceBlock(compose, service);
      expect(block, service).toContain('${CUTWRIGHT_DATABASE_URL:?');
      expect(block, service).not.toContain('CUTWRIGHT_MIGRATOR_URL');
      expect(block, service).not.toContain('POSTGRES_PASSWORD');
      expect(block, service).not.toContain('CUTWRIGHT_APP_DB_PASSWORD');
      expect(block, service).not.toContain('CUTWRIGHT_MIGRATOR_DB_PASSWORD');
    }
    // The migrator URL goes only to the profile-gated one-off service,
    // and the bundled postgres container alone receives the passwords
    // it needs to create the two non-superuser roles.
    const migrate = serviceBlock(compose, 'migrate');
    expect(migrate).not.toBe('');
    expect(migrate).toContain('migrate');
    expect(migrate).toMatch(/\$\{CUTWRIGHT_MIGRATOR_URL:\?/);
    expect(migrate).not.toContain('CUTWRIGHT_DATABASE_URL');
    expect(migrate).not.toContain('POSTGRES_PASSWORD');
    const postgres = serviceBlock(compose, 'postgres');
    expect(postgres).toContain('${CUTWRIGHT_MIGRATOR_DB_PASSWORD:?');
  });

  it('keeps nested env files out of the build context and the image layers', async () => {
    const dockerignore = await readRepoFile('.dockerignore');
    expect(dockerignore).toContain('**/.env*');
    expect(dockerignore).toContain('!**/.env.example');
    expect(dockerignore).toContain('!.env.example');
    const containerfile = await readRepoFile('deploy', 'Containerfile');
    // The syntax directive must be the first line, or the builder treats
    // it as a comment and the pinned frontend version is not enforced.
    const firstLine = containerfile.split('\n')[0] ?? '';
    const syntax = /^# syntax=docker\/dockerfile:(\d+)\.(\d+)/.exec(firstLine);
    expect(syntax, firstLine).not.toBeNull();
    const minor = syntax?.[2] === undefined ? 0 : Number(syntax[2]);
    expect(minor).toBeGreaterThanOrEqual(7);
    const copyLine = containerfile
      .split('\n')
      .find((line) => line.startsWith('COPY ') && line.endsWith(' . .'));
    expect(copyLine, 'full COPY line').toBeDefined();
    // COPY --exclude arrived in Dockerfile 1.19; the pinned 1.9
    // frontend rejects it, so .dockerignore carries the exclusion.
    expect(copyLine).not.toContain('--exclude');
  });

  it('pins every base image by digest, never by tag alone', async () => {
    const containerfile = await readRepoFile('deploy', 'Containerfile');
    // A tag alone floats: the same build tomorrow can pull a different
    // image. Every external base reference must carry its digest.
    const fromRefs = [...containerfile.matchAll(/^FROM (\S+)/gm)].map((match) => match[1] ?? '');
    expect(fromRefs.length).toBeGreaterThan(0);
    for (const ref of fromRefs) {
      expect(ref, ref).toContain('@sha256:');
    }
    // External image refs carry a registry path; `--from=build` names
    // an earlier stage of this same file and needs no digest.
    const copyFromRefs = [...containerfile.matchAll(/--from=(\S+)/g)]
      .map((match) => match[1] ?? '')
      .filter((ref) => ref.includes('/'));
    expect(copyFromRefs.length).toBeGreaterThan(0);
    for (const ref of copyFromRefs) {
      expect(ref, ref).toContain('@sha256:');
    }
    expect(containerfile.split('\n')[0] ?? '').toContain('@sha256:');
    const compose = await readRepoFile('deploy', 'compose.yaml');
    const postgresImage = /image:\s*(\S+)/.exec(serviceBlock(compose, 'postgres'))?.[1] ?? '';
    expect(postgresImage, postgresImage).toContain('@sha256:');
  });

  it('keeps the runtime user out of the application code', async () => {
    const containerfile = await readRepoFile('deploy', 'Containerfile');
    const chownLine = containerfile
      .split('\n')
      .find((line) => line.includes('chown -R cutwright:cutwright'));
    expect(chownLine, 'chown line').toBeDefined();
    for (const dataDir of [
      '/srv/cutwright/media',
      '/srv/cutwright/cache',
      '/srv/cutwright/backups',
    ]) {
      expect(chownLine, dataDir).toContain(dataDir);
    }
    // The installed code stays root-owned: a compromised app process
    // must not be able to rewrite its own code.
    expect(chownLine).not.toContain('/srv/cutwright/app');
  });

  it('publishes the server port on loopback only and documents TLS termination', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    expect(serviceBlock(compose, 'server')).toContain(
      '127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}:4310',
    );
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    const lower = runbook.toLowerCase();
    expect(lower).toContain('reverse proxy');
    expect(runbook).toContain('TLS');
  });

  it('restores into a unique database and refuses to drop the live one', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    expect(runbook).toContain('RESTORE_DB="cutwright_restore_$RESTORE_STAMP"');
    expect(runbook).toContain('refusing to drop');
    expect(runbook).toContain('CUTWRIGHT_DATABASE_URL');
    expect(runbook).not.toContain('DROP DATABASE IF EXISTS cutwright_restore WITH');
    expect(runbook).not.toContain('-d cutwright_restore');
    expect(runbook).not.toContain('"cutwright" becomes\n    `cutwright_restore`');
  });

  it('dumps with a dbname URI and splits external backups from the dump', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    // libpq expands a connection URI only as the dbname parameter, not
    // from PGDATABASE, so the dump must pass --dbname.
    expect(runbook).toContain('pg_dump --dbname="$CUTWRIGHT_DATABASE_URL"');
    expect(runbook).not.toContain('PGDATABASE=');
    expect(runbook).toContain('media-inventory-only');
  });

  it('grants future tables through default privileges for the migrator role', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    expect(runbook).toContain('ALTER DEFAULT PRIVILEGES FOR ROLE cutwright_migrator');
  });

  it('uses the configured serve port in every host health curl', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    // Proxy examples may name the default port; host curls may not,
    // because a changed CUTWRIGHT_SERVE_PORT would make them lie.
    const bareCurls = runbook
      .split('\n')
      .filter((line) => line.includes('curl') && line.includes('127.0.0.1:4310'));
    expect(bareCurls).toEqual([]);
    expect(runbook).toContain('127.0.0.1:${CUTWRIGHT_SERVE_PORT:-4310}/api/health');
  });

  it('marks the systemd sections and staging gate as pending the P9 series', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    expect(runbook).toContain('Pending P9.10');
    expect(runbook).toContain('do not exist on this branch');
  });

  it('ships bench evidence without a machine hostname', async () => {
    expect(BENCH_FILE.startsWith('baseline--')).toBe(true);
    const raw: unknown = JSON.parse(await readFile(join(BENCH_DIR, BENCH_FILE), 'utf8'));
    const report = parseBenchReport(raw);
    expect(report?.host.startsWith('baseline--')).toBe(true);
  });
});

describe('deploy targeted fix round (task P14.02)', () => {
  it('sends psql -v variable SQL on stdin because psql -c does not interpolate', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    const blocks = fencedCodeBlocks(runbook, 'sh');
    const roleBlock = blocks.find((block) => block.includes('CREATE ROLE cutwright_app'));
    const restoreBlock = blocks.find(
      (block) => block.includes('CREATE DATABASE') && block.includes('restore_db'),
    );
    expect(roleBlock, 'role creation block').toBeDefined();
    expect(restoreBlock, 'restore database block').toBeDefined();
    // psql substitutes :'var' and :"var" only from files or stdin, never
    // inside -c strings; both steps must feed the SQL through -f -.
    for (const [label, block] of [
      ['role creation', roleBlock ?? ''],
      ['restore database', restoreBlock ?? ''],
    ] as const) {
      expect(block, label).toContain('-f -');
      expect(block, label).toMatch(/<<'SQL'\n/);
      expect(block, label).toMatch(/^[ \t]*SQL[ \t]*$/m);
      expect(block, label).not.toMatch(/psql[\s\S]*?\s-c\s/);
    }
    expect(roleBlock).toContain("PASSWORD :'pwapp'");
    expect(roleBlock).toContain("PASSWORD :'pwmig'");
    expect(roleBlock).toContain('exec -T postgres');
    expect(restoreBlock).toContain('exec -T -e RESTORE_DB postgres');
    expect(restoreBlock).toContain('DROP DATABASE IF EXISTS :"restore_db" WITH (FORCE);');
    expect(restoreBlock).toContain('CREATE DATABASE :"restore_db" OWNER cutwright_migrator;');
  });

  it('checks the restored schema through the migrate service, not server', async () => {
    const runbook = await readRepoFile('docs', 'runbook-server.md');
    const restoreStart = runbook.indexOf('### Restore with containers');
    const restoreEnd = runbook.indexOf('\n## Rotating secrets', restoreStart);
    const restoreSection =
      restoreStart < 0 || restoreEnd < 0 ? '' : runbook.slice(restoreStart, restoreEnd);
    expect(restoreSection, 'restore container section').not.toBe('');
    expect(restoreSection).not.toContain('run --rm server cutwright db status');
    // db status needs the migrator URL, which only the migrate service
    // receives; the server service carries the app URL alone.
    expect(restoreSection).toContain(
      'docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db status',
    );
  });
});
