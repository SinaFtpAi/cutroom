import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Writes one staged file through a temp path renamed into place, so
 * an interrupted generation never leaves a half-written page under
 * its final name (constitution C4).
 *
 * @param filePath - Absolute destination path.
 * @param text - File content.
 */
export function writeStagedFile(filePath: string, text: string): void {
  atomicWriteCounter += 1;
  const tempPath = `${filePath}.tmp-${String(process.pid)}-${String(atomicWriteCounter)}`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, text, 'utf8');
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup only: the caller reports the write failure.
    }
    throw error;
  }
}

/** Distinguishes temp files of two writes in the same process. */
let atomicWriteCounter = 0;
/**
 * Lists the files of one folder as absolute paths sorted by path,
 * walking subfolders unless `recursive` is false. A symlink is listed
 * as one file entry and never walked, so a link cycle cannot loop; an
 * unreadable folder throws the underlying filesystem error, and
 * callers decide whether that is a finding or a tolerated miss.
 * Cache-key file discovery, font discovery, and bundling share this
 * listing so a block folder and a fonts folder are listed by one rule.
 *
 * @param folder - Absolute folder to list.
 * @param options - `recursive: false` lists only the folder's own
 *   files, the shape of a flat fonts folder; the default walks every
 *   subfolder, the shape of a block folder copied whole.
 * @returns Absolute file paths, sorted.
 */
export function listFolderFiles(folder: string, options: { recursive?: boolean } = {}): string[] {
  const recursive = options.recursive !== false;
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (recursive) {
          walk(entryPath);
        }
      } else {
        files.push(entryPath);
      }
    }
  };
  walk(folder);
  return files.sort();
}
