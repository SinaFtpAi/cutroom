import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { canonicalJson, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { PresetSchema, loadYamlWithSchema, resolveStationNames } from '@cutroom/schema';
import type { Preset, StationKind } from '@cutroom/schema';
import { z } from 'zod';

import { DEV_WORKSPACE_ID } from '../projects/index.js';
import type { VersionService } from '../versions/service.js';
import { EXPORT_IO_CODE } from '../versions/codes.js';
import { isPathSafeSlug } from '../versions/slug.js';
import { FORMAT_IMPORT_INVALID_CODE } from './codes.js';
import { checkPlaybookShape, extractMarkdownSection } from './playbook.js';

/** Kind folder names a format import accepts (`spec.md` section 1.1). */
const FORMAT_KINDS: readonly StationKind[] = ['reel', 'story', 'youtube'];

/** Golden set file name inside one format folder. */
const GOLDEN_FILE_NAME = 'golden.yaml';
/** Preset file name inside one format folder (the demo layout). */
const PRESET_FILE_NAME = 'preset.yaml';
/** Playbook file name inside one format folder. */
const PLAYBOOK_FILE_NAME = 'playbook.md';
/** Standalone rubric file name inside one format folder. */
const RUBRIC_FILE_NAME = 'rubric.md';
/** Worked examples folder inside one format folder. */
const EXAMPLES_FOLDER_NAME = 'examples';

/** One format read from a `formats/<creator>/<kind>/` folder. */
export interface ImportedFormatSource {
  /** Creator slug from the folder name. */
  creatorSlug: string;
  /** Format kind from the folder name. */
  kind: StationKind;
  /** Parsed preset from `preset.yaml`. */
  preset: Preset;
  /** Exact `preset.yaml` text. */
  presetText: string;
  /** Format folder path, for messages. */
  folderPath: string;
  /** Playbook text from `playbook.md`; empty when the file is absent. */
  playbookText: string;
  /** Rubric text: `rubric.md`, else the playbook `rubric` section, else empty. */
  rubricText: string;
  /** Number of entries in `golden.yaml`; zero when the file is absent. */
  goldenEntries: number;
  /** Example file ids as `<creator>/<kind>/<relative path>`, sorted. */
  exampleFiles: string[];
  /** Example file texts keyed by the same ids as `exampleFiles`. */
  exampleTexts: Readonly<Record<string, string>>;
}

/** Result of {@link loadFormatSources}: parsed formats plus every finding. */
export interface LoadedFormatSources {
  /** Formats that parsed, sorted by creator then kind. */
  sources: ImportedFormatSource[];
  /** Every finding found while reading, in folder order. */
  findings: Finding[];
}

/** Options of {@link importFormats}. */
export interface ImportFormatsOptions {
  /** Report the plan without writing; the default is false. */
  dryRun?: boolean | undefined;
  /** Owning workspace id for newly created formats; the dev workspace by default. */
  workspaceId?: string | undefined;
  /** Workspace name stamped on newly created formats; `cutroom` by default. */
  workspaceName?: string | undefined;
}

/** One format outcome inside {@link FormatImportSummary}. */
export interface ImportedFormatOutcome {
  /** Creator slug of the format. */
  creatorSlug: string;
  /** Kind of the format. */
  kind: StationKind;
  /** Format id in the version service; absent on a dry-run create. */
  formatId?: string;
  /** What the run did (or, on a dry run, would do) for this format. */
  action: 'created' | 'updated' | 'unchanged';
}

/** Summary returned by {@link importFormats}. */
export interface FormatImportSummary {
  /** Canonical creator slugs of the imported formats, sorted. */
  creators: string[];
  /** Whether nothing was written because `dryRun` was set. */
  dryRun: boolean;
  /** Formats created with their first version (planned on a dry run). */
  created: number;
  /** Formats given a new version (planned on a dry run). */
  updated: number;
  /** Formats whose files already matched the current version. */
  unchanged: number;
  /** Golden set entries read across all formats. */
  goldenEntries: number;
  /** Example file ids read across all formats, sorted. */
  exampleFiles: string[];
  /** Per-format outcomes in creator and kind order. */
  formats: ImportedFormatOutcome[];
  /** Every finding: import errors block all writes; warnings never do. */
  findings: Finding[];
}

/**
 * Compares two texts by code unit, for stable folder ordering.
 *
 * @param left - First text.
 * @param right - Second text.
 * @returns Comparator result.
 */
function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/**
 * Builds one invalid-format-import finding (`CR-E9637`).
 *
 * @param message - What is wrong.
 * @param hint - How to fix it.
 * @param filePath - File or folder the finding points at.
 * @param data - Extra context for machines.
 * @returns The finding.
 */
function invalidImport(
  message: string,
  hint: string,
  filePath: string,
  data: Record<string, unknown>,
): Finding {
  return finding(FORMAT_IMPORT_INVALID_CODE, {
    message,
    hint,
    location: { file: filePath },
    data: { path: filePath, ...data },
  });
}

/**
 * Says whether a path exists and is a directory.
 *
 * @param path - Folder to probe.
 * @returns True when the path is an existing directory.
 */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Lists the visible subfolder names of one folder, sorted; a missing
 * folder lists empty, and other read failures become `CR-E9634`
 * findings while the folder lists empty.
 *
 * @param path - Folder to list.
 * @param findings - Finding sink appended to on failure.
 * @returns Sorted subfolder names (dot-folders skipped).
 */
async function listSubfolderNames(path: string, findings: Finding[]): Promise<string[]> {
  let names: string[];
  try {
    const entries = await readdir(path, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return [];
    }
    findings.push(
      finding(EXPORT_IO_CODE, {
        message: `The formats folder ${path} could not be read.`,
        hint: 'Check the folder path and its permissions, then run the import again.',
        location: { file: path },
        data: { path },
      }),
    );
    return [];
  }
  return names.sort(compareText);
}

/**
 * Reads one format text file, returning undefined when absent and an
 * error finding set when present but unreadable.
 *
 * @param path - File to read.
 * @param findings - Finding sink appended to on failure.
 * @returns The file text, or undefined.
 */
async function readOptionalText(path: string, findings: Finding[]): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return undefined;
    }
    findings.push(
      finding(EXPORT_IO_CODE, {
        message: `The format file ${path} could not be read.`,
        hint: 'Check the folder path and its permissions, then run the import again.',
        location: { file: path },
        data: { path },
      }),
    );
    return undefined;
  }
  return text;
}

