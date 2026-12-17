import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, isAbsolute, join, sep } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { loadYaml } from '@cutwright/schema';

import {
  REFERENCED_AUTHORED_BASENAMES,
  SANDBOX_BUNDLE_DIR,
  SANDBOX_MAX_FILES,
  SANDBOX_MAX_FILE_BYTES,
  SANDBOX_TEXT_EXTENSIONS,
  SENSITIVE_BASENAME_PATTERN,
  SKIPPED_DIRECTORY_NAMES,
} from './sandbox-types.js';
import type { ScannedFile, ScanSandboxFilesOptions, SandboxScan } from './sandbox-types.js';

/**
 * Builds a typed sandbox failure in the one shape callers of this
 * module throw.
 *
 * @param code - Registered finding code (`CR-E1103` or `CR-E1104` here).
 * @param message - One sentence naming the problem.
 * @param hint - The exact fix.
 * @param cause - Underlying filesystem or adapter error, when any.
 * @returns The error to throw.
 */
export function sandboxError(
  code: string,
  message: string,
  hint: string,
  cause?: unknown,
): CutwrightError {
  return new CutwrightError(
    finding(code, { message, hint }),
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Names one caught filesystem error in one sentence fragment.
 *
 * @param error - Value caught from a filesystem call.
 * @returns The error message, or a generic reason when there is none.
 */
export function filesystemErrorReason(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown filesystem error';
}

/**
 * Reads the `code` property of a caught filesystem error.
 *
 * @param error - Value caught from a filesystem call.
 * @returns The error code when present, otherwise undefined.
 */
export function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Scans one folder tree the way sandbox creation and the output check
 * both need: regular files in sorted order, symlinks recorded but
 * never followed, special files recorded as unsupported. A symlink is
 * never followed because a link inside the edit could point outside
 * it, and the sandbox must contain no path out (P7.04 guards the MCP
 * side; this guard keeps the outside content out entirely).
 *
 * @param rootDir - Folder to scan.
 * @param options - Hidden-entry handling and the file-count limit.
 * @returns Regular files, symlink paths and unsupported paths.
 * @throws {CutwrightError} `CR-E1104` when the tree holds more regular
 *   files than the limit allows.
 */
export async function scanSandboxFiles(
  rootDir: string,
  options: ScanSandboxFilesOptions = {},
): Promise<SandboxScan> {
  const includeHidden = options.includeHidden ?? false;
  const maxFiles = options.maxFiles ?? SANDBOX_MAX_FILES;
  const files: ScannedFile[] = [];
  const symlinkPaths: string[] = [];
  const unsupportedPaths: string[] = [];
  let entryCount = 0;
  async function walk(relativeDir: string): Promise<void> {
    const absoluteDir = relativeDir === '' ? rootDir : join(rootDir, ...relativeDir.split('/'));
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const isRootBundle = relativeDir === '' && entry.name === SANDBOX_BUNDLE_DIR;
      // A real root `.bundle` directory is the sandbox's own server
      // area, not an agent change. Any other entry type at that name
      // (a symlink or FIFO replacing the folder) is still classified
      // below so the output check rejects it. The default scan also
      // skips hidden entries and `node_modules`; the strict scan walks
      // them so nothing hides there.
      if (isRootBundle) {
        if (!includeHidden || entry.isDirectory()) {
          continue;
        }
      } else if (
        !includeHidden &&
        (entry.name.startsWith('.') || SKIPPED_DIRECTORY_NAMES.has(entry.name))
      ) {
        continue;
      }
      entryCount += 1;
      if (entryCount > maxFiles) {
        throw sandboxError(
          'CR-E1104',
          `The folder ${rootDir} holds more than ${String(maxFiles)} entries.`,
          'Remove generated files from the edit folder, or raise the sandbox file limit deliberately.',
        );
      }
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        symlinkPaths.push(relativePath);
      } else if (entry.isDirectory()) {
        await walk(relativePath);
      } else if (entry.isFile()) {
        files.push({ relativePath, absolutePath: join(rootDir, ...relativePath.split('/')) });
      } else {
        unsupportedPaths.push(relativePath);
      }
    }
  }
  try {
    await walk('');
  } catch (error) {
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw sandboxError(
      'CR-E1104',
      `The folder ${rootDir} cannot be scanned: ${filesystemErrorReason(error)}.`,
      'Check that the folder exists and can be read.',
      error,
    );
  }
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  symlinkPaths.sort();
  unsupportedPaths.sort();
  return { files, symlinkPaths, unsupportedPaths };
}

