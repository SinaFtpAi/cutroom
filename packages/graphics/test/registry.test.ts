import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CutwrightError, finding } from '@cutwright/core';
import { stringifyYamlValue } from '@cutwright/schema';

import { scaffoldBlockManifest } from '../src/manifest.js';
import type { RegistryAdder } from '../src/registry.js';
import {
  addRegistryBlock,
  buildRegistryManifest,
  discoverBlocks,
  findInstalledComposition,
  lintBlock,
  lintBlocks,
  scaffoldBlock,
  summarizeBlocks,
} from '../src/registry.js';

import { withTempDir } from './support.js';

/**
 * Writes one block folder (manifest plus composition) below a blocks root.
 *
 * @param blocksRoot - Folder holding block groups.
 * @param relativeDir - Block folder path relative to the root, such as
 *   `series/counter`.
 * @param manifest - Manifest data, or raw YAML text when a test needs a
 *   broken manifest.
 * @param compositionText - Composition file text; omitted when empty
 *   string.
 */
function writeBlock(
  blocksRoot: string,
  relativeDir: string,
  manifest: unknown,
  compositionText: string,
): void {
  const directory = join(blocksRoot, relativeDir);
  mkdirSync(directory, { recursive: true });
  const manifestText = typeof manifest === 'string' ? manifest : stringifyYamlValue(manifest);
  writeFileSync(join(directory, 'block.yaml'), manifestText, 'utf8');
  if (compositionText !== '') {
    writeFileSync(join(directory, 'index.html'), compositionText, 'utf8');
  }
}

/** Composition text that uses the scaffolded `title` variable only. */
const TITLE_COMPOSITION = [
  '<!doctype html>',
  `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Hello"}]'>`,
  '<body>',
  '<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
  '<div id="title" class="clip" data-start="0" data-duration="2" data-track-index="1" data-var-text="title">Hello</div>',
  '</div>',
  '</body>',
  '</html>',
  '',
].join('\n');

describe('discoverBlocks', () => {
  it('loads built-in, workspace, and registry blocks with their sources', async () => {
    await withTempDir((directory) => {
      const builtinDir = join(directory, 'builtin-blocks');
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        builtinDir,
        'series/counter',
        {
          ...scaffoldBlockManifest('series/counter'),
          description: 'Built-in counter.',
        },
        TITLE_COMPOSITION,
      );
      writeBlock(
        workspaceDir,
        'captions/band',
        { ...scaffoldBlockManifest('captions/band'), description: 'Band captions.' },
        TITLE_COMPOSITION,
      );
      writeBlock(
        workspaceDir,
        'registry/lt-clean-bar',
        { ...scaffoldBlockManifest('registry/lt-clean-bar'), description: 'Lower third.' },
        TITLE_COMPOSITION,
      );

      const discovered = discoverBlocks(
        { builtinBlocksDir: builtinDir, workspaceBlocksDir: workspaceDir },
        {},
      );
      expect(discovered.findings).toEqual([]);
      expect(discovered.blocks.map((block) => `${block.name}:${block.source}`)).toEqual([
        'captions/band:workspace',
        'registry/lt-clean-bar:registry',
        'series/counter:builtin',
      ]);

      const summaries = summarizeBlocks(discovered.blocks);
      expect(summaries.map((summary) => summary.name)).toEqual([
        'captions/band',
        'registry/lt-clean-bar',
        'series/counter',
      ]);
      const counter = summaries.find((summary) => summary.name === 'series/counter');
      expect(counter?.description).toBe('Built-in counter.');
      expect(counter?.layers).toEqual(['front']);
      expect(counter?.variables.map((variable) => variable.id)).toEqual(['title']);
    });
  });

  it('lets a workspace block shadow a built-in block of the same name', async () => {
    await withTempDir((directory) => {
      const builtinDir = join(directory, 'builtin-blocks');
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        builtinDir,
        'series/counter',
        { ...scaffoldBlockManifest('series/counter'), description: 'Built-in counter.' },
        TITLE_COMPOSITION,
      );
      writeBlock(
        workspaceDir,
        'series/counter',
        { ...scaffoldBlockManifest('series/counter'), description: 'Workspace counter.' },
        TITLE_COMPOSITION,
      );
      const discovered = discoverBlocks(
        { builtinBlocksDir: builtinDir, workspaceBlocksDir: workspaceDir },
        {},
      );
      expect(discovered.findings).toEqual([]);
      expect(discovered.blocks).toHaveLength(1);
      expect(discovered.blocks[0]?.source).toBe('workspace');
      expect(discovered.blocks[0]?.manifest?.description).toBe('Workspace counter.');
    });
  });

  it('reports duplicate names inside one source and keeps the first folder', async () => {
    await withTempDir((directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      // Two folders claim the name series/counter: the second folder's
      // manifest name is rewritten, which also mismatches its folder; the
      // duplicate finding itself must name the extra folder.
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const otherManifest = {
        ...scaffoldBlockManifest('series/counter'),
        name: 'series/counter',
      };
      writeBlock(workspaceDir, 'other/counter', otherManifest, TITLE_COMPOSITION);
      const discovered = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {});
      // The first folder wins; the later claim is reported, not listed.
      expect(discovered.blocks).toHaveLength(1);
      expect(
        discovered.findings.some(
          (item) => item.code === 'CR-E1104' && item.message.includes('Duplicate block name'),
        ),
      ).toBe(true);
    });
  });

  it('keeps broken manifests as entries carrying their findings', async () => {
    await withTempDir((directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/broken',
        'version: 1\nname: series/broken\nbogus: true\n',
        TITLE_COMPOSITION,
      );
      const discovered = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {});
      expect(discovered.blocks).toHaveLength(1);
      expect(discovered.blocks[0]?.manifest).toBeUndefined();
      expect(discovered.blocks[0]?.findings.map((item) => item.code)).toContain('CR-E1101');
      // Broken blocks never reach the list summaries.
      expect(summarizeBlocks(discovered.blocks)).toEqual([]);
    });
  });

  it('excludes semantically invalid blocks from list summaries', async () => {
    await withTempDir((directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      // The manifest loads, but its name mismatches its folder, so it is
      // broken for listing purposes even though a manifest object exists.
      writeBlock(
        workspaceDir,
        'series/counter',
        { ...scaffoldBlockManifest('series/counter'), name: 'series/other' },
        TITLE_COMPOSITION,
      );
      const discovered = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {});
      expect(discovered.blocks).toHaveLength(1);
      expect(discovered.blocks[0]?.manifest).toBeDefined();
      expect(discovered.blocks[0]?.findings.length).toBeGreaterThan(0);
      expect(summarizeBlocks(discovered.blocks)).toEqual([]);
    });
  });

  it('returns nothing for absent roots', () => {
    const discovered = discoverBlocks(
      { builtinBlocksDir: '/definitely/not/here', workspaceBlocksDir: '/also/not/here' },
      {},
    );
    expect(discovered).toEqual({ blocks: [], findings: [] });
  });
});