/**
 * Recursively collects the files below one folder as relative POSIX
 * paths, sorted; a missing folder collects empty, and an unreadable
 * folder becomes a `CR-E9634` finding while collection continues.
 *
 * @param folder - Folder to walk.
 * @param findings - Finding sink appended to on failure.
 * @returns Relative file paths using `/` separators.
 */
async function listFilesRecursive(folder: string, findings: Finding[]): Promise<string[]> {
  const collected: string[] = [];
  /**
   * Walks one folder, appending file paths relative to the walk root.
   *
   * @param absolute - Absolute folder being walked.
   * @param prefix - Relative prefix of the folder being walked.
   */
  const walk = async (absolute: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') {
        return;
      }
      findings.push(
        finding(EXPORT_IO_CODE, {
          message: `The folder ${absolute} could not be read.`,
          hint: 'Check the folder path and its permissions, then run the import again.',
          location: { file: absolute },
          data: { path: absolute },
        }),
      );
      return;
    }
    const sorted = [...entries].sort((left, right) => compareText(left.name, right.name));
    for (const entry of sorted) {
      const entryRelative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(join(absolute, entry.name), entryRelative);
      } else if (entry.isFile()) {
        collected.push(entryRelative);
      }
    }
  };
  await walk(folder, '');
  return collected.sort(compareText);
}

