import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P7.07 glossary check (quality section 2 rule 8):
 * the pure scanner in `scripts/check-glossary.mjs` must flag banned
 * synonyms such as `clip` for segment and `scene` for cue with their file,
 * line and column, accept canonical words and technical cut-detection
 * compounds, and the real CLI must pass over the repository.
 *
 * The checker module is loaded by URL and narrowed from `unknown` because
 * the strict TypeScript config cannot type a bare `.mjs` import (TS7016).
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** One glossary violation: where it is and which word replaces the banned one. */
interface GlossaryViolation {
  filePath: string;
  lineNumber: number;
  column: number;
  banned: string;
  canonical: string;
}

/** Narrowed type of the dynamically loaded `scripts/check-glossary.mjs`. */
interface GlossaryCheckerModule {
  scanGlossaryText: (text: string, filePath: string) => GlossaryViolation[];
}

/**
 * Load `scripts/check-glossary.mjs` by URL and narrow its exports.
 *
 * @returns The narrowed checker module.
 */
async function loadGlossaryCheckerModule(): Promise<GlossaryCheckerModule> {
  const moduleUrl = new URL('../check-glossary.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) {
    throw new Error('check-glossary.mjs module must be a plain object');
  }
  const record = loaded as Record<string, unknown>;
  const scanGlossaryText = record.scanGlossaryText;
  if (typeof scanGlossaryText !== 'function') {
    throw new Error('check-glossary.mjs must export a scanGlossaryText function');
  }
  return { scanGlossaryText: scanGlossaryText as GlossaryCheckerModule['scanGlossaryText'] };
}

describe('scanGlossaryText', () => {
  it('flags banned synonyms with file, line, column and the canonical word', async () => {
    const checker = await loadGlossaryCheckerModule();
    const findings = checker.scanGlossaryText(
      ['A short clip here.', 'Then a scene appears.', ''].join('\n'),
      'docs/example.md',
    );
    expect(findings).toEqual([
      {
        filePath: 'docs/example.md',
        lineNumber: 1,
        column: 9,
        banned: 'clip',
        canonical: 'segment',
      },
      {
        filePath: 'docs/example.md',
        lineNumber: 2,
        column: 8,
        banned: 'scene',
        canonical: 'cue',
      },
    ]);
  });

  it('matches plural forms and is case-insensitive', async () => {
    const checker = await loadGlossaryCheckerModule();
    const findings = checker.scanGlossaryText('Clips and Scenes are banned.\n', 'docs/bad.md');
    expect(findings.map((item) => [item.banned, item.canonical])).toEqual([
      ['Clips', 'segment'],
      ['Scenes', 'cue'],
    ]);
  });

  it('accepts canonical words and technical cut-detection compounds', async () => {
    const checker = await loadGlossaryCheckerModule();
    expect(
      checker.scanGlossaryText(
        'Each segment has a cue on its layer. The scene-change threshold and --scene-threshold control cut detection.\n',
        'docs/good.md',
      ),
    ).toEqual([]);
  });

  it('accepts the verb clipped when it means cut off', async () => {
    const checker = await loadGlossaryCheckerModule();
    expect(checker.scanGlossaryText('A clipped word crosses the join.\n', 'docs/good.md')).toEqual(
      [],
    );
  });
});

describe('node scripts/check-glossary.mjs (real repository)', () => {
  it('passes over CLI text, findings and docs', () => {
    const run = spawnSync('node', ['scripts/check-glossary.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (run.error !== undefined) {
      throw run.error;
    }
    expect(run.status, `stdout: ${run.stdout}\nstderr: ${run.stderr}`).toBe(0);
  }, 60_000);
});