describe('lintBlock', () => {
  it('passes a clean block with a clean hyperframes lint', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      expect(block).toBeDefined();
      if (block === undefined) {
        return;
      }
      const findings = await lintBlock(block, () =>
        Promise.resolve({
          status: 'ran',
          ok: true,
          findings: [],
        }),
      );
      expect(findings).toEqual([]);
    });
  });

  it('reports a missing composition at the manifest composition key', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(workspaceDir, 'series/counter', scaffoldBlockManifest('series/counter'), '');
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.code).toBe('CR-E8002');
      expect(findings[0]?.location?.keyPath).toBe('composition');
      expect(findings[0]?.message).toContain('index.html');
      expect(findings[0]?.hint).toContain('block.yaml');
    });
  });

  it('reports variables used in the composition but not declared in the manifest', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const composition = TITLE_COMPOSITION.replace(
        'data-var-text="title"',
        'data-var-text="title" data-var-text2="missing"',
      ).replace('</body>', '<p style="color: var(--accent)">x</p>\n</body>');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      const messages = findings.map((item) => item.message).join('\n');
      expect(messages).toContain("uses variable 'missing'");
      expect(messages).toContain("uses variable 'accent'");
      const accent = findings.find((item) => item.message.includes("'accent'"));
      expect(accent?.location?.file?.endsWith('index.html')).toBe(true);
      expect(accent?.location?.line).toBeGreaterThan(1);
    });
  });

  it('reports variables declared in the manifest but never used', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const manifest = {
        ...scaffoldBlockManifest('series/counter'),
        variables: [
          { id: 'title', type: 'string', default: 'Hello' },
          { id: 'unused', type: 'number', default: 1 },
        ],
      };
      writeBlock(workspaceDir, 'series/counter', manifest, TITLE_COMPOSITION);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain('never uses it');
      expect(findings[0]?.message).toContain("'unused'");
      expect(findings[0]?.location?.keyPath).toBe('variables[1].id');
    });
  });

  it('rejects reads of the removed Cutwright vars path at lint (P5.14)', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const manifest = {
        ...scaffoldBlockManifest('series/counter'),
        variables: [{ id: 'anything', type: 'string' }],
      };
      const composition = '<script>render(window.__CUTWRIGHT__.vars);</script>\n';
      writeBlock(workspaceDir, 'series/counter', manifest, composition);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      // Task P5.14 removed the vars path one way only: even a dynamic
      // read now fails lint with a finding that names the native fix.
      // The dynamic read still silences the unused-variable check, so
      // this refusal is the only finding.
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain('__CUTWRIGHT__.vars');
      expect(findings[0]?.hint).toContain('data-variable-values');
    });
  });

  it('rejects a bare removed-vars object beside a direct read at lint (P5.14)', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const manifest = {
        ...scaffoldBlockManifest('series/counter'),
        variables: [
          { id: 'title', type: 'string', default: 'Hello' },
          { id: 'other', type: 'string' },
        ],
      };
      // `other` is read only through the bare vars object; the direct
      // `title` read beside it must not mask that dynamic path. Both
      // removed-path reads are refused (task P5.14), one finding per
      // read, and no other finding fires: `title` is declared and used,
      // and the dynamic path silences the unused check for `other`.
      const composition = [
        '<script>',
        'const title = window.__CUTWRIGHT__.vars.title;',
        'const allVars = window.__CUTWRIGHT__.vars;',
        'const other = allVars.other;',
        '</script>',
        '',
      ].join('\n');
      writeBlock(workspaceDir, 'series/counter', manifest, composition);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(2);
      expect(findings.every((item) => item.message.includes('__CUTWRIGHT__.vars'))).toBe(true);
    });
  });

  it('reports a getVariables() destructure variable the manifest does not declare', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const composition = [
        '<script>',
        'const { title, missing } = window.__hyperframes.getVariables();',
        'el.textContent = title + missing;',
        '</script>',
        '',
      ].join('\n');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain("uses variable 'missing'");
      expect(findings[0]?.message).toContain('does not declare');
    });
  });

  it('reports a manifest variable a getVariables() destructure never reads', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const manifest = {
        ...scaffoldBlockManifest('series/counter'),
        variables: [
          { id: 'title', type: 'string', default: 'Hello' },
          { id: 'unused', type: 'string' },
        ],
      };
      const composition = [
        '<script>',
        'const { title } = window.__hyperframes.getVariables();',
        'el.textContent = title;',
        '</script>',
        '',
      ].join('\n');
      writeBlock(workspaceDir, 'series/counter', manifest, composition);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain("'unused'");
      expect(findings[0]?.message).toContain('never uses it');
    });
  });

  it('reports a composition declaration the manifest does not declare', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const composition = TITLE_COMPOSITION.replace(
        '{"id":"title","type":"string","label":"Title","default":"Hello"}',
        '{"id":"wrong","type":"string","label":"Wrong","default":"Hello"}',
      );
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      const declarationFinding = findings.find((item) => item.message.includes("'wrong'"));
      expect(declarationFinding?.message).toContain('declares variable');
      expect(declarationFinding?.location?.file?.endsWith('index.html')).toBe(true);
      expect(declarationFinding?.hint).toContain('block.yaml');
    });
  });

  it('reports a used manifest variable the composition does not declare', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const manifest = {
        ...scaffoldBlockManifest('series/counter'),
        variables: [
          { id: 'title', type: 'string', default: 'Hello' },
          { id: 'from', type: 'number', default: 0 },
        ],
      };
      // TITLE_COMPOSITION declares only `title`; the extra data-var binding
      // reads `from` without the composition declaring it.
      const composition = TITLE_COMPOSITION.replace(
        '</div>\n</body>',
        '<p data-var-text="from">0</p>\n</div>\n</body>',
      );
      writeBlock(workspaceDir, 'series/counter', manifest, composition);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain("'from'");
      expect(findings[0]?.message).toContain('does not declare it in data-composition-variables');
      expect(findings[0]?.location?.keyPath).toBe('variables[1].id');
    });
  });

  it('compares declared types and defaults against the manifest variables', async () => {
    // Regression (finding 7): a manifest `number` variable and a
    // composition `string` declaration with the same id used to pass,
    // because only ids were compared. Types and defaults must agree
    // at the corresponding manifest key.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const manifest = {
        ...scaffoldBlockManifest('series/counter'),
        variables: [{ id: 'count', type: 'number', default: 3 }],
      };
      const composition = [
        `<html data-composition-variables='[{"id":"count","type":"string","default":"three"}]'>`,
        '<body><p data-var-text="count">three</p></body>',
        '',
      ].join('\n');
      writeBlock(workspaceDir, 'series/counter', manifest, composition);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      const typeFinding = findings.find((item) => item.location?.keyPath === 'variables[0].type');
      expect(typeFinding?.message).toContain("'count'");
      expect(typeFinding?.message).toContain('number');
      expect(typeFinding?.message).toContain('string');
      const defaultFinding = findings.find(
        (item) => item.location?.keyPath === 'variables[0].default',
      );
      expect(defaultFinding?.message).toContain("'count'");
      expect(defaultFinding?.message).toContain('default');
    });
  });

  it('refuses a composition that is a symlink escaping the block folder', async () => {
    // Regression (finding 6): containment compared lexical paths, so
    // a symlinked composition read (and linted) a file outside the
    // block. The canonical target must stay inside the block folder;
    // an escaping composition is refused without being read or linted.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const blockDir = join(workspaceDir, 'series/counter');
      writeBlock(workspaceDir, 'series/counter', scaffoldBlockManifest('series/counter'), '');
      const outsideFile = join(directory, 'outside.html');
      writeFileSync(
        outsideFile,
        TITLE_COMPOSITION.replace('data-var-text="title"', 'data-var-text="undeclared"'),
        'utf8',
      );
      symlinkSync(outsideFile, join(blockDir, 'index.html'));
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      let runnerCalls = 0;
      const findings = await lintBlock(block, () => {
        runnerCalls += 1;
        return Promise.resolve({ status: 'ran', ok: true, findings: [] });
      });
      expect(runnerCalls).toBe(0);
      expect(findings.map((item) => item.message).join('\n')).toContain('outside');
      expect(findings.map((item) => item.message).join('\n')).not.toContain('undeclared');
    });
  });

  it('flags fetch in a referenced script and refuses remote script sources', async () => {
    // Regression (finding 4): only inline text was scanned, so a
    // referenced script could fetch freely and a remote script src
    // pulled code from the network unchecked.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const composition = TITLE_COMPOSITION.replace(
        '</body>',
        '<script src="motion.js"></script>\n<script src="https://cdn.example.com/x.js"></script>\n</body>',
      );
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      writeFileSync(
        join(workspaceDir, 'series/counter/motion.js'),
        'const frame = 1;\nfetch("/api");\n',
        'utf8',
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      const fetchFinding = findings.find(
        (item) => item.code === 'CR-E6102' && item.message.includes('fetch'),
      );
      expect(fetchFinding?.location?.file?.endsWith('motion.js')).toBe(true);
      expect(fetchFinding?.location?.line).toBe(2);
      const remoteFinding = findings.find((item) => item.message.includes('remote script'));
      expect(remoteFinding?.code).toBe('CR-E6102');
    });
  });

  it('resolves a script beside a compositions/ composition before the block root', async () => {
    // Regression (Codex R2 finding 3): registry compositions live
    // under compositions/, and HyperFrames resolves a relative
    // script src beside the composition HTML first. Checking the
    // block root first (and silently skipping a miss there) missed
    // the sibling script entirely; a clean decoy at the root must
    // not shadow the offending sibling.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const blockDir = join(workspaceDir, 'registry/lt-clean-bar');
      const compositionsDir = join(blockDir, 'compositions');
      mkdirSync(compositionsDir, { recursive: true });
      const manifest = {
        ...scaffoldBlockManifest('registry/lt-clean-bar'),
        composition: 'compositions/lt-clean-bar.html',
      };
      writeFileSync(join(blockDir, 'block.yaml'), stringifyYamlValue(manifest), 'utf8');
      const composition = TITLE_COMPOSITION.replace(
        '</body>',
        '<script src="motion.js"></script>\n</body>',
      );
      writeFileSync(join(compositionsDir, 'lt-clean-bar.html'), composition, 'utf8');
      writeFileSync(join(compositionsDir, 'motion.js'), 'const jitter = Math.random();\n', 'utf8');
      writeFileSync(join(blockDir, 'motion.js'), 'const frame = 1;\n', 'utf8');
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      const randomFinding = findings.find(
        (item) => item.code === 'CR-E6102' && item.message.includes('Math.random'),
      );
      expect(randomFinding?.location?.file?.endsWith(join('compositions', 'motion.js'))).toBe(true);
    });
  });

  it('reports a manifest variable missing from declarations when access is dynamic', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const manifest = {
        ...scaffoldBlockManifest('series/counter'),
        variables: [
          { id: 'title', type: 'string', default: 'Hello' },
          { id: 'extra', type: 'string' },
        ],
      };
      const composition = [
        `<html data-composition-variables='[{"id":"title","type":"string","default":"Hello"}]'>`,
        '<script>render(window.__hyperframes.getVariables());</script>',
        '',
      ].join('\n');
      writeBlock(workspaceDir, 'series/counter', manifest, composition);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain("'extra'");
      expect(findings[0]?.message).toContain('does not declare it in data-composition-variables');
    });
  });

  it('reports a variable only declared in the composition but never read', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      // The declaration names `title`, but nothing binds or reads it, so
      // the declaration alone must not count as a use.
      const composition = [
        `<div data-composition-variables='[{"id":"title","type":"string","default":"Hello"}]'>`,
        '</div>',
        '',
      ].join('\n');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain("'title'");
      expect(findings[0]?.message).toContain('never uses it');
    });
  });

  it('does not treat host data-variable-values keys as this block variables', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      // data-variable-values sets values for an embedded child, so its
      // keys are not variables of this block and must not be reported
      // as undeclared here.
      const composition = TITLE_COMPOSITION.replace(
        '</body>',
        '<div data-variable-values=\'{"childOnly":1}\'></div>\n</body>',
      );
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      expect(await lintBlock(block)).toEqual([]);
    });
  });

  it('maps hyperframes lint findings onto precise block findings', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlocks([block], () =>
        Promise.resolve({
          status: 'ran',
          ok: false,
          findings: [
            {
              severity: 'error',
              code: 'video_missing_muted',
              message: 'A timed video needs muted or data-has-audio.',
              fixHint: 'Add muted to the video element.',
              line: 4,
              column: 2,
            },
          ],
        }),
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]?.code).toBe('CR-E1104');
      expect(findings[0]?.message).toContain('[video_missing_muted]');
      expect(findings[0]?.hint).toContain('Add muted');
      expect(findings[0]?.location?.line).toBe(4);
    });
  });

  it('maps a timed-out hyperframes runner onto the timeout finding code', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block, () =>
        Promise.resolve({
          status: 'failed',
          detail: 'pnpm timed out after 120000 ms',
          timedOut: true,
        }),
      );
      expect(findings.map((item) => item.code)).toEqual(['CR-E2002']);
      expect(findings[0]?.message).toContain('timed out');
      expect(findings[0]?.message).toContain('120000 ms');
    });
  });

  it('reports a hyperframes runner that could not run at all', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block, () =>
        Promise.resolve({
          status: 'failed',
          detail: 'pnpm is not available',
        }),
      );
      expect(findings.map((item) => item.code)).toEqual(['CR-E2001']);
      expect(findings[0]?.hint).toContain('doctor');
    });
  });

  it('rejects a block that uses Math.random', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const composition = TITLE_COMPOSITION.replace(
        '</body>',
        '<script>const jitter = Math.random();</script>\n</body>',
      );
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings).toHaveLength(1);
      // CR-E6102 is the registered nondeterminism code (P5.02 review
      // finding 5); CR-E6101 stays reserved for P5.03 cue variables.
      expect(findings[0]?.code).toBe('CR-E6102');
      expect(findings[0]?.message).toContain('uses Math.random');
      expect(findings[0]?.message).toContain('nondeterministic');
      expect(findings[0]?.hint).toContain('seeded');
      expect(findings[0]?.hint).toContain('window.__CUTWRIGHT_RUNTIME__.random(seed)()');
      expect(findings[0]?.location?.file?.endsWith('index.html')).toBe(true);
      expect(findings[0]?.location?.line).toBe(7);
      expect(findings[0]?.data).toMatchObject({ block: 'series/counter', api: 'Math.random' });
    });
  });

  it('rejects every wall-clock API in one composition at once', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const composition = TITLE_COMPOSITION.replace(
        '</body>',
        [
          '<script>',
          'const a = Date.now();',
          'const b = new Date();',
          'const d = Date();',
          'const c = performance.now();',
          '</script>',
          '</body>',
        ].join('\n'),
      );
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      const apis = findings.map((item) => item.data?.api);
      expect(apis).toEqual(['Date.now', 'new Date', 'Date()', 'performance.now']);
      expect(findings.map((item) => item.code)).toEqual([
        'CR-E6102',
        'CR-E6102',
        'CR-E6102',
        'CR-E6102',
      ]);
      expect(findings.map((item) => item.location?.line)).toEqual([8, 9, 10, 11]);
    });
  });

  it('passes a block that derives values from the frame and a seeded random', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const composition = TITLE_COMPOSITION.replace(
        '</body>',
        [
          '<script>',
          'const frame = window.__CUTWRIGHT__.frame;',
          'const seeded = window.__CUTWRIGHT_RUNTIME__.random(frame)();',
          '</script>',
          '</body>',
        ].join('\n'),
      );
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        composition,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      expect(await lintBlock(block)).toEqual([]);
    });
  });
});