/**
 * Whether a file name carries a sandbox text extension.
 *
 * @param relativePath - Sandbox-relative path to test.
 * @returns Whether the file is one of the edit's text files.
 */
export function isTextFile(relativePath: string): boolean {
  const dotIndex = relativePath.lastIndexOf('.');
  if (dotIndex < 0) {
    return false;
  }
  const extension = relativePath.slice(dotIndex);
  return (SANDBOX_TEXT_EXTENSIONS as readonly string[]).includes(extension);
}

/**
 * Whether a sandbox-relative basename looks like credential material
 * (a secret, token, password or key export).
 *
 * @param relativePath - Sandbox-relative path to test.
 * @returns Whether the file must never be copied into a sandbox.
 */
export function isSensitiveFileName(relativePath: string): boolean {
  return SENSITIVE_BASENAME_PATTERN.test(basename(relativePath));
}

/**
 * Whether `candidate` sits inside `root` (both already canonicalised
 * with `realpath`), using a separator guard so a sibling whose name
 * merely starts with the root name never passes.
 *
 * @param root - Canonical root folder.
 * @param candidate - Canonical candidate path.
 * @returns Whether the candidate is the root or below it.
 */
export function isContainedIn(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

/**
 * Reads one whole file through an open handle, in bounded chunks, so a
 * file that grows past the limit (or a special file replaced under us)
 * refuses instead of loading unbounded bytes into memory.
 *
 * @param handle - Open file handle to read.
 * @param maxBytes - Largest byte count accepted.
 * @param label - Path named in the refusal message.
 * @returns The file bytes.
 * @throws {CutwrightError} `CR-E1104` when the file exceeds `maxBytes`.
 */
async function readHandleBounded(
  handle: FileHandle,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const scratch = Buffer.alloc(64 * 1024);
  for (;;) {
    const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
    if (bytesRead === 0) {
      break;
    }
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw sandboxError(
        'CR-E1104',
        `The file ${label} is larger than the ${String(maxBytes)} byte limit.`,
        'Shrink the file or raise the sandbox size limit deliberately.',
      );
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks);
}

/**
 * Returns the canonical path of an already-open handle, using the
 * kernel's `/proc/self/fd` view on Linux so the check describes the
 * opened object rather than a path lookup that an ancestor swap could
 * change. Falls back to `realpath` on systems without procfs; a deleted
 * file reads as an empty path so it fails containment.
 *
 * @param handle - Open handle whose identity is being checked.
 * @param pathHint - Original path for the fallback lookup.
 * @returns The canonical path, or an empty string when unknown.
 */
async function openedFilePath(handle: FileHandle, pathHint: string): Promise<string> {
  try {
    const linked = await readlink(`/proc/self/fd/${String(handle.fd)}`);
    return linked.endsWith(' (deleted)') ? '' : linked;
  } catch {
    try {
      return await realpath(pathHint);
    } catch {
      return '';
    }
  }
}

/**
 * Reads one regular file that must stay inside `rootDir`, enforcing
 * containment at open time: `O_NOFOLLOW` refuses a final symlink,
 * `O_NONBLOCK` keeps a FIFO from blocking the open, the `fstat` refuses
 * any non-regular object, and the opened handle's own path must sit
 * inside the canonical root, so replacing an ancestor directory after
 * the path check cannot redirect the read outside. The read is
 * byte-bounded per file.
 *
 * @param rootDir - Folder the file must stay inside.
 * @param absolutePath - File to read.
 * @param maxBytes - Largest byte count accepted.
 * @returns The file bytes.
 * @throws {CutwrightError} `CR-E1104` when the file escapes the root, is
 *   not a regular file, changed under us, or exceeds `maxBytes`.
 */
export async function readContainedSandboxFile(
  rootDir: string,
  absolutePath: string,
  maxBytes: number = SANDBOX_MAX_FILE_BYTES,
): Promise<Buffer> {
  try {
    const stated = await lstat(absolutePath);
    if (stated.isSymbolicLink() || !stated.isFile()) {
      throw sandboxError(
        'CR-E1104',
        `Refusing to read ${absolutePath} because it is not a regular file inside the folder.`,
        'Replace the entry with a regular authored file.',
      );
    }
    const canonicalRoot = await realpath(rootDir);
    let handle: FileHandle;
    try {
      handle = await open(
        absolutePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      const code = filesystemErrorCode(error);
      if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
        throw sandboxError(
          'CR-E1104',
          `Refusing to read ${absolutePath} because it could not be opened as a regular file inside ${rootDir}.`,
          'Replace the entry with a regular authored file.',
          error,
        );
      }
      throw error;
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== stated.dev || opened.ino !== stated.ino) {
        throw sandboxError(
          'CR-E1104',
          `Refusing to read ${absolutePath} because it is not a regular file inside the folder or changed while it was opened.`,
          'Run the station again so the file is stable.',
        );
      }
      const openedPath = await openedFilePath(handle, absolutePath);
      if (openedPath === '' || !isContainedIn(canonicalRoot, openedPath)) {
        throw sandboxError(
          'CR-E1104',
          `Refusing to read ${absolutePath} because it resolves outside ${rootDir}.`,
          'Point the reference at a file inside the edit folder.',
        );
      }
      return await readHandleBounded(handle, maxBytes, absolutePath);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof CutwrightError) {
      throw error;
    }
    // Every filesystem failure leaves this helper as a typed finding:
    // a file can vanish or change between a scan and the read, and a
    // raw ENOENT must never reach the caller as an unhandled error.
    throw sandboxError(
      'CR-E1104',
      `Refusing to read ${absolutePath} inside ${rootDir}: ${filesystemErrorReason(error)}.`,
      'Replace the entry with a regular authored file inside the edit folder, or run the station again.',
      error,
    );
  }
}

