import { mkdirSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';

import { benchHostKey } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

import {
  asArray,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  repoRoot,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Runs `lint --json` once against a target and returns the parsed envelope
 * plus the exit code.
 *
 * @param args - Lint arguments after the subcommand name.
 * @param cwd - Working directory for the run.
 * @returns The exit code and the parsed envelope.
 */
async function lintJson(
  args: readonly string[],
  cwd: string,
): Promise<{ exitCode: number; envelope: ReturnType<typeof parseEnvelopeJson> }> {
  const captured = captureCli({ cwd });
  const exitCode = await runCli(['lint', ...args, '--json'], captured.io);
  return { exitCode, envelope: parseEnvelopeJson(captured.stdoutText()) };
}

/**
 * Builds a fake install root holding the real base presets and one
 * bench report that fails the taraneh quality check, so a lint test
 * can place the bench on disk under `bench/` and drive the preset
 * engine lint through the CLI with that root as `repoRoot`.
 *
 * @param host - Host key stamped inside the bench report.
 * @param benchFileName - File name of the report under `bench/`.
 * @returns The fake install root, to remove with `removeTempDir`.
 */
function fakeInstallRootWithFailedBench(host: string, benchFileName: string): string {
  const fakeRoot = makeTempDir();
  symlinkSync(join(repoRoot, 'presets'), join(fakeRoot, 'presets'));
  writeTextFile(
    join(fakeRoot, 'bench', benchFileName),
    JSON.stringify({
      host,
      entries: [{ node: 'transcribe', engine: 'taraneh', qualityPass: false }],
    }),
  );
  return fakeRoot;
}

describe('cutwright lint: valid workspaces', () => {
  it('passes examples/reel-min with a valid envelope', async () => {
    const { exitCode, envelope } = await lintJson(['examples/reel-min'], repoRoot);
    expect(exitCode).toBe(0);
    expect(envelope.command).toBe('lint');
    expect(envelope.ok).toBe(true);
    expect(envelope.findings).toEqual([]);
    const filesChecked = asArray(resultRecord(envelope).filesChecked, 'filesChecked').map((entry) =>
      basename(String(entry)),
    );
    expect(filesChecked).toContain('cutwright.workspace.yaml');
    expect(filesChecked).toContain('reel.yaml');
    expect(filesChecked).toContain('edit.yaml');
    expect(filesChecked).toContain('script.yaml');
  });

  it('passes examples/story-min with a valid envelope', async () => {
    const { exitCode, envelope } = await lintJson(['examples/story-min'], repoRoot);
    expect(exitCode).toBe(0);
    expect(envelope.ok).toBe(true);
    expect(envelope.findings).toEqual([]);
  });

  it('lints a libass story with the install fonts directory', async () => {
    // Same contract as plan (task P3.08 review, finding 4): lint
    // passes the install assets/fonts folder from the CLI repo root,
    // so a libass preset lints clean instead of surfacing CR-E4601.
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/story',
          'creator:',
          '  id: demo',
          'captions:',
          '  engine: libass',
          '  style: band',
          '  font: Vazirmatn',
          '  weight: 800',
          '  words: [3, 5]',
          '  position:',
          '    marginV: 165',
          '',
        ].join('\n'),
        editYaml: [
          'version: 1',
          'kind: story',
          'preset: demo/reel',
          'title: Libass story lint',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 3.6',
          'export:',
          '  - story',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses a libass story when the install fonts folder holds no fonts', async () => {
    // Same contract as plan (task P3.08 review round 2, finding 7):
    // lint must refuse CR-E4601 with the setup hint when the install
    // assets/fonts folder is empty, instead of passing a burn that
    // would silently fall back to a system font. The fake install
    // root symlinks the real base presets.
    const fixtureDir = makeTempDir();
    const fakeRoot = makeTempDir();
    try {
      symlinkSync(join(repoRoot, 'presets'), join(fakeRoot, 'presets'));
      mkdirSync(join(fakeRoot, 'assets', 'fonts'), { recursive: true });
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/story',
          'creator:',
          '  id: demo',
          'captions:',
          '  engine: libass',
          '  style: band',
          '  font: Vazirmatn',
          '  weight: 800',
          '  words: [3, 5]',
          '  position:',
          '    marginV: 165',
          '',
        ].join('\n'),
        editYaml: [
          'version: 1',
          'kind: story',
          'preset: demo/reel',
          'title: Libass story lint without fonts',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 3.6',
          'export:',
          '  - story',
          '',
        ].join('\n'),
      });
      const captured = captureCli({ cwd: fixtureDir, repoRoot: fakeRoot });
      const exitCode = await runCli(['lint', fixtureDir, '--json'], captured.io);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(exitCode).not.toBe(0);
      expect(envelope.ok).toBe(false);
      const fontsFinding = envelope.findings.find((item) => item.code === 'CR-E4601');
      expect(fontsFinding?.hint ?? '').toMatch(/setup\.sh/);
    } finally {
      removeTempDir(fixtureDir);
      removeTempDir(fakeRoot);
    }
  });

  it('reads the install fonts from CUTWRIGHT_FONTS_DIR when the override is set', async () => {
    // Part c of task P14.08: fonts are configuration. The fake install
    // root holds an empty assets/fonts folder, so lint would refuse
    // the libass story; pointing CUTWRIGHT_FONTS_DIR at the real
    // checkout fonts must let the same lint pass.
    const fixtureDir = makeTempDir();
    const fakeRoot = makeTempDir();
    try {
      symlinkSync(join(repoRoot, 'presets'), join(fakeRoot, 'presets'));
      mkdirSync(join(fakeRoot, 'assets', 'fonts'), { recursive: true });
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/story',
          'creator:',
          '  id: demo',
          'captions:',
          '  engine: libass',
          '  style: band',
          '  font: Vazirmatn',
          '  weight: 800',
          '  words: [3, 5]',
          '  position:',
          '    marginV: 165',
          '',
        ].join('\n'),
        editYaml: [
          'version: 1',
          'kind: story',
          'preset: demo/reel',
          'title: Libass story lint with configured fonts',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 3.6',
          'export:',
          '  - story',
          '',
        ].join('\n'),
      });
      const captured = captureCli({
        cwd: fixtureDir,
        repoRoot: fakeRoot,
        env: { CUTWRIGHT_FONTS_DIR: join(repoRoot, 'assets', 'fonts') },
      });
      const exitCode = await runCli(['lint', fixtureDir, '--json'], captured.io);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E4601');
    } finally {
      removeTempDir(fixtureDir);
      removeTempDir(fakeRoot);
    }
  });

  it('lints the current directory when no path is given', async () => {
    const { exitCode, envelope } = await lintJson([], join(repoRoot, 'examples/reel-min'));
    expect(exitCode).toBe(0);
    expect(envelope.findings).toEqual([]);
  });

  it('lints a single edit file path', async () => {
    const { exitCode, envelope } = await lintJson(['examples/reel-min/edit.yaml'], repoRoot);
    expect(exitCode).toBe(0);
    expect(envelope.findings).toEqual([]);
  });

  it('accepts an external segments file for an edit', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: External segments reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'segments: segments.yaml',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        extraFiles: {
          'segments.yaml':
            '- id: L01\n  source: A\n  in: 0.0\n  out: 4.2\n- id: L02\n  source: A\n  in: 5.0\n  out: 9.5\n',
        },
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

describe('cutwright lint: every finding at once', () => {
  it('reports all schema problems of a broken edit, sorted by line', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        // Missing `title` (CR-E1103) and an unknown key (CR-E1101): both
        // must come back in one run, not one error at a time.
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'bogus_key: true',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.ok).toBe(false);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E1101');
      expect(codes).toContain('CR-E1103');
      expect(envelope.findings.length).toBeGreaterThanOrEqual(2);
      const editLines = envelope.findings
        .filter((item) => item.location?.file?.endsWith('edit.yaml') === true)
        .map((item) => item.location?.line ?? 0);
      const sortedLines = [...editLines].sort((left, right) => left - right);
      expect(editLines).toEqual(sortedLines);
      const unknownKey = envelope.findings.find((item) => item.code === 'CR-E1101');
      expect(unknownKey?.location?.keyPath).toBe('bogus_key');
      expect(unknownKey?.hint).toContain('bogus_key');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a preset the edit names but the workspace does not have', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/nope',
          'title: Missing preset reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E1202');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a script file the edit names but that does not exist', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Missing script reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: missing-script.yaml',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        scriptYaml: '',
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const scriptFinding = envelope.findings.find((item) => item.code === 'CR-E8002');
      expect(scriptFinding?.location?.keyPath).toBe('script');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses a script reference that escapes the edit folder', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Escaping script reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: ../outside-script.yaml',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        scriptYaml: '',
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const escapeFinding = envelope.findings.find(
        (item) => item.code === 'CR-E1104' && item.location?.keyPath === 'script',
      );
      expect(escapeFinding).toBeDefined();
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses a segments reference that escapes the edit folder', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Escaping segments reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments: ../outside-segments.yaml',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        scriptYaml: '',
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const escapeFinding = envelope.findings.find(
        (item) => item.code === 'CR-E1104' && item.location?.keyPath === 'segments',
      );
      expect(escapeFinding).toBeDefined();
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses a workspace presets folder outside the workspace boundary', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        workspaceYaml: [
          'version: 1',
          'name: cli-fixture',
          'creators:',
          '  - demo',
          'paths:',
          '  presets: ../outside-presets',
          '  blocks: blocks',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const finding = envelope.findings.find(
        (item) => item.code === 'CR-E1104' && item.location?.keyPath === 'paths.presets',
      );
      expect(finding).toBeDefined();
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('accepts a workspace reached through a symlinked folder when blocks does not exist yet', async () => {
    // Regression (P14.08 swarm TMPDIR): the workspace folder may sit
    // under a symlinked temp root. The canonical workspace folder is
    // realpathed while a not-yet-created `blocks` folder cannot be, so
    // comparing the two raw prefixes falsely reports an escape.
    const realDir = makeTempDir();
    const linkDir = join(realDir, '..', `cutwright-cli-link-${basename(realDir)}`);
    try {
      writeWorkspaceFixture(realDir);
      symlinkSync(realDir, linkDir, 'dir');
      const { exitCode, envelope } = await lintJson([linkDir], linkDir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      const boundaryFinding = envelope.findings.find(
        (item) => item.location?.keyPath === 'paths.blocks',
      );
      expect(boundaryFinding).toBeUndefined();
    } finally {
      removeTempDir(realDir);
      removeTempDir(linkDir);
    }
  });

  it('refuses a script symlink that resolves outside the edit folder', async () => {
    const fixtureDir = makeTempDir();
    const outsideFile = join(
      fixtureDir,
      '..',
      `cutwright-outside-script-${basename(fixtureDir)}.yaml`,
    );
    try {
      writeWorkspaceFixture(fixtureDir, { scriptYaml: '' });
      writeTextFile(outsideFile, '- outside line\n');
      symlinkSync(outsideFile, join(fixtureDir, 'script.yaml'));
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const escapeFinding = envelope.findings.find(
        (item) => item.code === 'CR-E1104' && item.location?.keyPath === 'script',
      );
      expect(escapeFinding).toBeDefined();
    } finally {
      removeTempDir(fixtureDir);
      removeTempDir(outsideFile);
    }
  });

  it('reports an em dash in a caption override with its file line and key path', async () => {
    const fixtureDir = makeTempDir();
    try {
      const editLines = [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: Dash override reel',
        'sources:',
        '  - id: A',
        '    path: footage/fixture.mov',
        'script: script.yaml',
        'segments:',
        '  - id: L01',
        '    source: A',
        '    in: 0.0',
        '    out: 4.2',
        'captions:',
        '  overrides:',
        '    L01:',
        '      - [2, "سلام \u2014 دنیا", {highlight: {"دنیا": blue}}]',
        'export:',
        '  - reel',
        '',
      ];
      writeWorkspaceFixture(fixtureDir, { editYaml: editLines.join('\n') });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const dashFinding = envelope.findings.find((item) => item.code === 'CR-E5202');
      expect(dashFinding).toBeDefined();
      expect(dashFinding?.location?.file?.endsWith('edit.yaml')).toBe(true);
      expect(dashFinding?.location?.line).toBe(
        editLines.findIndex((line) => line.includes('\u2014')) + 1,
      );
      expect(dashFinding?.location?.keyPath).toBe('captions.overrides.L01[0][1]');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports an em dash in a script line with its file line and key path', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        scriptYaml: '- خط اول سالم است\n- خط دوم \u2014 بد است\n',
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const dashFinding = envelope.findings.find((item) => item.code === 'CR-E5202');
      expect(dashFinding).toBeDefined();
      expect(dashFinding?.location?.file?.endsWith('script.yaml')).toBe(true);
      expect(dashFinding?.location?.line).toBe(2);
      expect(dashFinding?.location?.keyPath).toBe('[1]');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('keeps dashes when the preset sets text.ban_dashes false (task P14.08)', async () => {
    const fixtureDir = makeTempDir();
    try {
      const editLines = [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: Dash allowed reel',
        'sources:',
        '  - id: A',
        '    path: footage/fixture.mov',
        'script: script.yaml',
        'segments:',
        '  - id: L01',
        '    source: A',
        '    in: 0.0',
        '    out: 4.2',
        'captions:',
        '  overrides:',
        '    L01:',
        '      - [2, "سلام \u2014 دنیا", {highlight: {"دنیا": blue}}]',
        'export:',
        '  - reel',
        '',
      ];
      // The fa fixture preset with the dash ban explicitly off: the same
      // em dashes the two tests above report must now pass lint.
      const presetYaml = [
        'version: 1',
        'extends: base/reel',
        'creator:',
        '  id: demo',
        'language:',
        '  ui: fa',
        '  digits: persian',
        '  latin_terms: latin',
        'text:',
        '  ban_dashes: false',
        '',
      ].join('\n');
      writeWorkspaceFixture(fixtureDir, {
        editYaml: editLines.join('\n'),
        presetYaml,
        scriptYaml: '- خط اول سالم است\n- خط دوم \u2014 بد است\n',
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(envelope.findings.find((item) => item.code === 'CR-E5202')).toBeUndefined();
      expect(exitCode).toBe(0);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a path that does not exist', async () => {
    const missingPath = join(makeTempDir(), 'no-such-place');
    const { exitCode, envelope } = await lintJson([missingPath], repoRoot);
    expect(exitCode).toBe(1);
    expect(envelope.command).toBe('lint');
    expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E8002']);
  });
});

describe('cutwright lint: script files validate against the script schema', () => {
  it('passes an object script with ids, split parts and a numeric id', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        scriptYaml: [
          '- id: 1',
          '  text: "سلام دنیا"',
          '  parts:',
          '    - {id: 1a, text: "سلام"}',
          '    - {id: 1b, text: "دنیا"}',
          '- plain second line',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await lintJson([join(fixtureDir, 'script.yaml')], fixtureDir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('rejects a blank script line at lint time', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        scriptYaml: '- "valid line"\n- "   "\n',
      });
      const { exitCode, envelope } = await lintJson([join(fixtureDir, 'script.yaml')], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E1104');
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

/**
 * Builds a two-minute-plus reel workspace in a directory: thirty segments
 * of five seconds each (150 seconds of timeline), the budget fixture the
 * lint performance test lints.
 *
 * @param directory - Fixture root to create.
 */
function writeTwoMinuteFixture(directory: string): void {
  const segmentLines: string[] = [];
  const scriptLines: string[] = [];
  for (let index = 0; index < 30; index += 1) {
    const startSeconds = index * 6;
    segmentLines.push(
      `  - id: L${String(index + 1).padStart(2, '0')}`,
      '    source: A',
      `    in: ${startSeconds.toFixed(1)}`,
      `    out: ${(startSeconds + 5).toFixed(1)}`,
    );
    scriptLines.push(`- Spoken line number ${String(index + 1)} of the budget fixture script.`);
  }
  writeWorkspaceFixture(directory, {
    editYaml: [
      'version: 1',
      'kind: reel',
      'preset: demo/reel',
      'title: Two minute budget reel',
      'sources:',
      '  - id: A',
      '    path: footage/fixture.mov',
      'script: script.yaml',
      'segments:',
      ...segmentLines,
      'export:',
      '  - reel',
      '',
    ].join('\n'),
    scriptYaml: `${scriptLines.join('\n')}\n`,
  });
}

describe('cutwright lint: performance budget', () => {
  it('lints a 2-minute spec with a median under 1000 ms', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeTwoMinuteFixture(fixtureDir);

      // One warm-up run so module loading is not timed as lint work.
      const warmCaptured = captureCli({ cwd: fixtureDir });
      expect(await runCli(['lint', fixtureDir, '--quiet'], warmCaptured.io)).toBe(0);

      const durationsMs: number[] = [];
      for (let runIndex = 0; runIndex < 5; runIndex += 1) {
        const captured = captureCli({ cwd: fixtureDir });
        const startedAt = performance.now();
        const exitCode = await runCli(['lint', fixtureDir, '--quiet'], captured.io);
        durationsMs.push(performance.now() - startedAt);
        expect(exitCode).toBe(0);
      }
      const sortedDurations = [...durationsMs].sort((left, right) => left - right);
      const medianMs = sortedDurations[2] ?? Number.POSITIVE_INFINITY;
      expect(
        medianMs,
        `lint durations ${durationsMs.map((value) => Math.round(value)).join(', ')} ms`,
      ).toBeLessThan(1000);
    } finally {
      removeTempDir(fixtureDir);
    }
  }, 60_000);
});

describe('cutwright lint: file roles', () => {
  it('lints single script, workspace and preset files by role', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const scriptRun = await lintJson([join(fixtureDir, 'script.yaml')], fixtureDir);
      expect(scriptRun.exitCode).toBe(0);
      const workspaceRun = await lintJson(
        [join(fixtureDir, 'cutwright.workspace.yaml')],
        fixtureDir,
      );
      expect(workspaceRun.exitCode).toBe(0);
      const presetRun = await lintJson(
        [join(repoRoot, 'examples/reel-min/presets/demo/reel.yaml')],
        fixtureDir,
      );
      expect(presetRun.exitCode).toBe(0);
      expect(presetRun.envelope.findings).toEqual([]);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a script file that is not a list of lines', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, { scriptYaml: 'title: not a list\n' });
      const { exitCode, envelope } = await lintJson([join(fixtureDir, 'script.yaml')], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E1102');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a file it cannot classify', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeTextFile(join(fixtureDir, 'notes.txt'), 'hello\n');
      const { exitCode, envelope } = await lintJson([join(fixtureDir, 'notes.txt')], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E1104']);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a folder with neither workspace nor edit', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeTextFile(join(fixtureDir, 'readme.txt'), 'nothing here\n');
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E8002');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports an invalid preset file in a workspace once', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: 'version: 1\nextends: base/reel\nbogus_key: true\ncreator:\n  id: demo\n',
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const unknownKeyFindings = envelope.findings.filter((item) => item.code === 'CR-E1101');
      expect(unknownKeyFindings.length).toBeGreaterThanOrEqual(1);
      // The preset is checked directly and again through the edit's preset
      // resolution; the user sees each distinct problem only once.
      const repeatMessages = unknownKeyFindings.map((item) => item.message);
      expect(new Set(repeatMessages).size).toBe(repeatMessages.length);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a missing external segments file at the segments key', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Missing segments reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments: missing-segments.yaml',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        scriptYaml: '',
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const segmentsFinding = envelope.findings.find((item) => item.code === 'CR-E8002');
      expect(segmentsFinding?.location?.keyPath).toBe('segments');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports an invalid external segments file in that file', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Broken segments reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments: segments.yaml',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        scriptYaml: '',
        extraFiles: { 'segments.yaml': '- id: L01\n  source: A\n  in: 0.0\n' },
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const segmentsFinding = envelope.findings.find((item) => item.code === 'CR-E1103');
      expect(segmentsFinding?.location?.file?.endsWith('segments.yaml')).toBe(true);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports an invalid workspace file', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, { workspaceYaml: 'version: 1\n' });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E1103');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('keeps the committed reel-min fixture lintable from a copied path', async () => {
    // A cheap guard that lint does not depend on the checkout layout: the
    // copied workspace resolves its base preset from the CLI install, not
    // from a path relative to the copy.
    const fixtureDir = makeTempDir();
    try {
      writeTextFile(join(fixtureDir, 'marker.txt'), 'copy target\n');
      const { exitCode, envelope } = await lintJson(
        [join(repoRoot, 'examples/reel-min')],
        fixtureDir,
      );
      expect(exitCode).toBe(0);
      expect(envelope.findings).toEqual([]);
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});

describe('cutwright lint: preset engine choices (task P8.01)', () => {
  it('reports an unknown nodes engine with a did-you-mean hint from the fixture preset', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/reel',
          'creator:',
          '  id: demo',
          'nodes:',
          '  transcribe:',
          '    engine: tarane',
          '    device: auto',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await lintJson([fixtureDir], fixtureDir);

      expect(exitCode).toBe(1);
      const engineFinding = envelope.findings.find((item) => item.code === 'CR-E1210');
      expect(engineFinding).toBeDefined();
      expect(engineFinding?.hint).toContain('taraneh');
      expect(engineFinding?.location?.keyPath).toBe('nodes.transcribe.engine');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('fails lint when the chosen engine failed its bench check on this host', async () => {
    const fixtureDir = makeTempDir();
    const host = benchHostKey();
    const fakeRoot = fakeInstallRootWithFailedBench(host, `${host}.json`);
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/reel',
          'creator:',
          '  id: demo',
          'nodes:',
          '  transcribe:',
          '    engine: taraneh',
          '    device: auto',
          '',
        ].join('\n'),
      });
      const captured = captureCli({ cwd: fixtureDir, repoRoot: fakeRoot });
      const exitCode = await runCli(['lint', fixtureDir, '--json'], captured.io);
      const envelope = parseEnvelopeJson(captured.stdoutText());

      // F-90: choosing an engine whose quality check failed is a lint
      // error, so lint exits 1 instead of passing with a warning.
      expect(exitCode).toBe(1);
      const benchFinding = envelope.findings.find((item) => item.code === 'CR-E1212');
      expect(benchFinding).toBeDefined();
      expect(benchFinding?.severity).toBe('error');
      expect(benchFinding?.location?.keyPath).toBe('nodes.transcribe.engine');
    } finally {
      removeTempDir(fixtureDir);
      removeTempDir(fakeRoot);
    }
  });

  it('ignores a bench failure recorded for another host on disk', async () => {
    const fixtureDir = makeTempDir();
    const fakeRoot = fakeInstallRootWithFailedBench(
      'other-host--Other CPU',
      'other-host--Other CPU.json',
    );
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/reel',
          'creator:',
          '  id: demo',
          'nodes:',
          '  transcribe:',
          '    engine: taraneh',
          '    device: auto',
          '',
        ].join('\n'),
      });
      const captured = captureCli({ cwd: fixtureDir, repoRoot: fakeRoot });
      const exitCode = await runCli(['lint', fixtureDir, '--json'], captured.io);
      const envelope = parseEnvelopeJson(captured.stdoutText());

      expect(exitCode).toBe(0);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E1212');
    } finally {
      removeTempDir(fixtureDir);
      removeTempDir(fakeRoot);
    }
  });

  it('lint clean examples stay clean with the engine lint wired in', async () => {
    for (const example of ['examples/reel-min', 'examples/story-min']) {
      const { exitCode, envelope } = await lintJson([example], repoRoot);
      expect(exitCode, example).toBe(0);
      expect(envelope.findings, example).toEqual([]);
    }
  });
});