describe('scaffoldBlock', () => {
  it('writes a block that discovers and lints clean', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const result = scaffoldBlock(workspaceDir, 'series/counter');
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(existsSync(result.manifestFile)).toBe(true);
      expect(existsSync(result.compositionFile)).toBe(true);
      const discovered = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {});
      expect(discovered.findings).toEqual([]);
      expect(discovered.blocks).toHaveLength(1);
      const [block] = discovered.blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      expect(await lintBlock(block)).toEqual([]);
    });
  });

  it('refuses to overwrite an existing block folder', async () => {
    await withTempDir((directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      expect(scaffoldBlock(workspaceDir, 'series/counter').ok).toBe(true);
      const refused = scaffoldBlock(workspaceDir, 'series/counter');
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.findings[0]?.code).toBe('CR-E1104');
        expect(refused.findings[0]?.message).toContain('already exists');
      }
    });
  });

  it('rejects invalid names and the reserved registry group with usage findings', async () => {
    await withTempDir((directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      for (const badName of ['../escape', 'Series/Counter', 'a/b/c']) {
        const refused = scaffoldBlock(workspaceDir, badName);
        expect(refused.ok, badName).toBe(false);
        if (!refused.ok) {
          expect(refused.findings.map((item) => item.code)).toContain('CR-E8001');
        }
      }
      const registryRefused = scaffoldBlock(workspaceDir, 'registry/lt-clean-bar');
      expect(registryRefused.ok).toBe(false);
      if (!registryRefused.ok) {
        expect(registryRefused.findings[0]?.hint).toContain('blocks add');
      }
      // Nothing was written for the refused names.
      expect(existsSync(join(workspaceDir, 'registry'))).toBe(false);
    });
  });

  it('refuses to scaffold through a group symlink that escapes the blocks folder', async () => {
    // Regression (finding 6): the destination check was lexical, so a
    // symlinked group folder let `blocks new` write outside the
    // workspace blocks tree.
    await withTempDir((directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const outsideDir = join(directory, 'outside');
      mkdirSync(workspaceDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      symlinkSync(outsideDir, join(workspaceDir, 'series'), 'dir');
      const refused = scaffoldBlock(workspaceDir, 'series/counter');
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.findings[0]?.message).toContain('outside');
      }
      expect(readdirSync(outsideDir)).toEqual([]);
    });
  });
});

