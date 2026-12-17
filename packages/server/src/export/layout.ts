import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { StationKind } from '@cutwright/schema';

import { EXPORT_IO_CODE } from '../versions/codes.js';
import { filesystemErrorCode } from '../versions/fs-errors.js';
import { editFolderName, kindFolderFor } from '../versions/slug.js';

/** Workspace file name written at the export root. */
export const WORKSPACE_FILE_NAME = 'cutwright.workspace.yaml';

/** Preset file path for one creator and kind (`spec.md` section 1.1). */
export function presetRelativePath(creatorSlug: string, kind: StationKind): string {
  return `presets/${creatorSlug}/${kind}.yaml`;
}

/** Format words folder path for one creator and kind. */
export function formatFolderRelativePath(creatorSlug: string, kind: StationKind): string {
  return `formats/${creatorSlug}/${kind}`;
}

/** Playbook file path for one creator and kind. */
export function playbookRelativePath(creatorSlug: string, kind: StationKind): string {
  return `${formatFolderRelativePath(creatorSlug, kind)}/playbook.md`;
}

/** Golden-set file path for one creator and kind. */
export function goldenRelativePath(creatorSlug: string, kind: StationKind): string {
  return `${formatFolderRelativePath(creatorSlug, kind)}/golden.yaml`;
}

/** Judge rubric file path for one creator and kind. */
export function rubricRelativePath(creatorSlug: string, kind: StationKind): string {
  return `${formatFolderRelativePath(creatorSlug, kind)}/rubric.md`;
}

/** Edit folder path for one edit in the workspace layout. */
export function editFolderRelativePath(
  creatorSlug: string,
  kind: StationKind,
  number: number,
  slug: string,
): string {
  return `creators/${creatorSlug}/${kindFolderFor(kind)}/${editFolderName(number, slug)}`;
}

/** Edit spec file path inside an edit folder. */
export function editSpecRelativePath(editFolder: string): string {
  return `${editFolder}/edit.yaml`;
}

/** Pull marker file path inside an edit folder (`.cutwright/` is technical). */
export const PULL_MARKER_FILE_NAME = 'pull.json';

/**
 * Builds the finding for an export or import filesystem failure.
 *
 * @param path - Path that failed.
 * @param detail - What failed.
 * @param cause - Underlying error.
 * @returns The CutwrightError.
 */
export function exportIoError(path: string, detail: string, cause?: unknown): CutwrightError {
  const built = finding(EXPORT_IO_CODE, {
    message: `The export path ${path} ${detail}.`,
    hint: `Check the folder path and its permissions, then run the command again.`,
    data: { path },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Resolves one relative POSIX export path under a root folder and
 * refuses any path that would escape that root, so a malformed slug can
 * never write or prune outside the target workspace.
 *
 * @param root - Export or workspace root folder.
 * @param relativePath - Relative POSIX path produced by a layout helper.
 * @returns The absolute path inside the root.
 */
export function resolveExportPath(root: string, relativePath: string): string {
  const base = resolve(root);
  const target = resolve(base, ...relativePath.split('/'));
  const fromRoot = relative(base, target);
  if (
    fromRoot === '' ||
    fromRoot === '..' ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  ) {
    throw exportIoError(relativePath, 'escapes the export folder');
  }
  return target;
}

/**
 * Reads an existing text file when it holds non-whitespace content and
 * returns undefined when the file is missing or empty. Other read errors
 * become `CR-E9634`.
 *
 * @param path - Absolute file path to read.
 * @returns The existing text, or undefined.
 */
export async function readExistingNonEmptyText(path: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw exportIoError(path, 'could not be read', error);
  }
  return text.trim() === '' ? undefined : text;
}

/**
 * Writes one text file atomically through a sibling temp path and a
 * rename, so an interrupted export never leaves a half-written spec.
 *
 * @param path - Destination file path.
 * @param content - UTF-8 text to write.
 */
export async function writeTextFileAtomic(path: string, content: string): Promise<void> {
  const tempPath = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tempPath, content, 'utf8');
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw exportIoError(path, 'could not be written', error);
  }
}
