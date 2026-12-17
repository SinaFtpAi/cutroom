import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'check-file-sizes.mjs');

describe('source file size guard (D-49 / P15.02)', () => {
  it('passes on the real repository with zero source files over 1000 lines', () => {
    const run = spawnSync(process.execPath, [SCRIPT_PATH, REPO_ROOT, '1000'], {
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('file size check passed');
  });

  it('flags a source file that exceeds the configured line limit', () => {
    const root = mkdtempSync(join(tmpdir(), 'cutwright-size-guard-'));
    try {
      const srcDir = join(root, 'packages', 'demo', 'src');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, 'ok.ts'), 'export const a = 1;\n'.repeat(10), 'utf8');
      writeFileSync(join(srcDir, 'too-big.ts'), 'export const b = 2;\n'.repeat(15), 'utf8');
      const run = spawnSync(process.execPath, [SCRIPT_PATH, root, '12'], {
        encoding: 'utf8',
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('packages/demo/src/too-big.ts has 15 lines (limit 12)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
