import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { EditSchema, WorkspaceSchema, loadYamlWithSchema } from '@cutwright/schema';
import type { Edit, Preset, StationKind, Workspace } from '@cutwright/schema';

import { loadFormatContent } from '../import/sources.js';
import { EXPORT_IO_CODE } from '../versions/codes.js';
import { parseEditFolderName } from '../versions/slug.js';
import { WORKSPACE_FILE_NAME, exportIoError, formatFolderRelativePath } from './layout.js';

/** One format read back from a plain-file export. */
export interface ImportedFormat {
  /** Creator slug folder name. */
  creatorSlug: string;
  /** Format kind from the preset file name. */
  kind: StationKind;
  /** Parsed preset. */
  preset: Preset;
  /** Playbook text; empty when the file is absent. */
  playbook: string;
  /** Judge rubric text; empty when absent or not in the playbook. */
  rubric: string;
  /** Golden set YAML text; empty when absent or empty. */
  golden: string;
  /** Exact preset file text, for byte comparisons. */
  presetText: string;
}

/** One edit read back from a plain-file export. */
export interface ImportedEdit {
  /** Creator slug folder name. */
  creatorSlug: string;
  /** Edit kind from its folder. */
  kind: StationKind;
  /** Folder name (`NN-slug`). */
  folder: string;
  /** Numeric prefix of the folder name. */
  number: number;
  /** Slug part of the folder name. */
  slug: string;
  /** Parsed edit spec. */
  spec: Edit;
  /** Exact edit spec file text, for byte comparisons. */
  specText: string;
}

/** The plain files of one export read back into memory. */
export interface ExportedWorkspace {
  /** Parsed `cutwright.workspace.yaml`. */
  workspace: Workspace;
  /** Formats found under `presets/`. */
  formats: ImportedFormat[];
  /** Edits found under `creators/`. */
  edits: ImportedEdit[];
}

/** Kinds a folder name under `creators/<creator>/` can carry. */
const KIND_FOLDER_MAP: Readonly<Record<string, StationKind>> = {
  reels: 'reel',
  stories: 'story',
  youtube: 'youtube',
};

/**
 * Lists directory entries, treating a missing folder as empty.
 *
 * @param path - Directory to list.
 * @returns Entries with their type flags.
 */
async function readEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return [];
    }
    throw exportIoError(path, 'could not be read', error);
  }
}

/**
 * Reads one text file or throws `CR-E9634`.
 *
 * @param path - File to read.
 * @param required - Whether a missing file is an error.
 * @returns The text, or undefined when optional and absent.
 */
async function readText(path: string, required: boolean): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (!required && (error as { code?: unknown }).code === 'ENOENT') {
      return undefined;
    }
    throw exportIoError(path, 'could not be read', error);
  }
}

/**
 * Parses one exported YAML file against a schema, turning load findings
 * into one `CR-E9634` finding naming the file.
 *
 * @param path - File path, for messages.
 * @param text - File text.
 * @param schema - Schema expected for the file.
 * @returns The parsed value.
 */
function parseExportYaml<T>(
  path: string,
  text: string,
  schema: Parameters<typeof loadYamlWithSchema<T>>[1],
): T {
  const loaded = loadYamlWithSchema(text, schema, { file: path, env: {}, envAllowedKeyPaths: [] });
  if (!loaded.ok) {
    const first = loaded.findings[0];
    throw new CutwrightError(
      finding(EXPORT_IO_CODE, {
        message: `Export file ${path} is invalid: ${first?.message ?? 'schema check failed'}.`,
        hint: `${first?.hint ?? 'Fix the file to match its schema.'} Fix the exported file and read the folder again.`,
        ...(first?.location !== undefined ? { location: first.location } : {}),
        data: { path },
      }),
    );
  }
  return loaded.data;
}

/**
 * Throws one malformed-export finding (`CR-E9634`) built from a shared
 * format-reader finding, keeping the export reader's single error code.
 *
 * @param sourceFinding - Finding raised by the shared format reader.
 * @throws {CutwrightError} Always, carrying the wrapped finding.
 */
function throwFormatReadFinding(sourceFinding: Finding): never {
  throw new CutwrightError(
    finding(EXPORT_IO_CODE, {
      message: sourceFinding.message,
      hint: sourceFinding.hint,
      ...(sourceFinding.location !== undefined ? { location: sourceFinding.location } : {}),
      ...(sourceFinding.data !== undefined ? { data: sourceFinding.data } : {}),
    }),
  );
}

/**
 * Reads one plain-file export folder (`spec.md` section 1.1) back into
 * memory: workspace file, presets, format playbooks, rubrics, golden sets
 * and edit specs. Only text files are read; media folders are ignored.
 *
 * @param directory - Export root directory.
 * @returns The parsed workspace, formats and edits.
 */
