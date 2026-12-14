import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { StationKind } from '@cutroom/schema';

import { EXPORT_IO_CODE } from '../versions/codes.js';
import { editFolderName, kindFolderFor } from '../versions/slug.js';

/** Workspace file name written at the export root. */
export const WORKSPACE_FILE_NAME = 'cutroom.workspace.yaml';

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

/** Pull marker file path inside an edit folder (`.cutroom/` is technical). */
export const PULL_MARKER_FILE_NAME = 'pull.json';

/**
 * Builds the finding for an export or import filesystem failure.
 *
 * @param path - Path that failed.
 * @param detail - What failed.
 * @param cause - Underlying error.
 * @returns The CutroomError.
 */
export function exportIoError(path: string, detail: string, cause?: unknown): CutroomError {
  const built = finding(EXPORT_IO_CODE, {
    message: `The export path ${path} ${detail}.`,
    hint: `Check the folder path and its permissions, then run the command again.`,
    data: { path },
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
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
