import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P7.07 glossary check (quality section 2 rule 8):
 * the pure scanner in `scripts/check-glossary.mjs` must flag banned
 * synonyms such as `clip` for segment and `scene` for cue with their file,
 * line and column, accept canonical words and technical cut-detection
 * compounds, the repository scanner must report docs prose, CLI literals,
 * package finding messages, registry hints and Python tool finding and CLI
 * strings while masking code and technical identifiers, `scripts/ci.sh` must
 * run the check, and the real CLI must pass over the repository.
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
  scanGlossaryRepository: (repoRoot: string) => GlossaryViolation[];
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
  const scanGlossaryRepository = record.scanGlossaryRepository;
  if (typeof scanGlossaryText !== 'function') {
    throw new Error('check-glossary.mjs must export a scanGlossaryText function');
  }
  if (typeof scanGlossaryRepository !== 'function') {
    throw new Error('check-glossary.mjs must export a scanGlossaryRepository function');
  }
  return {
    scanGlossaryText: scanGlossaryText as GlossaryCheckerModule['scanGlossaryText'],
    scanGlossaryRepository:
      scanGlossaryRepository as GlossaryCheckerModule['scanGlossaryRepository'],
  };
}

/**
 * Runs one fixture callback with a fresh temporary repository root that is
 * removed afterwards.
 *
 * @param run - Callback receiving the fixture root.
 */
function withFixtureRepository(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-glossary-'));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

  it('accepts interchange format names: an FCPXML element name and the EDL CLIP keyword', async () => {
    const checker = await loadGlossaryCheckerModule();
    // The FCPXML writer builds its <clip> element as a template whose tag
    // is split by interpolations, and a CMX 3600 EDL line carries the
    // literal FROM CLIP NAME keyword. Both are format names the output
    // file must keep byte for byte, not prose calling a segment a clip.
    expect(
      checker.scanGlossaryText(
        ['<clip offset="0s" name="', '* FROM CLIP NAME: intro', ''].join('\n'),
        'packages/core/src/timeline/fcpxml.ts',
      ),
    ).toEqual([]);
    // The same words in prose beside the format names still fail.
    expect(
      checker
        .scanGlossaryText('<clip offset="0s">Remove the clip here.</clip>\n', 'docs/bad.md')
        .map((item) => item.banned),
    ).toEqual(['clip']);
  });

  it('exempts markup class names without hiding banned prose beside them', async () => {
    const checker = await loadGlossaryCheckerModule();
    expect(
      checker
        .scanGlossaryText(
          [
            '<div class="clip">Remove the clip from this message.</div>',
            '<span class="scene"></span>',
            '',
          ].join('\n'),
          'docs/markup.md',
        )
        .map((item) => [item.lineNumber, item.banned, item.canonical]),
    ).toEqual([[1, 'clip', 'segment']]);
  });
});

describe('scanGlossaryRepository (fixture repository)', () => {
  it('reports docs prose, CLI literals, finding messages and registry hints', async () => {
    const checker = await loadGlossaryCheckerModule();
    withFixtureRepository((root) => {
      mkdirSync(join(root, 'docs/adr'), { recursive: true });
      writeFileSync(
        join(root, 'docs/guide.md'),
        [
          '# Guide',
          'A clip in docs prose is banned.',
          '',
          'A `clip` in a code span is masked.',
          '',
          '```text',
          'clip inside a fence is masked',
          '```',
          '',
          'The scene-change threshold is allowed.',
          '',
        ].join('\n'),
      );
      writeFileSync(join(root, 'docs/adr/0001-old.md'), 'An old clip decision is ignored.\n');
      mkdirSync(join(root, 'packages/cli/src'), { recursive: true });
      writeFileSync(
        join(root, 'packages/cli/src/command.ts'),
        [
          'export const label = `Render the clip to disk.`;',
          "export const flag = '--scene-threshold';",
          "export const path = 'broll/clip.mp4';",
          "export const reason = 'timeline-no-clips';",
          "export const token = 'Clip';",
          'export const markup = \'<div class="clip"></div>\';',
          '',
        ].join('\n'),
      );
      mkdirSync(join(root, 'packages/core/src/findings'), { recursive: true });
      writeFileSync(
        join(root, 'packages/core/src/findings/registry.ts'),
        "export const entries = [{ code: 'CR-X001', hint: 'Run cutwright to fix the clip hint.' }];\n",
      );
      mkdirSync(join(root, 'packages/nodes/src'), { recursive: true });
      writeFileSync(
        join(root, 'packages/nodes/src/failure.ts'),
        "export function failure() { return { message: 'The measured timeline has an unusable clip here.' }; }\n",
      );

      const findings = checker.scanGlossaryRepository(root);
      expect(findings.map((item) => [item.filePath, item.banned, item.canonical])).toEqual([
        ['docs/guide.md', 'clip', 'segment'],
        ['packages/cli/src/command.ts', 'clip', 'segment'],
        ['packages/core/src/findings/registry.ts', 'clip', 'segment'],
        ['packages/nodes/src/failure.ts', 'clip', 'segment'],
      ]);
      expect(findings[0]?.lineNumber).toBe(2);
    });
  });

  it('reports banned synonyms in Python finding and CLI strings but not docstrings', async () => {
    const checker = await loadGlossaryCheckerModule();
    withFixtureRepository((root) => {
      mkdirSync(join(root, 'py/tools/segment/src/segment'), { recursive: true });
      writeFileSync(
        join(root, 'py/tools/segment/src/segment/cutwright_node.py'),
        [
          '"""A clip in a module docstring is ignored."""',
          '',
          'def handler(args: object) -> str:',
          '    """A scene in a function docstring is ignored too."""',
          '    # A clip in a comment is ignored.',
          '    hint = "or drop the cue ranges to track the whole clip."',
          '    help_text = "box in clip pixels"',
          '    technical = "clips.json"',
          '    flag = "--scene-threshold"',
          '    filter_expr = f"select=\'gt(scene,0.3)\',showinfo"',
          '    label = "clip"',
          '    return f"{hint} {help_text} {label} {technical} {flag} {filter_expr} {args.clip}"',
          '',
        ].join('\n'),
      );

      const findings = checker.scanGlossaryRepository(root);
      expect(
        findings.map((item) => [item.filePath, item.lineNumber, item.banned, item.canonical]),
      ).toEqual([
        ['py/tools/segment/src/segment/cutwright_node.py', 6, 'clip', 'segment'],
        ['py/tools/segment/src/segment/cutwright_node.py', 7, 'clip', 'segment'],
      ]);
    });
  });
});

describe('scripts/ci.sh glossary wiring', () => {
  it('invokes node scripts/check-glossary.mjs', () => {
    const ciScript = readFileSync(join(repoRoot, 'scripts/ci.sh'), 'utf8');
    expect(ciScript).toMatch(/(?:^|\n)\s*node scripts\/check-glossary\.mjs\s*(?:\n|$)/);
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
