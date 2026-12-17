import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { stringifyYamlValue } from '@cutwright/schema';

import {
  ExportService,
  VersionService,
  importExportDirectory,
  importFormats,
  readExportDirectory,
} from '../src/index.js';
import type { FormatVersionRecord } from '../src/index.js';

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
  const directory = mkdtempSync(join(tmpdir(), 'cutwright-import-formats-'));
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
 * Builds one playbook with a section per station and a nested rubric
 * section with one subsection per station; every rule carries a
 * `(source: ...)` citation unless `withSources` is false.
 *
 * @param stations - Station names to give playbook sections.
 * @param withSources - Whether rules cite a source.
 * @param rubricStations - Station names to give rubric subsections.
 * @returns Playbook markdown with a trailing newline.
 */
function playbookWithStations(
  stations: readonly string[],
  withSources = true,
  rubricStations: readonly string[] = stations,
): string {
  const ruleFor = (subject: string): string =>
    withSources
      ? `- Follow the ${subject} rule. (source: fixture notes)\n`
      : `- Follow the ${subject} rule.\n`;
  const sections = stations.map((station) => `## ${station}\n\n${ruleFor(station)}`);
  const rubricSections = rubricStations.map(
    (station) => `### ${station}\n\n${ruleFor(`judge ${station}`)}`,
  );
  sections.push(`## rubric\n\n${rubricSections.join('\n')}`);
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

/**
 * Reads the only current format version in a service.
 *
 * @param versions - Service holding exactly one format.
 * @returns Its current version.
 */
async function onlyFormatVersion(versions: VersionService): Promise<FormatVersionRecord> {
  const formats = await versions.listFormats();
  expect(formats).toHaveLength(1);
  const format = formats[0];
  if (format === undefined || format.currentVersionId === null) {
    throw new Error('fixture format missing');
  }
  return versions.getFormatVersion(format.currentVersionId);
}

describe('importFormats (P11.14)', () => {
  it('imports the demo formats with zero findings and creates six formats', async () => {
    const versions = new VersionService();
    const summary = await importFormats(versions, demoDir);

    expect(summary.findings, JSON.stringify(summary.findings)).toEqual([]);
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

    expect(second.findings).toEqual([]);
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(6);
    for (const format of await versions.listFormats()) {
      expect(await versions.listFormatVersions(format.id)).toHaveLength(1);
    }
  });

  it('publishes a new version only for the format whose files changed', async () => {
    const root = tempDir();
    const changedFolder = writeFormatFixture(root, 'alpha', 'reel');
    writeFormatFixture(root, 'beta', 'reel');
    const versions = new VersionService();
    const first = await importFormats(versions, root);
    expect(first.findings).toEqual([]);
    expect(first.created).toBe(2);

    const changedPlaybook = playbookWithStations(REEL_STATIONS).replace(
      '- Follow the final rule. (source: fixture notes)',
      '- Follow the final rule. (source: fixture notes)\n- Extra final rule. (source: fixture notes)',
    );
    writeTextFile(join(changedFolder, 'playbook.md'), changedPlaybook);
    const second = await importFormats(versions, root);

    expect(second.created).toBe(0);
    expect(second.updated).toBe(1);
    expect(second.unchanged).toBe(1);
    const outcomes = new Map(
      second.formats.map((format) => [`${format.creatorSlug}/${format.kind}`, format.action]),
    );
    expect(outcomes.get('alpha/reel')).toBe('updated');
    expect(outcomes.get('beta/reel')).toBe('unchanged');
    const formats = await versions.listFormats();
    expect(formats).toHaveLength(2);
    const alpha = formats.find((format) => format.creatorSlug === 'alpha');
    const beta = formats.find((format) => format.creatorSlug === 'beta');
    if (alpha === undefined || beta === undefined) {
      throw new Error('fixture formats missing');
    }
    const alphaHistory = await versions.listFormatVersions(alpha.id);
    expect(alphaHistory).toHaveLength(2);
    expect(alphaHistory[1]?.parentId).toBe(alphaHistory[0]?.id);
    expect(alphaHistory[1]?.author).toBe('import');
    expect(await versions.listFormatVersions(beta.id)).toHaveLength(1);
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
    expect(summary.findings).toEqual([]);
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

  it('blocks the import when a station rule has no source', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel', {
      playbook: playbookWithStations(REEL_STATIONS, false),
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    const shapeErrors = summary.findings.filter((finding) => finding.code === 'CR-E9638');
    expect(shapeErrors).toHaveLength(REEL_STATIONS.length);
    expect(shapeErrors.every((finding) => finding.message.includes('has no source'))).toBe(true);
    expect(summary.created).toBe(0);
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('refuses a playbook rubric that misses a station section', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'fixture', 'reel', {
      playbook: playbookWithStations(
        REEL_STATIONS,
        true,
        REEL_STATIONS.filter((station) => station !== 'final'),
      ),
    });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    const errors = summary.findings.filter(
      (finding) => finding.code === 'CR-E9638' && finding.severity === 'error',
    );
    expect(errors.some((finding) => finding.message.includes('final'))).toBe(true);
    expect(await versions.listFormats()).toHaveLength(0);
  });

  it('rejects duplicate and empty station sections in a playbook rubric', async () => {
    const emptyRoot = tempDir();
    const basePlaybook = playbookWithStations(REEL_STATIONS);
    writeFormatFixture(emptyRoot, 'fixture', 'reel', {
      playbook: basePlaybook.replace(
        '### look\n\n- Follow the judge look rule. (source: fixture notes)\n',
        '### look\n',
      ),
    });
    const emptySummary = await importFormats(new VersionService(), emptyRoot);
    const emptyError = emptySummary.findings.find(
      (finding) => finding.code === 'CR-E9638' && finding.message.includes('empty'),
    );
    expect(emptyError?.message).toContain('look');

    const duplicateRoot = tempDir();
    writeFormatFixture(duplicateRoot, 'fixture', 'reel', {
      playbook: `${basePlaybook}\n### script\n\n- Judge the script again.\n`,
    });
    const duplicateSummary = await importFormats(new VersionService(), duplicateRoot);
    const duplicateError = duplicateSummary.findings.find(
      (finding) => finding.code === 'CR-E9638' && finding.message.includes('repeats'),
    );
    expect(duplicateError?.message).toContain('script');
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

  it('rejects duplicate and empty station sections in rubric.md', async () => {
    const duplicateRoot = tempDir();
    writeFormatFixture(duplicateRoot, 'fixture', 'reel', {
      rubric: `${rubricWithStations(REEL_STATIONS)}\n## script\n\n- Judge the script again.\n`,
    });
    const duplicateSummary = await importFormats(new VersionService(), duplicateRoot);
    const duplicateError = duplicateSummary.findings.find(
      (finding) => finding.code === 'CR-E9638' && finding.message.includes('repeats'),
    );
    expect(duplicateError?.message).toContain('script');

    const emptyRoot = tempDir();
    writeFormatFixture(emptyRoot, 'fixture', 'reel', {
      rubric: rubricWithStations(REEL_STATIONS).replace(
        '## look\n\n- Judge the look work.\n',
        '## look\n\n',
      ),
    });
    const emptySummary = await importFormats(new VersionService(), emptyRoot);
    const emptyError = emptySummary.findings.find(
      (finding) => finding.code === 'CR-E9638' && finding.message.includes('empty'),
    );
    expect(emptyError?.message).toContain('look');
  });

  it('stores rubric.md as the format version rubric', async () => {
    const root = tempDir();
    const rubricText = rubricWithStations(REEL_STATIONS);
    writeFormatFixture(root, 'fixture', 'reel', { rubric: rubricText });
    const versions = new VersionService();

    const summary = await importFormats(versions, root);
    expect(summary.findings).toEqual([]);
    const version = await onlyFormatVersion(versions);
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
    expect(summary.findings).toEqual([]);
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

  it('imports, exports, then re-imports preset, playbook, rubric and golden content', async () => {
    const root = tempDir();
    const playbookText = playbookWithStations(REEL_STATIONS);
    const rubricText = rubricWithStations(REEL_STATIONS);
    const goldenText = '- edit: one\n  why: sets the bar\n';
    writeFormatFixture(root, 'fixture', 'reel', {
      playbook: playbookText,
      rubric: rubricText,
      goldenYaml: goldenText,
    });
    const first = new VersionService();
    const firstSummary = await importFormats(first, root);
    expect(firstSummary.findings).toEqual([]);
    const firstVersion = await onlyFormatVersion(first);

    const exportDir = join(tempDir(), 'export');
    await new ExportService({ versions: first }).exportAll({ dir: exportDir });
    expect(readFileSync(join(exportDir, 'formats', 'fixture', 'reel', 'playbook.md'), 'utf8')).toBe(
      playbookText,
    );
    expect(readFileSync(join(exportDir, 'formats', 'fixture', 'reel', 'rubric.md'), 'utf8')).toBe(
      rubricText,
    );
    expect(readFileSync(join(exportDir, 'formats', 'fixture', 'reel', 'golden.yaml'), 'utf8')).toBe(
      goldenText,
    );

    const second = new VersionService();
    const secondSummary = await importFormats(second, exportDir);
    expect(secondSummary.findings).toEqual([]);
    expect(secondSummary.created).toBe(1);
    expect(secondSummary.goldenEntries).toBe(1);
    const secondVersion = await onlyFormatVersion(second);
    expect(secondVersion.preset).toEqual(firstVersion.preset);
    expect(secondVersion.playbook).toBe(firstVersion.playbook);
    expect(secondVersion.rubric).toBe(firstVersion.rubric);
    expect(secondVersion.golden).toBe(goldenText);
  });

  it('round-trips empty golden sets idempotently through export and re-import', async () => {
    const emptyDemoDir = tempDir();
    cpSync(join(demoDir, 'formats'), join(emptyDemoDir, 'formats'), {
      recursive: true,
      filter: (source) => !source.endsWith('golden.yaml'),
    });
    const versions = new VersionService();
    const first = await importFormats(versions, emptyDemoDir);
    expect(first.findings).toEqual([]);
    const goldenBefore = new Map<string, string>();
    const versionIdsBefore = new Map<string, string>();
    for (const format of await versions.listFormats()) {
      const key = `${format.creatorSlug}/${format.kind}`;
      if (format.currentVersionId === null) {
        throw new Error(`${key} has no current version`);
      }
      const version = await versions.getFormatVersion(format.currentVersionId);
      goldenBefore.set(key, version.golden ?? '');
      versionIdsBefore.set(key, format.currentVersionId);
    }
    expect([...goldenBefore.values()].every((value) => value === '')).toBe(true);

    const exportDir = join(tempDir(), 'export');
    await new ExportService({ versions }).exportAll({ dir: exportDir });
    expect(readFileSync(join(exportDir, 'formats', 'demo-en', 'reel', 'golden.yaml'), 'utf8')).toBe(
      stringifyYamlValue([]),
    );

    const second = await importFormats(versions, exportDir);
    expect(second.findings).toEqual([]);
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(6);

    const goldenAfter = new Map<string, string>();
    for (const format of await versions.listFormats()) {
      const key = `${format.creatorSlug}/${format.kind}`;
      if (format.currentVersionId === null) {
        throw new Error(`${key} has no current version`);
      }
      const version = await versions.getFormatVersion(format.currentVersionId);
      goldenAfter.set(key, version.golden ?? '');
      expect(format.currentVersionId).toBe(versionIdsBefore.get(key));
    }
    expect(goldenAfter).toEqual(goldenBefore);
  });

  it('treats absent, whitespace-only and empty-list golden files as one empty set', async () => {
    const root = tempDir();
    writeFormatFixture(root, 'absent', 'reel');
    writeFormatFixture(root, 'blank', 'reel', { goldenYaml: '  \n' });
    writeFormatFixture(root, 'empty-list', 'reel', { goldenYaml: '[]\n' });
    const versions = new VersionService();

    const first = await importFormats(versions, root);
    expect(first.findings).toEqual([]);
    expect(first.created).toBe(3);
    for (const format of await versions.listFormats()) {
      if (format.currentVersionId === null) {
        throw new Error(`${format.creatorSlug} has no current version`);
      }
      expect((await versions.getFormatVersion(format.currentVersionId)).golden).toBe('');
    }
    const second = await importFormats(versions, root);
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(3);
  });

  it('stores the same format versions through importFormats and importExportDirectory', async () => {
    const root = tempDir();
    const playbookText = playbookWithStations(REEL_STATIONS);
    const rubricText = rubricWithStations(REEL_STATIONS);
    const goldenText = '- edit: one\n  why: sets the bar\n';
    writeFormatFixture(root, 'fixture', 'reel', {
      playbook: playbookText,
      rubric: rubricText,
      goldenYaml: goldenText,
    });
    const sourceService = new VersionService();
    await importFormats(sourceService, root);
    const exportDir = join(tempDir(), 'export');
    await new ExportService({ versions: sourceService }).exportAll({ dir: exportDir });

    const viaFormats = new VersionService();
    const formatSummary = await importFormats(viaFormats, exportDir);
    expect(formatSummary.findings).toEqual([]);

    const viaExport = new VersionService();
    const exportSummary = await importExportDirectory(viaExport, exportDir);
    expect(exportSummary).toEqual({ formats: 1, edits: 0 });

    const formatsVersion = await onlyFormatVersion(viaFormats);
    const exportVersion = await onlyFormatVersion(viaExport);
    expect(exportVersion.preset).toEqual(formatsVersion.preset);
    expect(exportVersion.playbook).toBe(formatsVersion.playbook);
    expect(exportVersion.rubric).toBe(formatsVersion.rubric);
    expect(exportVersion.golden).toBe(formatsVersion.golden);
    expect(exportVersion.author).toBe(formatsVersion.author);
    expect(exportVersion.reason).toBe(formatsVersion.reason);
    expect(exportVersion.stations).toEqual(formatsVersion.stations);
    expect(exportVersion.rubric).toBe(rubricText);
    expect(exportVersion.golden).toBe(goldenText);

    const parsed = await readExportDirectory(exportDir);
    expect(parsed.formats).toHaveLength(1);
    expect(parsed.formats[0]?.rubric).toBe(rubricText);
    expect(parsed.formats[0]?.golden).toBe(goldenText);
  });
});