describe('addRegistryBlock', () => {
  const registryComposition = [
    '<!doctype html>',
    `<html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"Hi"},{"id":"level","type":"number","default":2}]'>`,
    '<body><div id="root" data-composition-id="lt" data-start="0" data-duration="3" data-width="1080" data-height="1920">',
    '<h1 class="clip" data-start="0" data-duration="3" data-track-index="1" data-var-text="title">x</h1>',
    '<p data-var-text="level">1</p>',
    '</div></body></html>',
    '',
  ].join('\n');

  it('builds a completed manifest from the installed composition declarations', () => {
    const manifest = buildRegistryManifest(
      'lt-clean-bar',
      'compositions/lt-clean-bar.html',
      registryComposition,
    );
    expect(manifest.name).toBe('registry/lt-clean-bar');
    expect(manifest.composition).toBe('compositions/lt-clean-bar.html');
    expect(manifest.variables).toEqual([
      { id: 'title', type: 'string', default: 'Hi', description: 'Title' },
      { id: 'level', type: 'number', default: 2 },
    ]);
  });

  it('runs the adder, keeps installed files, and writes block.yaml', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (name, targetDir) => {
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, `${name}.html`), registryComposition, 'utf8');
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.name).toBe('registry/lt-clean-bar');
      expect(result.compositionRelativePath).toBe('compositions/lt-clean-bar.html');
      expect(existsSync(result.manifestFile)).toBe(true);
      const discovered = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {});
      expect(discovered.blocks.map((block) => `${block.name}:${block.source}`)).toEqual([
        'registry/lt-clean-bar:registry',
      ]);
      const [block] = discovered.blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      expect(await lintBlock(block)).toEqual([]);
    });
  });

  it('removes the partial folder when the adder fails', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (_name, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(join(targetDir, 'partial.html'), '<p>x</p>', 'utf8');
        return Promise.resolve({ status: 'failed', detail: 'network is down' });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings.map((item) => item.code)).toEqual(['CR-E2001']);
        expect(result.findings[0]?.message).toContain('network is down');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'lt-clean-bar'))).toBe(false);
    });
  });

  it('refuses a name whose target folder already exists without calling the adder', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      mkdirSync(join(workspaceDir, 'registry', 'lt-clean-bar'), { recursive: true });
      let adderCalls = 0;
      const adder: RegistryAdder = () => {
        adderCalls += 1;
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      expect(adderCalls).toBe(0);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('already exists');
      }
    });
  });

  it('rejects names that are not a single registry slug', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = () => Promise.resolve({ status: 'added' });
      for (const badName of ['group/name', '../escape', 'Has Spaces']) {
        const result = await addRegistryBlock(workspaceDir, badName, adder);
        expect(result.ok, badName).toBe(false);
        if (!result.ok) {
          expect(result.findings.map((item) => item.code)).toContain('CR-E8001');
        }
      }
    });
  });

  it('reports when the adder installs no composition file and cleans up', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (_name, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('did not install a composition');
      }
      expect(readdirSync(join(workspaceDir, 'registry'))).toEqual([]);
    });
  });

  it('maps a timed-out adder onto the timeout finding code and cleans up', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (_name, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        return Promise.resolve({
          status: 'failed',
          detail: 'pnpm timed out after 180000 ms',
          timedOut: true,
        });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings.map((item) => item.code)).toEqual(['CR-E2002']);
        expect(result.findings[0]?.message).toContain('timed out');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'lt-clean-bar'))).toBe(false);
    });
  });

  it('refuses a components tag install reported by installed names', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (_name, targetDir) => {
        const componentsDir = join(targetDir, 'compositions', 'components');
        mkdirSync(componentsDir, { recursive: true });
        writeFileSync(join(componentsDir, 'comp-a.html'), registryComposition, 'utf8');
        writeFileSync(join(componentsDir, 'comp-b.html'), registryComposition, 'utf8');
        return Promise.resolve({ status: 'added', installedNames: ['comp-a', 'comp-b'] });
      };
      const result = await addRegistryBlock(workspaceDir, 'effects', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('several blocks');
        expect(result.findings[0]?.hint).toContain('individual');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'effects'))).toBe(false);
    });
  });

  it('refuses several component files when the adder reports no installed names', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (_name, targetDir) => {
        const componentsDir = join(targetDir, 'compositions', 'components');
        mkdirSync(componentsDir, { recursive: true });
        writeFileSync(join(componentsDir, 'comp-a.html'), registryComposition, 'utf8');
        writeFileSync(join(componentsDir, 'comp-b.html'), registryComposition, 'utf8');
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'effects', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('several blocks');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'effects'))).toBe(false);
    });
  });

  it('refuses a tag install that drops several compositions at once', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (_name, targetDir) => {
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, 'one.html'), registryComposition, 'utf8');
        writeFileSync(join(compositionsDir, 'two.html'), registryComposition, 'utf8');
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'captions', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('several blocks');
        expect(result.findings[0]?.hint).toContain('individual');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'captions'))).toBe(false);
    });
  });

  it('keeps a successful concurrent add when the other call fails late', async () => {
    // Regression (finding 1): both calls checked the destination
    // before writing into it, so a late failure removed the folder
    // the successful call had just published. Each call now stages
    // in its own directory, publishes atomically with no clobber,
    // and cleans up only its own staging directory.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      let callNumber = 0;
      const adder: RegistryAdder = async (name, targetDir) => {
        callNumber += 1;
        const thisCall = callNumber;
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, `${name}.html`), registryComposition, 'utf8');
        if (thisCall === 2) {
          // The second call fails only after the first has finished.
          await new Promise((resolveDelay) => {
            setTimeout(resolveDelay, 30);
          });
          return { status: 'failed', detail: 'late network failure' };
        }
        return { status: 'added' };
      };
      const first = addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      const second = addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult.ok).toBe(true);
      expect(secondResult.ok).toBe(false);
      const blockDir = join(workspaceDir, 'registry', 'lt-clean-bar');
      expect(existsSync(join(blockDir, 'block.yaml'))).toBe(true);
      expect(existsSync(join(blockDir, 'compositions', 'lt-clean-bar.html'))).toBe(true);
      expect(readFileSync(join(blockDir, 'block.yaml'), 'utf8')).toContain('registry/lt-clean-bar');
      // No staging leftovers: the registry folder holds only the block.
      expect(readdirSync(join(workspaceDir, 'registry'))).toEqual(['lt-clean-bar']);
    });
  });

  it('refuses an add through a registry symlink that escapes the blocks folder', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const outsideDir = join(directory, 'outside');
      mkdirSync(workspaceDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      symlinkSync(outsideDir, join(workspaceDir, 'registry'), 'dir');
      let adderCalls = 0;
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', () => {
        adderCalls += 1;
        return Promise.resolve({ status: 'added' });
      });
      expect(result.ok).toBe(false);
      expect(adderCalls).toBe(0);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('outside');
      }
      expect(readdirSync(outsideDir)).toEqual([]);
    });
  });
});