export async function readExportDirectory(directory: string): Promise<ExportedWorkspace> {
  const workspacePath = join(directory, WORKSPACE_FILE_NAME);
  const workspaceText = await readText(workspacePath, true);
  const workspace = parseExportYaml(workspacePath, workspaceText ?? '', WorkspaceSchema);

  const formats: ImportedFormat[] = [];
  const presetsRoot = join(directory, 'presets');
  for (const creatorEntry of await readEntries(presetsRoot)) {
    if (!creatorEntry.isDirectory()) {
      continue;
    }
    const creatorSlug = creatorEntry.name;
    const creatorDir = join(presetsRoot, creatorSlug);
    for (const presetEntry of await readEntries(creatorDir)) {
      if (!presetEntry.isFile() || !presetEntry.name.endsWith('.yaml')) {
        continue;
      }
      const kind = presetEntry.name.slice(0, -'.yaml'.length);
      if (kind !== 'reel' && kind !== 'story' && kind !== 'youtube') {
        throw new CutwrightError(
          finding(EXPORT_IO_CODE, {
            message: `Preset file ${presetEntry.name} under ${creatorSlug} is not named reel, story or youtube.`,
            hint: 'Name preset files `<kind>.yaml` with kind reel, story or youtube.',
            data: { creatorSlug, kind },
          }),
        );
      }
      const folderPath = join(directory, ...formatFolderRelativePath(creatorSlug, kind).split('/'));
      const contentFindings: Finding[] = [];
      const content = await loadFormatContent(
        creatorSlug,
        kind,
        folderPath,
        directory,
        contentFindings,
      );
      const failure = contentFindings.find((item) => item.severity === 'error');
      if (failure !== undefined) {
        throwFormatReadFinding(failure);
      }
      if (content === undefined) {
        throwFormatReadFinding(
          finding(EXPORT_IO_CODE, {
            message: `Format ${creatorSlug}/${kind} could not be read from ${folderPath}.`,
            hint: `Restore the format files for ${creatorSlug}/${kind}, then read the folder again.`,
            data: { creatorSlug, kind },
          }),
        );
      }
      formats.push({
        creatorSlug,
        kind,
        preset: content.preset,
        playbook: content.playbookText,
        rubric: content.rubricText,
        golden: content.goldenText,
        presetText: content.presetText,
      });
    }
  }

  const edits: ImportedEdit[] = [];
  const creatorsRoot = join(directory, 'creators');
  for (const creatorEntry of await readEntries(creatorsRoot)) {
    if (!creatorEntry.isDirectory()) {
      continue;
    }
    const creatorSlug = creatorEntry.name;
    for (const kindEntry of await readEntries(join(creatorsRoot, creatorSlug))) {
      if (!kindEntry.isDirectory()) {
        continue;
      }
      const kind = KIND_FOLDER_MAP[kindEntry.name];
      if (kind === undefined) {
        continue;
      }
      for (const editEntry of await readEntries(join(creatorsRoot, creatorSlug, kindEntry.name))) {
        if (!editEntry.isDirectory()) {
          continue;
        }
        const parsedName = parseEditFolderName(editEntry.name);
        if (parsedName === undefined) {
          throw new CutwrightError(
            finding(EXPORT_IO_CODE, {
              message: `Edit folder ${editEntry.name} is not named NN-slug.`,
              hint: 'Name edit folders `<two digit number>-<slug>`, such as 01-launch-reel.',
              data: { folder: editEntry.name },
            }),
          );
        }
        const specPath = join(
          creatorsRoot,
          creatorSlug,
          kindEntry.name,
          editEntry.name,
          'edit.yaml',
        );
        const specText = (await readText(specPath, true)) ?? '';
        const spec = parseExportYaml(specPath, specText, EditSchema);
        if (kind !== 'youtube' && spec.kind !== kind) {
          throw new CutwrightError(
            finding(EXPORT_IO_CODE, {
              message: `Edit ${editEntry.name} says kind ${spec.kind} but sits under ${kindEntry.name}.`,
              hint: 'Place reel specs under reels/ and story specs under stories/.',
              data: { folder: editEntry.name, kind },
            }),
          );
        }
        edits.push({
          creatorSlug,
          kind,
          folder: editEntry.name,
          number: parsedName.number,
          slug: parsedName.slug,
          spec,
          specText,
        });
      }
    }
  }

  formats.sort((left, right) => {
    const leftKey = `${left.creatorSlug}/${left.kind}`;
    const rightKey = `${right.creatorSlug}/${right.kind}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  edits.sort((left, right) => {
    const leftKey = `${left.creatorSlug}/${left.folder}`;
    const rightKey = `${right.creatorSlug}/${right.folder}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return { workspace, formats, edits };
}
