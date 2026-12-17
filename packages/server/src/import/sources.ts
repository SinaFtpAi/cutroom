import { join, dirname } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { PresetSchema, loadYamlWithSchema, resolveStationNames } from '@cutwright/schema';
import type { Preset, StationKind } from '@cutwright/schema';
import { z } from 'zod';

import { compareText } from '../compare-text.js';
import { extractMarkdownSection } from '../markdown.js';
import { EXPORT_IO_CODE } from '../versions/codes.js';
import { isPathSafeSlug } from '../versions/slug.js';
import { FORMAT_IMPORT_INVALID_CODE } from './codes.js';
import { isDirectory, listFilesRecursive, listSubfolderNames, readOptionalText } from './io.js';
import { checkPlaybookShape } from './playbook.js';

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

/**
 * Says whether golden text means the same empty golden set: absent,
 * whitespace-only, or the empty YAML list `[]` that the export writes
 * when a format stores no golden set.
 *
 * @param text - Golden YAML text, or undefined when the file is absent.
 * @returns True when the text holds no golden entries.
 */
export function isEmptyGoldenSet(text: string | undefined | null): boolean {
  if (text === undefined || text === null) {
    return true;
  }
  const trimmed = text.trim();
  return trimmed === '' || /^\[\s*\]$/.test(trimmed);
}

/** Preset, playbook, rubric and golden content read from one format location. */
export interface LoadedFormatContent {
  /** Creator slug from the folder name. */
  creatorSlug: string;
  /** Format kind from the folder name. */
  kind: StationKind;
  /** Parsed preset from `preset.yaml` or the export layout's preset file. */
  preset: Preset;
  /** Exact preset text as read from disk. */
  presetText: string;
  /** Format folder path, for messages. */
  folderPath: string;
  /** Playbook text from `playbook.md`; empty when the file is absent. */
  playbookText: string;
  /** Rubric text: `rubric.md`, else the playbook `rubric` section, else empty. */
  rubricText: string;
  /** Whether a standalone `rubric.md` supplied the rubric. */
  rubricFromFile: boolean;
  /** Rubric file path for finding locations. */
  rubricPath: string;
  /** Exact `golden.yaml` text; empty when the file is absent or empty. */
  goldenText: string;
  /** Number of entries in `golden.yaml`; zero when the file is absent. */
  goldenEntries: number;
}