/**
 * Loads every format below one import folder: `<dir>/formats/` when that
 * folder exists, else `<dir>` itself as the formats root. Each format
 * folder `<creator>/<kind>/` contributes its `preset.yaml`,
 * `playbook.md`, optional `rubric.md`, `golden.yaml` and `examples/`.
 * Problems are collected into findings (all at once, never the first
 * only) instead of thrown, so one run names every fix; a format whose
 * preset cannot be parsed is skipped, and an unreadable import root
 * returns as a single `CR-E9634` finding.
 *
 * @param directory - Workspace folder or formats folder to read.
 * @returns Parsed formats and every finding found while reading.
 */
export async function loadFormatSources(directory: string): Promise<LoadedFormatSources> {
  const findings: Finding[] = [];
  if (!(await isDirectory(directory))) {
    findings.push(
      finding(EXPORT_IO_CODE, {
        message: `The format import folder ${directory} does not exist or is not a folder.`,
        hint: 'Pass a workspace folder holding formats/, or the formats folder itself, such as cutroom import --formats demo.',
        location: { file: directory },
        data: { path: directory },
      }),
    );
    return { sources: [], findings };
  }
  const nestedFormats = join(directory, 'formats');
  const formatsRoot = (await isDirectory(nestedFormats)) ? nestedFormats : directory;

  const sources: ImportedFormatSource[] = [];
  const creatorNames = await listSubfolderNames(formatsRoot, findings);
  if (creatorNames.length === 0) {
    findings.push(
      invalidImport(
        `The formats folder ${formatsRoot} holds no creator folders.`,
        'Add formats/<creator>/<kind>/preset.yaml folders, or pass the folder that holds them.',
        formatsRoot,
        {},
      ),
    );
    return { sources, findings };
  }

  for (const creatorSlug of creatorNames) {
    const creatorFolder = join(formatsRoot, creatorSlug);
    if (!isPathSafeSlug(creatorSlug)) {
      findings.push(
        invalidImport(
          `The creator folder name '${creatorSlug}' is not a path-safe slug.`,
          'Rename the creator folder to lowercase letters, digits and single hyphens, such as sina or demo-fa.',
          creatorFolder,
          { creatorSlug },
        ),
      );
      continue;
    }
    const kindNames = await listSubfolderNames(creatorFolder, findings);
    for (const kindName of kindNames) {
      const folderPath = join(creatorFolder, kindName);
      if (!(FORMAT_KINDS as readonly string[]).includes(kindName)) {
        findings.push(
          invalidImport(
            `The format folder ${creatorSlug}/${kindName} is not named reel, story or youtube.`,
            'Name kind folders reel, story or youtube, one per format.',
            folderPath,
            { creatorSlug, kind: kindName },
          ),
        );
        continue;
      }
      const source = await loadOneFormat(
        creatorSlug,
        kindName as StationKind,
        folderPath,
        findings,
      );
      if (source !== undefined) {
        sources.push(source);
      }
    }
  }
  return { sources, findings };
}

/**
 * Loads one format folder, appending every problem found to `findings`.
 * Returns undefined only when the preset file is missing or unparsable,
 * since no format can be written from it; every other file degrades to
 * its empty default under its own finding.
 *
 * @param creatorSlug - Creator slug from the folder name.
 * @param kind - Kind from the folder name.
 * @param folderPath - Absolute format folder path.
 * @param findings - Finding sink appended to while loading.
 * @returns The loaded format source, or undefined.
 */
