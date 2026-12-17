import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Reel station line used by the playbook fixtures. */
const REEL_STATIONS = [
  'script',
  'takes',
  'rough-cut',
  'look',
  'captions',
  'graphics-sound',
  'final',
];

/**
 * Writes a text file, creating parent folders first.
 *
 * @param path - Absolute file path.
 * @param text - File content.
 */
function writeTextFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

/**
 * Builds a complete playbook fixture: one station section and one rubric
 * subsection per station, with a source citation on every rule.
 *
 * @param options - Whether to leave the script rule sourceless.
 * @returns Playbook markdown.
 */
function completePlaybook(options: { sourcelessScript?: boolean } = {}): string {
  const sections = REEL_STATIONS.map((station) =>
    station === 'script' && options.sourcelessScript === true
      ? '## script\n\n- Follow the script rule.\n'
      : `## ${station}\n\n- Follow the ${station} rule. (source: fixture notes)\n`,
  );
  const rubric = REEL_STATIONS.map(
    (station) => `### ${station}\n\n- Check the ${station} work. (source: fixture notes)\n`,
  );
  return `# Fixture playbook\n\n${[...sections, `## rubric\n\n${rubric.join('\n')}`].join('\n')}`;
}

describe('scripts/test-playbooks.mjs (P11.14)', () => {
  it('passes against the demo formats with zero findings', () => {
    const run = spawnSync('node', ['scripts/test-playbooks.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (run.error !== undefined) {
      throw run.error;
    }
    expect(run.status, `stdout: ${run.stdout}\nstderr: ${run.stderr}`).toBe(0);
    expect(run.stdout).toContain('0 errors, 0 warnings');
  }, 120_000);

  it('fails with the missing station named when a playbook is incomplete', () => {
    const root = mkdtempSync(join(tmpdir(), 'cutwright-playbooks-'));
    try {
      const folder = join(root, 'formats', 'fixture', 'reel');
      writeTextFile(join(folder, 'preset.yaml'), 'version: 1\ncreator:\n  id: fixture\n');
      writeTextFile(
        join(folder, 'playbook.md'),
        '# Fixture\n\n## script\n\n- Follow the script rule. (source: fixture notes)\n',
      );
      const run = spawnSync('node', ['scripts/test-playbooks.mjs', '--dir', root], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 120_000,
      });
      if (run.error !== undefined) {
        throw run.error;
      }
      expect(run.status).toBe(1);
      expect(`${run.stdout}\n${run.stderr}`).toContain('captions');
      expect(`${run.stdout}\n${run.stderr}`).toContain('CR-E9638');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('fails with a shape error when a station rule has no source', () => {
    const root = mkdtempSync(join(tmpdir(), 'cutwright-playbooks-'));
    try {
      const folder = join(root, 'formats', 'fixture', 'reel');
      writeTextFile(join(folder, 'preset.yaml'), 'version: 1\ncreator:\n  id: fixture\n');
      writeTextFile(join(folder, 'playbook.md'), completePlaybook({ sourcelessScript: true }));
      const run = spawnSync('node', ['scripts/test-playbooks.mjs', '--dir', root], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 120_000,
      });
      if (run.error !== undefined) {
        throw run.error;
      }
      expect(run.status).toBe(1);
      expect(`${run.stdout}\n${run.stderr}`).toContain('CR-E9638');
      expect(`${run.stdout}\n${run.stderr}`).toContain('has no source');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
