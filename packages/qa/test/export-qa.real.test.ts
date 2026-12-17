import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkExportQa } from '../src/export-qa.js';

/**
 * Real-world export QA parity (task P6.06 done-when, `@real`): run both
 * Studio's Python `export_qa.py` tool and the TypeScript port over every
 * rendered file listed under `renders` in `fixtures.manifest.yaml`, and
 * require both verdicts to match. Fixtures stay outside the repo
 * (`plan/testing.md` section 5); a missing fixture or Python tool skips
 * its case like the other `@real` suites.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';

/** Studio checkout holding the original Python export QA tool. */
const studioRoot = process.env.STUDIO ?? fixturesRoot;

/** Path of Studio's original export QA script (the task's Read file). */
const pythonToolPath = join(studioRoot, 'system/studio/tools/export_qa.py');

/**
 * Collects every render path listed under `renders:` in the manifest.
 *
 * The manifest parser is intentionally small and indentation-based:
 * reading the YAML with a library would add a dependency to the
 * fixtures-only parity test for one list of quoted paths.
 *
 * @param manifestText - Text of `fixtures.manifest.yaml`.
 * @returns Paths relative to the fixtures root, in manifest order.
 */
function manifestRenderPaths(manifestText: string): string[] {
  const paths: string[] = [];
  let rendersIndent = -1;
  for (const line of manifestText.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const spaces = /^\s*/.exec(line)?.[0].length ?? 0;
    if (rendersIndent >= 0 && spaces <= rendersIndent) {
      rendersIndent = -1;
    }
    const rendersMatch = /^(\s*)renders:\s*$/.exec(line);
    if (rendersMatch !== null) {
      rendersIndent = rendersMatch[1]?.length ?? 0;
      continue;
    }
    if (rendersIndent >= 0) {
      const pathMatch = /^\s*-\s*path:\s*"([^"]+)"\s*$/.exec(line);
      if (pathMatch?.[1] !== undefined) {
        paths.push(pathMatch[1]);
      }
    }
  }
  return paths;
}

/** Render paths from the manifest, resolved against the fixtures root. */
const renderFiles = manifestRenderPaths(
  readFileSync(new URL('../../../fixtures.manifest.yaml', import.meta.url), 'utf8'),
).map((relativePath) => ({ relativePath, absolutePath: join(fixturesRoot, relativePath) }));

describe('export QA parity with Studio export_qa.py (@real)', () => {
  for (const render of renderFiles) {
    const fixturesPresent = existsSync(render.absolutePath) && existsSync(pythonToolPath);
    it.skipIf(!fixturesPresent)(
      `matches the Python verdict on ${render.relativePath}`,
      async () => {
        const python = spawnSync('python3', [pythonToolPath, render.absolutePath], {
          encoding: 'utf8',
          timeout: 600_000,
        });
        expect(
          python.status === 0 || python.status === 1,
          `Python export_qa.py failed to decide ${render.relativePath}: ${python.stderr}`,
        ).toBe(true);
        const result = await checkExportQa(render.absolutePath);
        expect(
          result.report.ok,
          `${render.relativePath}: TS errors ${result.report.errors.join(', ') || 'none'}; Python output: ${python.stdout}`,
        ).toBe(python.status === 0);
      },
      600_000,
    );
  }
});