async function loadOneFormat(
  creatorSlug: string,
  kind: StationKind,
  folderPath: string,
  findings: Finding[],
): Promise<ImportedFormatSource | undefined> {
  const label = `${creatorSlug}/${kind}`;
  const presetPath = join(folderPath, PRESET_FILE_NAME);
  const presetText = await readOptionalText(presetPath, findings);
  if (presetText === undefined) {
    findings.push(
      invalidImport(
        `The format folder ${label} has no ${PRESET_FILE_NAME}.`,
        `Add ${PRESET_FILE_NAME} to ${folderPath}, or remove the folder.`,
        folderPath,
        { creatorSlug, kind },
      ),
    );
    return undefined;
  }
  const loadedPreset = loadYamlWithSchema(presetText, PresetSchema, {
    file: presetPath,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loadedPreset.ok) {
    const first = loadedPreset.findings[0];
    findings.push(
      invalidImport(
        `The preset for ${label} is invalid: ${first?.message ?? 'it does not match the preset schema'}.`,
        `${first?.hint ?? 'Fix the preset to match its schema.'} Fix ${presetPath}, then run the import again.`,
        presetPath,
        { creatorSlug, kind },
      ),
    );
    return undefined;
  }
  const preset = loadedPreset.data;
  const presetCreatorId = preset.creator?.id;
  if (presetCreatorId !== undefined && presetCreatorId !== creatorSlug) {
    findings.push(
      invalidImport(
        `The preset for ${label} names creator '${presetCreatorId}' but sits in the '${creatorSlug}' folder.`,
        `Set creator.id in ${presetPath} to '${creatorSlug}', or move the folder to match.`,
        presetPath,
        { creatorSlug, kind, presetCreatorId },
      ),
    );
    return undefined;
  }

  const playbookPath = join(folderPath, PLAYBOOK_FILE_NAME);
  const playbookText = (await readOptionalText(playbookPath, findings)) ?? '';

  const rubricPath = join(folderPath, RUBRIC_FILE_NAME);
  const rubricFileText = await readOptionalText(rubricPath, findings);
  const rubricFromFile = rubricFileText !== undefined;
  const rubricText = rubricFileText ?? extractMarkdownSection(playbookText, 'rubric') ?? '';

  let goldenEntries = 0;
  const goldenPath = join(folderPath, GOLDEN_FILE_NAME);
  const goldenText = await readOptionalText(goldenPath, findings);
  if (goldenText !== undefined && goldenText.trim() !== '') {
    const loadedGolden = loadYamlWithSchema(goldenText, z.array(z.unknown()), {
      file: goldenPath,
      env: {},
      envAllowedKeyPaths: [],
    });
    if (!loadedGolden.ok) {
      const first = loadedGolden.findings[0];
      findings.push(
        invalidImport(
          `The golden set for ${label} in ${goldenPath} is invalid: ${first?.message ?? 'it is not a YAML list'}.`,
          'Write golden.yaml as a YAML list of approved edits, each with why it sets the bar.',
          goldenPath,
          { creatorSlug, kind },
        ),
      );
    } else {
      goldenEntries = loadedGolden.data.length;
    }
  }

  const exampleTexts: Record<string, string> = {};
  const examplesFolder = join(folderPath, EXAMPLES_FOLDER_NAME);
  for (const relativePath of await listFilesRecursive(examplesFolder, findings)) {
    const exampleText = await readOptionalText(
      join(examplesFolder, ...relativePath.split('/')),
      findings,
    );
    if (exampleText !== undefined) {
      exampleTexts[`${label}/${relativePath}`] = exampleText;
    }
  }

  findings.push(
    ...checkPlaybookShape({
      label,
      stations: resolveStationNames(preset.stations, kind),
      playbookText,
      playbookPath,
      rubricText,
      rubricFromFile,
      rubricPath,
    }),
  );

  return {
    creatorSlug,
    kind,
    preset,
    presetText,
    folderPath,
    playbookText,
    rubricText,
    goldenEntries,
    exampleFiles: Object.keys(exampleTexts).sort(compareText),
    exampleTexts,
  };
}

/**
 * Imports format files into a version service (P11.14, F-82/F-106):
 * every `formats/<creator>/<kind>/` folder becomes a format whose
 * versions carry the preset, playbook and rubric, authored by
 * `import`. Rerunning over unchanged files writes nothing: a format
 * whose current version already holds the same preset, playbook and
 * rubric is reported unchanged, and a changed format gains exactly one
 * new version. Any error finding (invalid preset, playbook shape
 * error) blocks the whole import, so a repair run never leaves a
 * half-imported set behind; warnings (rules without a source) never
 * block. Golden sets and examples are read and counted but not stored:
 * no format version field holds them yet, and the plain-file export
 * treats both as workspace-owned files it preserves.
 *
 * @param versions - Target version service.
 * @param directory - Workspace folder or formats folder to read.
 * @param options - Dry run, workspace id and workspace name knobs.
 * @returns The import summary with every finding.
 * @throws {CutroomError} Only when an existing format cannot be read
 *   back or a write is refused by the version service.
 */
export async function importFormats(
  versions: VersionService,
  directory: string,
  options: ImportFormatsOptions = {},
): Promise<FormatImportSummary> {
  const dryRun = options.dryRun ?? false;
  const loaded = await loadFormatSources(directory);
  const summary: FormatImportSummary = {
    creators: [],
    dryRun,
    created: 0,
    updated: 0,
    unchanged: 0,
    goldenEntries: 0,
    exampleFiles: [],
    formats: [],
    findings: loaded.findings,
  };
  if (loaded.findings.some((item) => item.severity === 'error')) {
    return summary;
  }

  const existingByKey = new Map<string, { id: string; currentVersionId: string | null }>();
  for (const format of await versions.listFormats()) {
    existingByKey.set(`${format.creatorSlug}/${format.kind}`, {
      id: format.id,
      currentVersionId: format.currentVersionId,
    });
  }

  const creatorSet = new Set<string>();
  for (const source of loaded.sources) {
    creatorSet.add(source.creatorSlug);
    summary.goldenEntries += source.goldenEntries;
    summary.exampleFiles.push(...source.exampleFiles);
    const key = `${source.creatorSlug}/${source.kind}`;
    const existing = existingByKey.get(key);

    let action: ImportedFormatOutcome['action'] = 'unchanged';
    let formatId = existing?.id;
    if (existing !== undefined && existing.currentVersionId !== null) {
      const current = await versions.getFormatVersion(existing.currentVersionId);
      const alreadyCurrent =
        canonicalJson(current.preset) === canonicalJson(source.preset) &&
        current.playbook === source.playbookText &&
        current.rubric === source.rubricText;
      if (!alreadyCurrent) {
        action = 'updated';
      }
    } else {
      action = existing === undefined ? 'created' : 'updated';
    }

    if (action === 'unchanged') {
      summary.unchanged += 1;
    } else if (dryRun) {
      if (action === 'created') {
        summary.created += 1;
      } else {
        summary.updated += 1;
      }
    } else {
      if (existing === undefined) {
        const createdFormat = await versions.createFormat({
          workspaceId: options.workspaceId ?? DEV_WORKSPACE_ID,
          creatorId: source.creatorSlug,
          kind: source.kind,
          creatorSlug: source.creatorSlug,
          workspaceName: options.workspaceName ?? 'cutroom',
        });
        formatId = createdFormat.id;
        summary.created += 1;
      } else {
        summary.updated += 1;
      }
      if (formatId === undefined) {
        throw new Error(`format ${key} has no id after creation`);
      }
      await versions.publishFormatVersion(formatId, {
        preset: source.preset,
        playbook: source.playbookText,
        rubric: source.rubricText,
        reason: `Imported ${key} from format files.`,
        actor: 'import',
      });
    }
    summary.formats.push({
      creatorSlug: source.creatorSlug,
      kind: source.kind,
      action,
      ...(formatId !== undefined ? { formatId } : {}),
    });
  }

  summary.creators = [...creatorSet].sort(compareText);
  summary.exampleFiles.sort(compareText);
  return summary;
}
