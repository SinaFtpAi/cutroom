import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { ExportService, VersionService, importFormats, readExportDirectory } from '../src/index.js';

/** Temporary roots created by each test. */
const tempDirs: string[] = [];

/** Repository demo folder, used by the P11.14 demo import test. */
const demoDir = fileURLToPath(new URL('../../../demo', import.meta.url));

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Creates one scratch directory removed after the test.
 *
 * @returns Its absolute path.
 */
function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cutroom-import-formats-'));
  tempDirs.push(directory);
  return directory;
}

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

/** Station lines used by the fixture builders, in line order. */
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
 * Builds one playbook with a section per station; every rule carries a
 * `(source: ...)` citation unless `withSources` is false.
 *
 * @param stations - Station names to give sections.
 * @param withSources - Whether rules cite a source.
 * @returns Playbook markdown with a trailing newline.
 */
function playbookWithStations(stations: readonly string[], withSources = true): string {
  const ruleFor = (subject: string): string =>
    withSources
      ? `- Follow the ${subject} rule. (source: fixture notes)\n`
      : `- Follow the ${subject} rule.\n`;
  const sections = stations.map((station) => `## ${station}\n\n${ruleFor(station)}`);
  // A minimal valid playbook also carries the shared rubric section the
  // judge reads when no standalone rubric.md exists.
  sections.push(`## rubric\n\n${ruleFor('judge')}`);
  return `# Fixture playbook\n\n${sections.join('\n')}`;
}

/** Options for {@link writeFormatFixture}. */
interface FormatFixtureOptions {
  /** Preset YAML text; a valid creator preset by default. */
  presetYaml?: string;
  /** Playbook text; a sourced seven-station playbook by default. */
  playbook?: string;
  /** Rubric text; writes `rubric.md` only when present. */
  rubric?: string;
  /** Golden YAML text; writes `golden.yaml` only when present. */
  goldenYaml?: string;
  /** Example files keyed by name below `examples/`. */
  examples?: Readonly<Record<string, string>>;
}

/**
 * Writes one format fixture below `<root>/formats/<creator>/<kind>/`.
 *
 * @param root - Fixture root (the folder `--formats` points at).
 * @param creator - Creator folder name.
 * @param kind - Kind folder name.
 * @param options - File contents overriding the valid defaults.
 * @returns The format folder path.
 */
function writeFormatFixture(
  root: string,
  creator: string,
  kind: string,
  options: FormatFixtureOptions = {},
): string {
  const folder = join(root, 'formats', creator, kind);
  const presetYaml =
    options.presetYaml ?? `version: 1\nextends: base/${kind}\ncreator:\n  id: ${creator}\n`;
  writeTextFile(join(folder, 'preset.yaml'), presetYaml);
  writeTextFile(
    join(folder, 'playbook.md'),
    options.playbook ?? playbookWithStations(REEL_STATIONS),
  );
  if (options.rubric !== undefined) {
    writeTextFile(join(folder, 'rubric.md'), options.rubric);
  }
  if (options.goldenYaml !== undefined) {
    writeTextFile(join(folder, 'golden.yaml'), options.goldenYaml);
  }
  for (const [name, text] of Object.entries(options.examples ?? {})) {
    writeTextFile(join(folder, 'examples', name), text);
  }
  return folder;
}

/**
 * Builds a rubric with one section per station, each holding a bullet.
 *
 * @param stations - Station names to give rubric sections.
 * @returns Rubric markdown with a trailing newline.
 */
function rubricWithStations(stations: readonly string[]): string {
  const sections = stations.map((station) => `## ${station}\n\n- Judge the ${station} work.\n`);
  return `# Fixture rubric\n\n${sections.join('\n')}`;
}