/**
 * The authored files `edit.yaml` references by its `script`, `choices`
 * and string `segments` keys, normalised to clean sandbox-relative
 * paths inside the edit. A reference that escapes the edit, uses
 * backslashes, or names credential-like material contributes nothing:
 * the sandbox copy only ever follows references that stay inside.
 *
 * @param editText - Source `edit.yaml` text.
 * @returns Sorted clean relative paths the edit references.
 */
export function referencedAuthoredPaths(editText: string): string[] {
  const loaded = loadYaml(editText, { file: 'edit.yaml', env: {}, envAllowedKeyPaths: [] });
  if (typeof loaded.data !== 'object' || loaded.data === null || Array.isArray(loaded.data)) {
    return [];
  }
  const record = loaded.data as Record<string, unknown>;
  const paths = new Set<string>();
  for (const key of ['script', 'choices', 'segments']) {
    const value = record[key];
    if (typeof value !== 'string' || value.trim() === '') {
      continue;
    }
    if (isAbsolute(value) || value.includes('\\')) {
      continue;
    }
    const segments: string[] = [];
    let escapes = false;
    for (const segment of value.split('/')) {
      if (segment === '' || segment === '.') {
        continue;
      }
      if (segment === '..') {
        if (segments.length === 0) {
          escapes = true;
          break;
        }
        segments.pop();
      } else {
        segments.push(segment);
      }
    }
    if (escapes || segments.length === 0) {
      continue;
    }
    const relativePath = segments.join('/');
    const allowedBasenames = REFERENCED_AUTHORED_BASENAMES[key] ?? [];
    if (
      !allowedBasenames.includes(basename(relativePath)) ||
      !isTextFile(relativePath) ||
      isSensitiveFileName(relativePath)
    ) {
      continue;
    }
    paths.add(relativePath);
  }
  return [...paths].sort();
}
