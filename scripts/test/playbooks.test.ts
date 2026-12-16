import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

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

describe('scripts/test-playbooks.mjs (P11.14)', () => {
  it('passes against the demo formats', () => {
    const run = spawnSync('node', ['scripts/test-playbooks.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (run.error !== undefined) {
      throw run.error;
    }
    expect(run.status, `stdout: ${run.stdout}\nstderr: ${run.stderr}`).toBe(0);
  }, 120_000);

  it('fails with the missing station named when a playbook is incomplete', () => {
    const root = mkdtempSync(join(tmpdir(), 'cutroom-playbooks-'));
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
});