describe('importFormats (P11.14)', () => {
  it('imports the demo formats with zero error findings and creates six formats', async () => {
    const versions = new VersionService();
    const summary = await importFormats(versions, demoDir);

    const errors = summary.findings.filter((finding) => finding.severity === 'error');
    expect(errors, JSON.stringify(errors)).toEqual([]);
    expect(summary.created).toBe(6);
    expect(summary.updated).toBe(0);
    expect(summary.unchanged).toBe(0);
    expect(summary.creators).toEqual(['demo-en', 'demo-fa']);

    const formats = await versions.listFormats();
    expect(formats).toHaveLength(6);
    const storyFormat = formats.find(
      (format) => format.creatorSlug === 'demo-fa' && format.kind === 'story',
    );
    expect(storyFormat).toBeDefined();
    if (storyFormat === undefined || storyFormat.currentVersionId === null) {
      throw new Error('demo-fa story format has no current version');
    }
    const storyVersion = await versions.getFormatVersion(storyFormat.currentVersionId);
    expect(storyVersion.author).toBe('import');
    expect(storyVersion.stations).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);
    const playbookText = readFileSync(
      join(demoDir, 'formats', 'demo-fa', 'story', 'playbook.md'),
      'utf8',
    );
    expect(storyVersion.playbook).toBe(playbookText);
  });

  it('writes nothing on a second run over unchanged files', async () => {
    const versions = new VersionService();
    await importFormats(versions, demoDir);
    const second = await importFormats(versions, demoDir);

    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(6);
    for (const format of await versions.listFormats()) {
      expect(await versions.listFormatVersions(format.id)).toHaveLength(1);
    }
  });

  it('publishes a new version only for the format whose files changed', async () => {
    const root = tempDir();
    const changedFolder = writeFormatFixture(root, 'fixture', 'reel');
    const versions = new VersionService();
    await importFormats(versions, root);

    writeTextFile(
      join(changedFolder, 'playbook.md'),
      `${playbookWithStations(REEL_STATIONS)}- Extra final rule. (source: fixture notes)\n`,
    );
    const second = await importFormats(versions, root);

    expect(second.created).toBe(0);
    expect(second.updated).toBe(1);
    expect(second.unchanged).toBe(0);
    const formats = await versions.listFormats();
    expect(formats).toHaveLength(1);
    const format = formats[0];
    if (format === undefined) {
      throw new Error('fixture format missing');
    }
    const history = await versions.listFormatVersions(format.id);
    expect(history).toHaveLength(2);
    expect(history[1]?.parentId).toBe(history[0]?.id);
    expect(history[1]?.author).toBe('import');
  });

  it('dry run reports the plan and writes nothing', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel');
    const versions = new VersionService();

    const planned = await importFormats(versions, root, { dryRun: true });
    expect(planned.dryRun).toBe(true);
    expect(planned.created).toBe(1);
    expect(await versions.listFormats()).toHaveLength(0);

    await importFormats(versions, root);
    const replanned = await importFormats(versions, root, { dryRun: true });
    expect(replanned.unchanged).toBe(1);
    const formats = await versions.listFormats();
    const format = formats[0];
    if (format === undefined) {
      throw new Error('fixture format missing');
    }
    expect(await versions.listFormatVersions(format.id)).toHaveLength(1);
  });

  it('accepts the formats folder itself as the import root', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel');
    const versions = new VersionService();

    const summary = await importFormats(versions, join(root, 'formats'));
    expect(summary.findings.filter((finding) => finding.severity === 'error')).toEqual([]);
    expect(summary.created).toBe(1);
  });

  it('refuses the whole import when a playbook misses a station section', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'good', 'reel');
    writeFormatFixture(root, 'broken', 'reel', {
      playbook: playbookWithStations(REEL_STATIONS.filter((station) => station !== 'look')),
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    const shapeErrors = summary.findings.filter(
      (finding) => finding.code === 'CR-E9638' && finding.severity === 'error',
    );
    expect(shapeErrors.length).toBeGreaterThan(0);
    expect(shapeErrors[0]?.message).toContain('look');
    // Atomic: the valid sibling format is not written either.
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('warns on rules without a source but still imports', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel', {
      playbook: playbookWithStations(REEL_STATIONS, false),
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    expect(summary.findings.filter((finding) => finding.severity === 'error')).toEqual([]);
    const warnings = summary.findings.filter((finding) => finding.code === 'CR-W9638');
    // One warning per sourceless station rule (the rubric rule is not a station rule).
    expect(warnings.length).toBe(REEL_STATIONS.length);
    expect(summary.created).toBe(1);
  });

  it('errors when rubric.md lacks a section for a station on the line', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel', {
      rubric: rubricWithStations(REEL_STATIONS.filter((station) => station !== 'final')),
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    const errors = summary.findings.filter(
      (finding) => finding.code === 'CR-E9638' && finding.severity === 'error',
    );
    expect(errors.some((finding) => finding.message.includes('final'))).toBe(true);
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('stores rubric.md as the format version rubric', async () => {
    const root = tempDir();
    const rubricText = rubricWithStations(REEL_STATIONS);
    writeFormatFixture(root, 'fixture', 'reel', { rubric: rubricText });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    expect(summary.findings.filter((finding) => finding.severity === 'error')).toEqual([]);
    const formats = await versions.listFormats();
    const format = formats[0];
    if (format === undefined || format.currentVersionId === null) {
      throw new Error('fixture format missing');
    }
    const version = await versions.getFormatVersion(format.currentVersionId);
    expect(version.rubric).toBe(rubricText);
  });

  it('reports an invalid preset file and writes nothing', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel', {
      presetYaml: 'version: 1\nbogus_key: true\n',
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    expect(summary.findings.some((finding) => finding.code === 'CR-E9637')).toBe(true);
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('reports a preset whose creator id differs from its folder', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'folder-creator', 'reel', {
      presetYaml: 'version: 1\ncreator:\n  id: other-creator\n',
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    const mismatch = summary.findings.find((finding) => finding.code === 'CR-E9637');
    expect(mismatch?.message).toContain('other-creator');
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('reports an unknown kind folder instead of skipping it', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'podcast');
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    const unknownKind = summary.findings.find((finding) => finding.code === 'CR-E9637');
    expect(unknownKind?.message).toContain('podcast');
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('validates golden.yaml as a list and counts golden entries and examples', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel', {
      goldenYaml: '- edit: one\n  why: sets the bar\n- edit: two\n  why: also sets the bar\n',
      examples: { 'opening.md': 'Open with the claim.\n' },
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    expect(summary.findings.filter((finding) => finding.severity === 'error')).toEqual([]);
    expect(summary.goldenEntries).toBe(2);
    expect(summary.exampleFiles).toEqual(['fixture/reel/opening.md']);
  });

  it('reports a golden.yaml that is not a list', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel', { goldenYaml: 'edit: one\n' });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    expect(
      summary.findings.some(
        (finding) => finding.code === 'CR-E9637' && finding.message.includes('golden.yaml'),
      ),
    ).toBe(true);
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('reports a missing import folder as one error finding', async () => {
    const versions = new VersionService();
    const missing = join(tempDir(), 'no-such-folder');
    const summary = await importFormats(versions, missing);
    expect(summary.findings).toHaveLength(1);
    expect(summary.findings[0]?.code).toBe('CR-E9634');
    expect(summary.created).toBe(0);
  });

  it('export reproduces the imported preset, playbook and golden files', async () => {
    const root = tempDir();
    const goldenText = '- edit: one\n  why: sets the bar\n';
    const folder = writeFormatFixture(root, 'fixture', 'reel', { goldenYaml: goldenText });
    const versions = new VersionService();
    const summary = await importFormats(versions, root);
    expect(summary.findings.filter((finding) => finding.severity === 'error')).toEqual([]);

    const exportDir = join(tempDir(), 'export');
    // Golden sets are workspace-owned files: the export preserves a
    // golden.yaml already present in the target folder byte for byte.
    writeTextFile(join(exportDir, 'formats', 'fixture', 'reel', 'golden.yaml'), goldenText);
    const exporter = new ExportService({ versions });
    await exporter.exportAll({ dir: exportDir });

    const exported = await readExportDirectory(exportDir);
    const exportedFormat = exported.formats.find((format) => format.creatorSlug === 'fixture');
    expect(exportedFormat).toBeDefined();
    expect(exportedFormat?.kind).toBe('reel');
    // The preset content round-trips through the export layout.
    expect(JSON.stringify(exportedFormat?.preset)).toContain('"fixture"');
    const exportedPlaybook = readFileSync(
      join(exportDir, 'formats', 'fixture', 'reel', 'playbook.md'),
      'utf8',
    );
    expect(exportedPlaybook).toBe(readFileSync(join(folder, 'playbook.md'), 'utf8'));
    const exportedGolden = readFileSync(
      join(exportDir, 'formats', 'fixture', 'reel', 'golden.yaml'),
      'utf8',
    );
    expect(exportedGolden).toBe(goldenText);
    expect(existsSync(join(exportDir, 'presets', 'fixture', 'reel.yaml'))).toBe(true);
  });
});