describe('discovery edge cases', () => {
  it('skips hidden and dependency folders and loads a root-level manifest', async () => {
    await withTempDir((directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        '.hidden/secret',
        scaffoldBlockManifest('counter'),
        TITLE_COMPOSITION,
      );
      writeBlock(
        workspaceDir,
        'node_modules/pkg',
        scaffoldBlockManifest('counter'),
        TITLE_COMPOSITION,
      );
      writeFileSync(
        join(workspaceDir, 'block.yaml'),
        stringifyYamlValue(scaffoldBlockManifest('counter')),
        'utf8',
      );
      writeFileSync(join(workspaceDir, 'index.html'), TITLE_COMPOSITION, 'utf8');
      const discovered = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {});
      expect(discovered.blocks.map((block) => block.name)).toEqual(['counter']);
      expect(discovered.blocks[0]?.expectedName).toBe('');
      // A root-level manifest still loads, but lint refuses the layout:
      // the block has no folder named after it for cues to find.
      expect(discovered.blocks[0]?.findings.map((item) => item.message).join('\n')).toContain(
        'directly in the blocks folder',
      );
    });
  });
});

describe('lintBlock edge cases', () => {
  it('stops at an escaping composition path after the semantic finding', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        { ...scaffoldBlockManifest('series/counter'), composition: '../outside.html' },
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block);
      expect(findings.map((item) => item.message).join('\n')).toContain('stay inside');
      expect(findings.map((item) => item.code)).not.toContain('CR-E8002');
    });
  });

  it('returns only the load findings for a block with a broken manifest', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(workspaceDir, 'series/broken', 'version: 1\nbogus: true\n', TITLE_COMPOSITION);
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block, () =>
        Promise.resolve({ status: 'ran', ok: true, findings: [] }),
      );
      expect(findings.map((item) => item.code)).toContain('CR-E1101');
    });
  });

  it('propagates a CutwrightError thrown by the hyperframes runner', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const runnerError = new CutwrightError(
        finding('CR-E2001', { message: 'pnpm config is broken.' }),
      );
      const findings = await lintBlock(block, () => Promise.reject(runnerError));
      expect(findings.map((item) => item.message)).toContain('pnpm config is broken.');
    });
  });

  it('turns a generic runner throw into a process finding', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block, () => Promise.reject(new Error('spawn blew up')));
      expect(findings.map((item) => item.code)).toContain('CR-E2001');
      expect(findings.map((item) => item.message).join('\n')).toContain('spawn blew up');
    });
  });

  it('synthesises a finding when hyperframes fails without reporting one', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      writeBlock(
        workspaceDir,
        'series/counter',
        scaffoldBlockManifest('series/counter'),
        TITLE_COMPOSITION,
      );
      const [block] = discoverBlocks({ workspaceBlocksDir: workspaceDir }, {}).blocks;
      if (block === undefined) {
        throw new Error('expected one discovered block');
      }
      const findings = await lintBlock(block, () =>
        Promise.resolve({ status: 'ran', ok: false, findings: [] }),
      );
      expect(findings.map((item) => item.message).join('\n')).toContain('failed for block');
    });
  });
});