/** One format read from a `formats/<creator>/<kind>/` folder. */
export interface ImportedFormatSource extends LoadedFormatContent {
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

/** Options of {@link loadFormatSources}. */
export interface LoadFormatSourcesOptions {
  /** Run the playbook shape check on each loaded format; default true. */
  validatePlaybookShape?: boolean | undefined;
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

/** Result of reading and validating one preset file. */
interface LoadedPreset {
  /** Parsed preset. */
  preset: Preset;
  /** Exact file text. */
  presetText: string;
}

/**
 * Reads one format preset, accepting both a `preset.yaml` inside the
 * format folder and the export layout's `presets/<creator>/<kind>.yaml`.
 *
 * @param creatorSlug - Creator slug from the folder name.
 * @param kind - Kind from the folder name.
 * @param folderPath - Absolute format folder path.
 * @param workspaceRoot - Folder holding the export's `presets/` tree.
 * @param findings - Finding sink appended to on failure.
 * @returns The parsed preset and text, or undefined when absent/invalid.
 */
async function loadPreset(
  creatorSlug: string,
  kind: StationKind,
  folderPath: string,
  workspaceRoot: string,
  findings: Finding[],
): Promise<LoadedPreset | undefined> {
  const label = `${creatorSlug}/${kind}`;
  let presetPath = join(folderPath, PRESET_FILE_NAME);
  let presetText = await readOptionalText(presetPath, findings);
  if (presetText === undefined) {
    const exportPresetPath = join(workspaceRoot, 'presets', creatorSlug, `${kind}.yaml`);
    const exportPresetText = await readOptionalText(exportPresetPath, findings);
    if (exportPresetText !== undefined) {
      presetPath = exportPresetPath;
      presetText = exportPresetText;
    }
  }
  if (presetText === undefined) {
    findings.push(
      invalidImport(
        `The format folder ${label} has no ${PRESET_FILE_NAME}, and no exported preset exists at presets/${creatorSlug}/${kind}.yaml.`,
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
  const presetCreatorId = loadedPreset.data.creator?.id;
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
  return { preset: loadedPreset.data, presetText };
}

/** Rubric text plus where it came from. */
interface LoadedRubric {
  /** Rubric text as stored on the format version. */
  text: string;
  /** Whether a standalone `rubric.md` supplied the rubric. */
  fromFile: boolean;
  /** Rubric file path for finding locations. */
  path: string;
}

/**
 * Reads `rubric.md` when present; otherwise extracts the playbook's
 * `rubric` section so the shape checker validates one rubric source.
 *
 * @param folderPath - Absolute format folder path.
 * @param playbookText - Playbook text read from the same folder.
 * @param findings - Finding sink appended to on failure.
 * @returns The rubric text and origin.
 */
async function loadRubric(
  folderPath: string,
  playbookText: string,
  findings: Finding[],
): Promise<LoadedRubric> {
  const path = join(folderPath, RUBRIC_FILE_NAME);
  const fileText = await readOptionalText(path, findings);
  if (fileText !== undefined) {
    return { text: fileText, fromFile: true, path };
  }
  return {
    text: extractMarkdownSection(playbookText, 'rubric') ?? '',
    fromFile: false,
    path,
  };
}

/** Validated golden set content and its entry count. */
interface LoadedGolden {
  /** Whether the file was present. */
  entries: number;
  /** Exact golden file text, or empty when absent. */
  text: string;
}

/**
 * Reads and validates `golden.yaml` as a YAML list when present; absent,
 * whitespace-only and empty-list files all store an empty golden text.
 *
 * @param creatorSlug - Creator slug from the folder name.
 * @param kind - Kind from the folder name.
 * @param folderPath - Absolute format folder path.
 * @param findings - Finding sink appended to on failure.
 * @returns The golden entry count and stored text.
 */
async function loadGolden(
  creatorSlug: string,
  kind: StationKind,
  folderPath: string,
  findings: Finding[],
): Promise<LoadedGolden> {
  const label = `${creatorSlug}/${kind}`;
  const goldenPath = join(folderPath, GOLDEN_FILE_NAME);
  const goldenText = await readOptionalText(goldenPath, findings);
  if (goldenText === undefined || isEmptyGoldenSet(goldenText)) {
    return { entries: 0, text: '' };
  }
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
    return { entries: 0, text: goldenText };
  }
  return {
    entries: loadedGolden.data.length,
    text: loadedGolden.data.length === 0 ? '' : goldenText,
  };
}

/**
 * Reads every example file below `examples/` into a map keyed by its
 * format-relative id.
 *
 * @param label - Format label `<creator>/<kind>`.
 * @param folderPath - Absolute format folder path.
 * @param findings - Finding sink appended to on failure.
 * @returns Example texts keyed by `<creator>/<kind>/<relative path>`.
 */
async function loadExamples(
  label: string,
  folderPath: string,
  findings: Finding[],
): Promise<Record<string, string>> {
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
  return exampleTexts;
}

/**
 * Reads one format's preset, playbook, rubric and golden files, appending
 * every problem found to `findings`. Both the format importer and the
 * export-layout loader call this reader, so an export and an authored
 * format folder always load the same four files with the same rules.
 *
 * @param creatorSlug - Creator slug from the folder name.
 * @param kind - Kind from the folder name.
 * @param folderPath - Absolute format folder path.
 * @param workspaceRoot - Folder holding the export's `presets/` tree.
 * @param findings - Finding sink appended to while loading.
 * @returns The loaded content, or undefined when the preset is missing or invalid.
 */
export async function loadFormatContent(
  creatorSlug: string,
  kind: StationKind,
  folderPath: string,
  workspaceRoot: string,
  findings: Finding[],
): Promise<LoadedFormatContent | undefined> {
  const loadedPreset = await loadPreset(creatorSlug, kind, folderPath, workspaceRoot, findings);
  if (loadedPreset === undefined) {
    return undefined;
  }
  const playbookPath = join(folderPath, PLAYBOOK_FILE_NAME);
  const playbookText = (await readOptionalText(playbookPath, findings)) ?? '';
  const rubric = await loadRubric(folderPath, playbookText, findings);
  const golden = await loadGolden(creatorSlug, kind, folderPath, findings);
  return {
    creatorSlug,
    kind,
    preset: loadedPreset.preset,
    presetText: loadedPreset.presetText,
    folderPath,
    playbookText,
    rubricText: rubric.text,
    rubricFromFile: rubric.fromFile,
    rubricPath: rubric.path,
    goldenText: golden.text,
    goldenEntries: golden.entries,
  };
}

/**
 * Loads one format folder, appending every problem found to `findings`.
 * Returns undefined only when the preset file is missing or unparsable,
 * since no format can be written from it; every other file degrades to
 * its empty default under its own finding. The long body is deliberate:
 * it validates every format file in one pass so one run names every fix
 * at once (C4).
 *
 * @param creatorSlug - Creator slug from the folder name.
 * @param kind - Kind from the folder name.
 * @param folderPath - Absolute format folder path.
 * @param workspaceRoot - Folder holding the export's `presets/` tree.
 * @param validatePlaybookShape - Whether to run the playbook shape check.
 * @param findings - Finding sink appended to while loading.
 * @returns The loaded format source, or undefined.
 */
async function loadOneFormat(
  creatorSlug: string,
  kind: StationKind,
  folderPath: string,
  workspaceRoot: string,
  validatePlaybookShape: boolean,
  findings: Finding[],
): Promise<ImportedFormatSource | undefined> {
  const label = `${creatorSlug}/${kind}`;
  const content = await loadFormatContent(creatorSlug, kind, folderPath, workspaceRoot, findings);
  if (content === undefined) {
    return undefined;
  }
  const exampleTexts = await loadExamples(label, folderPath, findings);
  if (validatePlaybookShape) {
    const playbookPath = join(folderPath, PLAYBOOK_FILE_NAME);
    findings.push(
      ...checkPlaybookShape({
        label,
        stations: resolveStationNames(content.preset.stations, kind),
        playbookText: content.playbookText,
        playbookPath,
        rubricText: content.rubricText,
        rubricFromFile: content.rubricFromFile,
        rubricPath: content.rubricPath,
      }),
    );
  }
  return {
    ...content,
    exampleFiles: Object.keys(exampleTexts).sort(compareText),
    exampleTexts,
  };
}

/**
 * Loads every format below one import folder: `<dir>/formats/` when that
 * folder exists, else `<dir>` itself as the formats root. Each format
 * folder `<creator>/<kind>/` contributes its `preset.yaml` (or the
 * exported `presets/<creator>/<kind>.yaml`), `playbook.md`, optional
 * `rubric.md`, `golden.yaml` and `examples/`. Problems are collected
 * into findings (all at once, never the first only) instead of thrown,
 * so one run names every fix; a format whose preset cannot be parsed is
 * skipped, and an unreadable import root returns as a single `CR-E9634`
 * finding. The body is a deliberate full-tree scan so every broken
 * folder is named in one run (C4).
 *
 * @param directory - Workspace folder or formats folder to read.
 * @param options - Loader knobs, such as disabling the playbook shape check.
 * @returns Parsed formats and every finding found while reading.
 */
export async function loadFormatSources(
  directory: string,
  options: LoadFormatSourcesOptions = {},
): Promise<LoadedFormatSources> {
  const validatePlaybookShape = options.validatePlaybookShape ?? true;
  const findings: Finding[] = [];
  if (!(await isDirectory(directory))) {
    findings.push(
      finding(EXPORT_IO_CODE, {
        message: `The format import folder ${directory} does not exist or is not a folder.`,
        hint: 'Pass a workspace folder holding formats/, or the formats folder itself, such as cutwright import --formats demo.',
        location: { file: directory },
        data: { path: directory },
      }),
    );
    return { sources: [], findings };
  }
  const nestedFormats = join(directory, 'formats');
  const formatsRoot = (await isDirectory(nestedFormats)) ? nestedFormats : directory;
  const workspaceRoot = dirname(formatsRoot);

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
          'Rename the creator folder to lowercase letters, digits and single hyphens, such as demo or demo-fa.',
          creatorFolder,
          { creatorSlug },
        ),
      );
      continue;
    }
    for (const kindName of await listSubfolderNames(creatorFolder, findings)) {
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
        workspaceRoot,
        validatePlaybookShape,
        findings,
      );
      if (source !== undefined) {
        sources.push(source);
      }
    }
  }
  return { sources, findings };
}
