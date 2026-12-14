import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ENGINE_REGISTRY, parseBenchReport } from '@cutroom/core';
import { describe, expect, it } from 'vitest';

/** Repo root: this file lives in packages/server/test. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
/** The deploy folder under test (task P14.02). */
const DEPLOY_DIR = join(REPO_ROOT, 'deploy');
/** The bench folder holding one report per measured host (task P14.02). */
const BENCH_DIR = join(REPO_ROOT, 'bench');
/** The build-host bench report shipped as the staging baseline (P8.12 evidence). */
const BENCH_FILE = 'DESKTOP-0JAV72Q--12th-Gen-Intel-R-Core-TM-i7-12700K.json';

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

describe('deploy/Containerfile (task P14.02)', () => {
  it('pins Node 22, installs ffmpeg as a separate program, and runs as cutroom', async () => {
    const containerfile = await readRepoFile('deploy', 'Containerfile');
    expect(containerfile).toMatch(/FROM node:22/);
    expect(containerfile).toContain('ffmpeg');
    expect(containerfile).toContain('USER cutroom');
    expect(containerfile).toContain('WORKDIR /srv/cutroom/app/current');
    expect(containerfile).toContain('--frozen-lockfile');
    expect(containerfile).toContain('uv sync --all-packages');
    expect(containerfile).toContain('setup.sh --fonts-only');
    expect(containerfile).toContain('"serve", "--config", "/etc/cutroom/factory.yaml"');
    // No secret value may be baked into the image; names only.
    expect(containerfile).not.toMatch(/PASSWORD=\S+/);
    expect(containerfile).not.toMatch(/_URL=postgres(ql)?:\/\/\S+:\S+@/);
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
      /serve[^\n]*--config[^\n]*\/etc\/cutroom\/factory\.yaml/,
    );
    expect(serviceBlock(compose, 'worker-heavy')).toMatch(/worker[^\n]*--pool[^\n]*heavy/);
    expect(serviceBlock(compose, 'worker-render')).toMatch(/worker[^\n]*--pool[^\n]*render/);
    expect(serviceBlock(compose, 'worker-light')).toMatch(/worker[^\n]*--pool[^\n]*light/);
    expect(serviceBlock(compose, 'agents')).toMatch(/command:.*agents/);
    expect(serviceBlock(compose, 'server')).toContain('/api/health');
    expect(serviceBlock(compose, 'server')).toContain('healthcheck:');
  });

  it('maps section 18 folders to volumes and mounts config read-only', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    for (const path of [
      '/srv/cutroom/media',
      '/srv/cutroom/cache',
      '/srv/cutroom/export',
      '/srv/cutroom/backups',
      '/etc/cutroom/factory.yaml',
    ]) {
      expect(compose, path).toContain(path);
    }
    expect(compose).toContain('/etc/cutroom:/etc/cutroom:ro');
    for (const volume of ['cutroom-media', 'cutroom-cache', 'cutroom-export', 'cutroom-backups']) {
      expect(compose, volume).toContain(volume);
    }
  });

  it('caps every service inside the day slice and resumes without bundled postgres', async () => {
    const compose = await readRepoFile('deploy', 'compose.yaml');
    for (const service of ['server', 'worker-heavy', 'worker-render', 'worker-light', 'agents']) {
      const block = serviceBlock(compose, service);
      expect(block, service).toContain('mem_limit:');
      expect(block, service).toMatch(/cpus:/);
    }
    // External database: the app must not hard-depend on the bundled one.
    expect(compose).toContain('required: false');
    expect(compose).toContain('CUTROOM_DATABASE_URL');
    expect(compose).toContain('CUTROOM_MIGRATOR_URL');
    expect(compose).not.toMatch(/:\/\/[^/\s]*:[^/\s*@]+@/);
  });
});

describe('deploy/compose.external.yaml external-database override (task P14.02)', () => {
  it('requires the operator database URL by name and keeps bundled postgres off', async () => {
    const override = await readRepoFile('deploy', 'compose.external.yaml');
    expect(override).toContain('CUTROOM_DATABASE_URL');
    expect(override).toMatch(/\$\{CUTROOM_DATABASE_URL:\?/);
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
    // A passing verdict must name an engine this base can resolve; a
    // skipped entry may name an engine registered on a later branch
    // (the baseline was measured there), where it stays gap evidence.
    for (const entry of report.entries) {
      if (entry.qualityPass === true) {
        expect(
          registryKeys.has(`${entry.node}/${entry.engine}`),
          `${entry.node}/${entry.engine}`,
        ).toBe(true);
        expect(entry.qualityMetric, `${entry.node}/${entry.engine}`).toBeDefined();
      }
    }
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
      'cutroom doctor --instance',
      '/api/health',
      'upgrade',
      'rollback',
      'restore',
      'rotating secrets',
    ]) {
      expect(lower, topic).toContain(topic);
    }
    expect(runbook).toMatch(/owner asks/i);
    expect(runbook).toContain('CUTROOM_MIGRATOR_URL');
    expect(runbook).toContain('CUTROOM_DATABASE_URL');
    // Secrets are named, never shown with a value.
    expect(runbook).not.toMatch(/PASSWORD=\S+/);
    expect(runbook).not.toMatch(/:\/\/[^/\s]*:[^/\s*@]+@/);
    expect(runbook).toContain(join(DEPLOY_DIR, 'Containerfile').slice(REPO_ROOT.length + 1));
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