describe('scaffold and add failure paths', () => {
  it('reports a scaffold failure when the blocks path is a file', async () => {
    await withTempDir((directory) => {
      const filePath = join(directory, 'not-a-folder');
      writeFileSync(filePath, 'x', 'utf8');
      const result = scaffoldBlock(filePath, 'series/counter');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings.map((item) => item.code)).toContain('CR-E8004');
      }
    });
  });

  it('builds registry variables from direct uses when nothing is declared', () => {
    const manifest = buildRegistryManifest(
      'bare-block',
      'compositions/bare-block.html',
      '<p data-var-text="headline">x</p>\n<p style="color: var(--tone)">y</p>\n',
    );
    expect(manifest.variables).toEqual([
      { id: 'headline', type: 'string', description: "Value for 'headline' set by the cue." },
      { id: 'tone', type: 'string', description: "Value for 'tone' set by the cue." },
    ]);
  });

  it('finds the shallowest installed composition and reports a missing folder as none', async () => {
    await withTempDir((directory) => {
      mkdirSync(join(directory, 'deep', 'deeper'), { recursive: true });
      writeFileSync(join(directory, 'deep', 'deeper', 'late.html'), 'x', 'utf8');
      writeFileSync(join(directory, 'early.html'), 'x', 'utf8');
      expect(findInstalledComposition(directory, 'whatever')?.relativePath).toBe('early.html');
      expect(findInstalledComposition(join(directory, 'absent'), 'whatever')).toBeUndefined();
    });
  });

  it('propagates a CutwrightError thrown by the adder and cleans up', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = () =>
        Promise.reject(
          new CutwrightError(finding('CR-E2001', { message: 'registry unreachable.' })),
        );
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('registry unreachable.');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'lt-clean-bar'))).toBe(false);
    });
  });

  it('turns a generic adder throw into a process finding and cleans up', async () => {
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (_name, targetDir) => {
        mkdirSync(targetDir, { recursive: true });
        return Promise.reject(new Error('add exploded'));
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings.map((item) => item.code)).toEqual(['CR-E2001']);
        expect(result.findings[0]?.message).toContain('add exploded');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'lt-clean-bar'))).toBe(false);
    });
  });

  it('removes staging when the adder installs its own block.yaml, so a retry can succeed', async () => {
    // Regression (Codex R2 finding 1): a late manifest failure used
    // to publish the staging folder and then return an error, so the
    // next add refused the destination even though no usable
    // manifest had been generated. The staging folder is removed on
    // every failure and nothing is published before the generated
    // manifest is ready.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const adder: RegistryAdder = (name, targetDir) => {
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, `${name}.html`), TITLE_COMPOSITION, 'utf8');
        writeFileSync(join(targetDir, 'block.yaml'), 'version: 1\n', 'utf8');
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('already installed a block.yaml');
      }
      const blockDir = join(workspaceDir, 'registry', 'lt-clean-bar');
      expect(existsSync(blockDir)).toBe(false);
      expect(readdirSync(join(workspaceDir, 'registry'))).toEqual([]);
      // A retry with a well-behaved adder installs cleanly.
      const retryAdder: RegistryAdder = (name, targetDir) => {
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, `${name}.html`), TITLE_COMPOSITION, 'utf8');
        return Promise.resolve({ status: 'added' });
      };
      const retry = await addRegistryBlock(workspaceDir, 'lt-clean-bar', retryAdder);
      expect(retry.ok).toBe(true);
      expect(existsSync(join(blockDir, 'block.yaml'))).toBe(true);
    });
  });

  it('removes staging after a late composition-read failure, so a retry can succeed', async () => {
    // Regression (Codex R2 finding 1): the composition-read failure
    // after a successful install published the staging folder before
    // returning its error, blocking every retry.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const unreadableAdder: RegistryAdder = (name, targetDir) => {
        // A directory where the composition file should be makes the
        // post-install read fail (EISDIR).
        mkdirSync(join(targetDir, 'compositions', `${name}.html`), { recursive: true });
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', unreadableAdder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('Cannot read installed composition');
      }
      expect(existsSync(join(workspaceDir, 'registry', 'lt-clean-bar'))).toBe(false);
      expect(readdirSync(join(workspaceDir, 'registry'))).toEqual([]);
      const retryAdder: RegistryAdder = (name, targetDir) => {
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, `${name}.html`), TITLE_COMPOSITION, 'utf8');
        return Promise.resolve({ status: 'added' });
      };
      const retry = await addRegistryBlock(workspaceDir, 'lt-clean-bar', retryAdder);
      expect(retry.ok).toBe(true);
    });
  });

  it('preserves a destination folder created after the existence check', async () => {
    // Regression (Codex R2 finding 1): renaming the staging folder
    // onto an existing empty destination replaces that folder on
    // POSIX, so a destination created after this call's existence
    // check (even an empty one) must survive untouched.
    await withTempDir(async (directory) => {
      const workspaceDir = join(directory, 'ws-blocks');
      const destinationDir = join(workspaceDir, 'registry', 'lt-clean-bar');
      const adder: RegistryAdder = (name, targetDir) => {
        const compositionsDir = join(targetDir, 'compositions');
        mkdirSync(compositionsDir, { recursive: true });
        writeFileSync(join(compositionsDir, `${name}.html`), TITLE_COMPOSITION, 'utf8');
        // A concurrent creator claims the destination (empty) after
        // this call's existence check but before publish.
        mkdirSync(destinationDir, { recursive: true });
        return Promise.resolve({ status: 'added' });
      };
      const result = await addRegistryBlock(workspaceDir, 'lt-clean-bar', adder);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.findings[0]?.message).toContain('already exists');
      }
      expect(readdirSync(destinationDir)).toEqual([]);
      expect(readdirSync(join(workspaceDir, 'registry'))).toEqual(['lt-clean-bar']);
    });
  });
});
