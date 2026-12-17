import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { compareText } from '../compare-text.js';
import { EXPORT_IO_CODE } from '../versions/codes.js';
import { filesystemErrorCode } from '../versions/fs-errors.js';

/**
 * Says whether a path exists and is a directory.
 *
 * @param path - Folder to probe.
 * @returns True when the path is an existing directory.
 */
export async function isDirectory(path: string): Promise<boolean> {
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
export async function listSubfolderNames(path: string, findings: Finding[]): Promise<string[]> {
  let names: string[];
  try {
    const entries = await readdir(path, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') {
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
export async function readOptionalText(
  path: string,
  findings: Finding[],
): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') {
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
export async function listFilesRecursive(folder: string, findings: Finding[]): Promise<string[]> {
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
      if (filesystemErrorCode(error) === 'ENOENT') {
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
