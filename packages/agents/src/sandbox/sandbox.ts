import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { loadYaml } from '@cutroom/schema';
import type { Note } from '@cutroom/schema';

import type { AgentJobBundle } from '../adapter.js';
import { sandboxPathProblem } from '../result.js';

/**
 * The per-job sandbox (P12.03; `plan/architecture.md` section 14 and
 * `plan/factory.md` section 4): a temp folder holding copies of the
 * edit's text files plus the station bundle, and nothing else. The
 * agent's only writable place is this folder; the MCP server starts
 * with `--edit <sandbox>` and `--scope <station>` (see `buildAgentJob`),
 * so every path the agent can reach stays inside it.
 *
 * Only this module creates and deletes sandboxes. Deletion refuses any
 * folder whose name does not carry the sandbox prefix, and checks the
 * folder identity `createSandbox` recorded (device and inode), so a
 * caller bug can never turn dispose into a recursive delete of a real
 * edit folder it did not create.
 */

/** Folder inside every sandbox that holds the bundle parts. */
export const SANDBOX_BUNDLE_DIR = '.bundle';

/**
 * File extensions copied from the source edit: its authored text files.
 * Media, renders and caches never enter a sandbox (C1: the agent's
 * output is a changed spec, never media).
 */
export const SANDBOX_TEXT_EXTENSIONS = ['.json', '.md', '.txt', '.yaml', '.yml'] as const;

/**
 * Default temp folder prefix (and the dispose guard): every sandbox
 * folder name starts with it.
 */
const DEFAULT_SANDBOX_PREFIX = 'cutroom-sandbox-';

/**
 * Largest one source or output text file a sandbox copy or scan will
 * read, in bytes (5 MiB, the constitution's per-file git ceiling): a
 * spec is about 200 lines (C1), so a file past this is not an authored
 * edit file and must never be loaded whole into memory.
 */
export const SANDBOX_MAX_FILE_BYTES = 5 * 1024 * 1024;

/**
 * Most files one sandbox scan or source copy may hold. The authored
 * selection is a short fixed list (see {@link SANDBOX_AUTHORED_FILES}),
 * so this bound only trips on a hostile or broken tree.
 */
export const SANDBOX_MAX_FILES = 500;

/** Most combined bytes one sandbox source copy, bundle or output snapshot may hold. */
export const SANDBOX_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/**
 * The edit files the sandbox copies by name (architecture sections 3.3
 * and 8): the spec, its script, and the human-facing files under
 * `edit/` the stations read or write. Copying is by this explicit list
 * plus role-named files `edit.yaml` references inside the edit (see
 * `referencedAuthoredPaths`), never by extension alone, so a
 * credential export or arbitrary text file stays outside.
 */
export const SANDBOX_AUTHORED_FILES = [
  'edit.yaml',
  'script.yaml',
  'segments.yaml',
  'edit/choices.json',
  'edit/segments.yaml',
  'edit/takes.yaml',
  'edit/words.json',
  'edit/timeline.json',
  'edit/review_notes.json',
] as const;

/**
 * Basenames that look like credential material. A referenced file with
 * such a name is never copied into a sandbox, even when `edit.yaml`
 * names it: an agent never needs a secret to draft a station.
 */
const SENSITIVE_BASENAME_PATTERN =
  /(^|[._-])(secrets?|credentials?|tokens?|passwords?|passwd|api[_-]?keys?|private[_-]?keys?|access[_-]?keys?)([._-]|$)|^\.env($|\.)/i;

/**
 * Basenames each edit reference key may select. Only the authored file
 * roles of architecture section 3.3 enter a sandbox; any other text
 * file an edit names stays behind even when its name passes the
 * credential denylist.
 */
const REFERENCED_AUTHORED_BASENAMES: Readonly<Record<string, readonly string[]>> = {
  script: ['script.yaml'],
  choices: ['choices.json'],
  segments: ['segments.yaml', 'segments.yml'],
};

/**
 * Module-private identity records of sandboxes `createSandbox` made in
 * this process. Disposal reads the recorded device and inode from here
 * instead of trusting fields on a caller-supplied record, so a forged
 * `dirIdentity` can never authorize deleting a folder this module did
 * not create.
 */
const sandboxIdentityRecords = new Map<
  string,
  { dev: string; ino: string; prefix: string; disposed: boolean }
>();

/**
 * Directories never copied or scanned: VCS and Cutroom state plus
 * installed dependencies are not edit text, and the bundle folder is
 * the sandbox's own output area (the output check ignores it).
 */
const SKIPPED_DIRECTORY_NAMES = new Set(['node_modules']);

/** One worked example file in the bundle. */
export interface SandboxBundleExample {
  /** File name inside `.bundle/examples/`; a clean relative path. */
  name: string;
  /** Full example text (a golden spec or preset snippet). */
  text: string;
}

/** One still image in the bundle, at a noted frame range. */
export interface SandboxBundleStill {
  /** File name inside `.bundle/stills/`; a clean relative path. */
  name: string;
  /** Still bytes, or its UTF-8 text when the caller holds text. */
  data: string | Uint8Array;
}

/**
 * Everything written into one sandbox beside the copied edit files:
 * the server-built station bundle (P12.03 builds it in
 * `packages/server/src/agents/bundle.ts`) in file form. The notes and
 * findings travel both as files (so a headless CLI can read them) and
 * as structured values on {@link AgentSandbox.bundle}.
 */
export interface SandboxBundleContents {
  /** Station skill text. */
  skillText: string;
  /** The format playbook section for this station. */
  playbookText: string;
  /** The resolved preset, serialized as YAML text. */
  presetText: string;
  /** Worked examples, written under `.bundle/examples/`. */
  examples: readonly SandboxBundleExample[];
  /** Stills at the noted ranges, written under `.bundle/stills/`. */
  stills: readonly SandboxBundleStill[];
  /** Transcript text, when the edit has one. */
  transcriptText?: string;
  /** Open notes for this station, oldest first. */
  notes: readonly Note[];
  /** The current lint, check and QA findings. */
  findings: readonly Finding[];
}

/**
 * One created sandbox: its folder, the frozen-contract bundle paths
 * inside it, the copied edit files with their content hashes (the
 * output check diffs against this snapshot), and the input bundle
 * hash `agent_runs.input_bundle_sha256` records.
 */
export interface AgentSandbox {
  /** Absolute temp folder; the only writable place for the agent. */
  dir: string;
  /** Temp folder name prefix; the dispose guard checks it. */
  prefix: string;
  /**
   * Identity of the folder `createSandbox` made, as `dev:ino` from
   * `lstat`. Dispose compares it against the folder now at `dir`, so a
   * forged or wrong record cannot delete a directory this run never
   * created, even when its name carries the sandbox prefix.
   */
  dirIdentity: string;
  /** Bundle paths inside `dir`, ready for an `AgentJob`. */
  bundle: AgentJobBundle;
  /** Copied edit text files, sandbox-relative and sorted. */
  copiedFiles: string[];
  /** SHA-256 hex per copied file, keyed by sandbox-relative path. */
  snapshotHashes: Readonly<Record<string, string>>;
  /** SHA-256 over every bundle file, notes and findings included. */
  inputBundleSha256: string;
}

/**
 * Options for {@link createSandbox}.
 */
export interface CreateSandboxOptions {
  /** Source edit folder holding `edit.yaml`; copied, never written. */
  sourceEditDir: string;
  /** Bundle parts to write beside the copied edit files. */
  contents: SandboxBundleContents;
  /** Folder the temp sandbox is created in; the OS temp folder by default. */
  tempRoot?: string;
  /** Temp folder prefix; {@link DEFAULT_SANDBOX_PREFIX} by default. */
  prefix?: string;
}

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
function sandboxError(code: string, message: string, hint: string, cause?: unknown): CutroomError {
  return new CutroomError(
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
function filesystemErrorReason(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown filesystem error';
}

/**
 * Reads the `code` property of a caught filesystem error.
 *
 * @param error - Value caught from a filesystem call.
 * @returns The error code when present, otherwise undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * One regular file found by {@link scanSandboxFiles} and its
 * sandbox-relative POSIX path.
 */
export interface ScannedFile {
  /** Sandbox-relative path with `/` separators. */
  relativePath: string;
  /** Absolute path on disk. */
  absolutePath: string;
}

/** Options for {@link scanSandboxFiles}. */
export interface ScanSandboxFilesOptions {
  /**
   * When true, hidden entries and `node_modules` are walked like any
   * other entry (a real root `.bundle` directory excepted): the output
   * check uses this so an agent cannot hide a change where the scan
   * never looks. The default skips them, which is right for reading a
   * source edit and for hashing the bundle folder.
   */
  includeHidden?: boolean;
  /** Most tree entries (files, folders, links, special files) before `CR-E1104`. */
  maxFiles?: number;
}

/**
 * One scan result: regular files, symlinks (recorded, never followed)
 * and everything else (FIFOs, sockets, devices), all sorted. Special
 * files are recorded rather than dropped, because ignoring a FIFO at
 * an output path would let a later unbounded read hang on it.
 */
export interface SandboxScan {
  /** Regular files found, sorted by relative path. */
  files: ScannedFile[];
  /** Symlink paths found, sorted; never followed by any caller. */
  symlinkPaths: string[];
  /** Special-file paths found (FIFO, socket, device), sorted. */
  unsupportedPaths: string[];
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
 * @throws {CutroomError} `CR-E1104` when the tree holds more regular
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
    if (error instanceof CutroomError) {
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
function isTextFile(relativePath: string): boolean {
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
function isSensitiveFileName(relativePath: string): boolean {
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
function isContainedIn(root: string, candidate: string): boolean {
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
 * @throws {CutroomError} `CR-E1104` when the file exceeds `maxBytes`.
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
 * @throws {CutroomError} `CR-E1104` when the file escapes the root, is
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
    if (error instanceof CutroomError) {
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
function referencedAuthoredPaths(editText: string): string[] {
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

/**
 * Validates one named bundle part (an example or a still): the name
 * must be a clean sandbox-relative path and unique among its parts, so
 * writing it under the bundle folder can never escape the sandbox or
 * silently overwrite a sibling part.
 *
 * @param partKind - `example` or `still`, for the message.
 * @param names - Names seen so far in this part list.
 * @param name - Candidate part name.
 * @throws {CutroomError} `CR-E1104` for an unclean or duplicate name.
 */
function checkBundlePartName(partKind: string, names: Set<string>, name: string): void {
  // A hidden segment (`.notes`, `sub/.private/x`) would be written to
  // disk but skipped by directory scanners, so the input-bundle hash
  // could never see it. Reject hidden names outright instead of
  // shipping bundle bytes the audit hash misses.
  if (name.split('/').some((segment) => segment.startsWith('.'))) {
    throw sandboxError(
      'CR-E1104',
      `Sandbox ${partKind} name '${name}' is a hidden file name.`,
      'Name bundle files without a leading dot in any path segment.',
    );
  }
  const problem = sandboxPathProblem(name);
  if (problem !== undefined) {
    throw sandboxError(
      'CR-E1104',
      `Sandbox ${partKind} name '${name}' is not clean: ${problem}.`,
      'Name bundle files with a plain relative path inside the bundle folder.',
    );
  }
  if (names.has(name)) {
    throw sandboxError(
      'CR-E1104',
      `Sandbox has two ${partKind}s named '${name}'.`,
      'Give every bundle file a unique name.',
    );
  }
  // A file and a folder can never share one path prefix (`a` beside
  // `a/b`): reject the pair here, before any temp folder exists,
  // instead of failing halfway through writing the bundle.
  for (const seenName of names) {
    if (name.startsWith(`${seenName}/`) || seenName.startsWith(`${name}/`)) {
      throw sandboxError(
        'CR-E1104',
        `Sandbox ${partKind} names '${seenName}' and '${name}' collide as a file and a folder.`,
        'Give every bundle file a unique name that is not a folder of another bundle file.',
      );
    }
  }
  names.add(name);
}

/**
 * Writes one bundle text file under `.bundle/`, creating its folder.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Path inside `.bundle/`, already validated clean.
 * @param text - File text.
 */
async function writeBundleText(
  sandboxDir: string,
  relativePath: string,
  text: string,
): Promise<void> {
  const destination = join(sandboxDir, SANDBOX_BUNDLE_DIR, ...relativePath.split('/'));
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, text, 'utf8');
}

/**
 * Projects one finding to the fields an agent may see. The `data`
 * payload (paths, counts, host details) and the docs link are dropped:
 * they travel verbatim in server records, but a sandbox bundle is
 * handed to an external CLI, so only the actionable text crosses.
 *
 * @param item - Finding to project.
 * @returns The agent-facing finding.
 */
export function agentFacingFinding(item: Finding): Finding {
  return {
    code: item.code,
    severity: item.severity,
    message: item.message,
    hint: item.hint,
    ...(item.location === undefined ? {} : { location: { ...item.location } }),
  };
}

/**
 * Refuses one oversized bundle text before any temp folder exists.
 *
 * @param label - Part name for the message, such as `skill text`.
 * @param byteLength - Part size in bytes.
 * @throws {CutroomError} `CR-E1104` when the part exceeds the file limit.
 */
function checkBundlePartSize(label: string, byteLength: number): void {
  if (byteLength > SANDBOX_MAX_FILE_BYTES) {
    throw sandboxError(
      'CR-E1104',
      `The sandbox ${label} is ${String(byteLength)} bytes, over the ${String(SANDBOX_MAX_FILE_BYTES)} byte limit.`,
      'Shrink the bundle part or raise the sandbox size limit deliberately.',
    );
  }
}

/**
 * Creates one per-job sandbox: a fresh temp folder with copies of the
 * source edit's text files only (media, hidden state and symlinks are
 * left behind), the bundle parts under `.bundle/`, a content-hash
 * snapshot of the copied files, and the frozen-contract bundle paths.
 * On any failure the half-built folder is removed again, so a failed
 * creation leaves no writable copy behind.
 *
 * @param options - Source edit folder, bundle contents and temp settings.
 * @returns The created sandbox, ready for `buildAgentJob`.
 * @throws {CutroomError} `CR-E1103` when the source folder holds no
 *   `edit.yaml` or a required bundle text is empty; `CR-E1104` for an
 *   unclean, duplicate or prefix-colliding bundle file name, a temp
 *   folder that cannot be created, or a sandbox build failure.
 */
export async function createSandbox(options: CreateSandboxOptions): Promise<AgentSandbox> {
  const { contents } = options;
  // Validate every bundle part before touching the filesystem, so a
  // bad bundle fails before a temp folder exists to clean up.
  if (contents.skillText.trim() === '') {
    throw sandboxError(
      'CR-E1103',
      'The station bundle has no skill text.',
      'Build the bundle with the station skill text included.',
    );
  }
  if (contents.playbookText.trim() === '') {
    throw sandboxError(
      'CR-E1103',
      'The station bundle has no playbook text.',
      'Build the bundle with the playbook section for the station included.',
    );
  }
  if (contents.presetText.trim() === '') {
    throw sandboxError(
      'CR-E1103',
      'The station bundle has no preset text.',
      'Build the bundle with the resolved preset included.',
    );
  }
  const exampleNames = new Set<string>();
  for (const example of contents.examples) {
    checkBundlePartName('example', exampleNames, example.name);
  }
  const stillNames = new Set<string>();
  for (const still of contents.stills) {
    checkBundlePartName('still', stillNames, still.name);
  }
  // Resource limits land before any file is copied or written: a
  // bundle part past the per-file limit, the bundle as a whole past the
  // aggregate byte cap, or a part list past the count limit refuses
  // here instead of filling a temp folder.
  let totalBundleBytes = 0;
  const countBundlePart = (label: string, byteLength: number): void => {
    checkBundlePartSize(label, byteLength);
    totalBundleBytes += byteLength;
    if (totalBundleBytes > SANDBOX_MAX_TOTAL_BYTES) {
      throw sandboxError(
        'CR-E1104',
        `The station bundle is larger than ${String(SANDBOX_MAX_TOTAL_BYTES)} bytes in total.`,
        'Trim the bundle parts, stills or examples to what this station needs.',
      );
    }
  };
  countBundlePart('skill text', Buffer.byteLength(contents.skillText, 'utf8'));
  countBundlePart('playbook text', Buffer.byteLength(contents.playbookText, 'utf8'));
  countBundlePart('preset text', Buffer.byteLength(contents.presetText, 'utf8'));
  if (contents.transcriptText !== undefined) {
    countBundlePart('transcript text', Buffer.byteLength(contents.transcriptText, 'utf8'));
  }
  for (const example of contents.examples) {
    countBundlePart(`example '${example.name}'`, Buffer.byteLength(example.text, 'utf8'));
  }
  for (const still of contents.stills) {
    const stillBytes =
      typeof still.data === 'string'
        ? Buffer.byteLength(still.data, 'utf8')
        : still.data.byteLength;
    countBundlePart(`still '${still.name}'`, stillBytes);
  }
  const bundleFileCount = 5 + contents.examples.length + contents.stills.length;
  if (
    bundleFileCount > SANDBOX_MAX_FILES ||
    contents.notes.length > SANDBOX_MAX_FILES ||
    contents.findings.length > SANDBOX_MAX_FILES
  ) {
    throw sandboxError(
      'CR-E1104',
      `The station bundle holds more than ${String(SANDBOX_MAX_FILES)} parts, notes or findings.`,
      'Trim the bundle to the parts this station needs.',
    );
  }
  const agentFindings = contents.findings.map(agentFacingFinding);
  const notesText = `${JSON.stringify(contents.notes, null, 2)}\n`;
  const findingsText = `${JSON.stringify(agentFindings, null, 2)}\n`;
  countBundlePart('notes file', Buffer.byteLength(notesText, 'utf8'));
  countBundlePart('findings file', Buffer.byteLength(findingsText, 'utf8'));

  let sourceBytes: ReadonlyMap<string, Buffer>;
  let copiedFiles: string[];
  try {
    const sourceStat = await lstat(options.sourceEditDir);
    if (!sourceStat.isDirectory()) {
      throw sandboxError(
        'CR-E1103',
        `Edit folder ${options.sourceEditDir} is not a folder.`,
        'Pass the folder that holds edit.yaml as the sandbox source.',
      );
    }
    // Selection is explicit: the authored list plus the files
    // edit.yaml references inside the edit. Anything else in the
    // source folder (a credential export ending in .yaml, a stray
    // note) never enters the sandbox.
    let editBytes: Buffer;
    try {
      editBytes = await readContainedSandboxFile(
        options.sourceEditDir,
        join(options.sourceEditDir, 'edit.yaml'),
      );
    } catch (error) {
      if (
        error instanceof CutroomError &&
        error.finding.code === 'CR-E1104' &&
        filesystemErrorCode(error.cause) === 'ENOENT'
      ) {
        throw sandboxError(
          'CR-E1103',
          `Edit folder ${options.sourceEditDir} holds no edit.yaml text file.`,
          'Pass the folder that holds edit.yaml as the sandbox source.',
          error,
        );
      }
      throw error;
    }
    const wantedPaths = new Set<string>([
      ...SANDBOX_AUTHORED_FILES,
      ...referencedAuthoredPaths(editBytes.toString('utf8')),
    ]);
    const scanned = await scanSandboxFiles(options.sourceEditDir);
    const selected = scanned.files.filter(
      (file) =>
        wantedPaths.has(file.relativePath) &&
        isTextFile(file.relativePath) &&
        (file.relativePath === 'edit.yaml' || !isSensitiveFileName(file.relativePath)),
    );
    copiedFiles = selected.map((file) => file.relativePath);
    if (!copiedFiles.includes('edit.yaml')) {
      throw sandboxError(
        'CR-E1103',
        `Edit folder ${options.sourceEditDir} holds no edit.yaml text file.`,
        'Pass the folder that holds edit.yaml as the sandbox source.',
      );
    }
    // Read every selected file under the containment rules now, with
    // the total-size limit enforced before a temp folder exists. A
    // file replaced by a symlink since the scan refuses here, at open
    // time, instead of being followed into the copy.
    const bytesByPath = new Map<string, Buffer>();
    let totalSourceBytes = 0;
    for (const file of selected) {
      const bytes =
        file.relativePath === 'edit.yaml'
          ? editBytes
          : await readContainedSandboxFile(options.sourceEditDir, file.absolutePath);
      totalSourceBytes += bytes.byteLength;
      if (totalSourceBytes > SANDBOX_MAX_TOTAL_BYTES) {
        throw sandboxError(
          'CR-E1104',
          `The edit text files total more than ${String(SANDBOX_MAX_TOTAL_BYTES)} bytes.`,
          'Remove large text files from the edit folder.',
        );
      }
      bytesByPath.set(file.relativePath, bytes);
    }
    sourceBytes = bytesByPath;
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    throw sandboxError(
      'CR-E1103',
      `Edit folder ${options.sourceEditDir} cannot be read: ${filesystemErrorReason(error)}.`,
      'Pass the folder that holds edit.yaml as the sandbox source.',
    );
  }

  const prefix = options.prefix ?? DEFAULT_SANDBOX_PREFIX;
  if (prefix.trim() === '') {
    // An empty prefix would make the dispose prefix guard match any
    // folder name; refuse it at creation instead.
    throw sandboxError(
      'CR-E1104',
      'The sandbox temp folder prefix is empty.',
      'Pass a non-empty sandbox prefix.',
    );
  }
  const tempRoot = options.tempRoot ?? tmpdir();
  let sandboxDir: string;
  try {
    sandboxDir = await mkdtemp(join(tempRoot, prefix));
  } catch (error) {
    // A bad temp root must surface in the same typed shape as every
    // other sandbox failure, never as a raw filesystem error.
    throw sandboxError(
      'CR-E1104',
      `The sandbox temp folder could not be created in ${tempRoot}: ${filesystemErrorReason(error)}.`,
      'Check that the temp folder exists and can be written to, or pass a temp folder that does.',
    );
  }
  try {
    // The folder identity is recorded before anything is written, so
    // dispose can later prove this is the folder createSandbox made.
    const dirStat = await lstat(sandboxDir);
    const dirIdentity = `${String(dirStat.dev)}:${String(dirStat.ino)}`;
    for (const relativePath of copiedFiles) {
      const destination = join(sandboxDir, ...relativePath.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, sourceBytes.get(relativePath) ?? Buffer.alloc(0), {
        flag: 'wx',
      });
    }
    const snapshotHashes: Record<string, string> = {};
    for (const relativePath of copiedFiles) {
      const bytes = sourceBytes.get(relativePath) ?? Buffer.alloc(0);
      snapshotHashes[relativePath] = createHash('sha256').update(bytes).digest('hex');
    }

    // The input bundle hash covers exactly the files emitted below
    // (notes and findings included as their JSON files), hashed from
    // the bytes written, in sorted path order, so the same bundle
    // always hashes the same way (C3) and no written file can hide
    // from the audit hash.
    const emittedBundleFiles: { relativePath: string; hash: string }[] = [];
    const recordEmitted = (relativePath: string, bytes: Buffer): void => {
      emittedBundleFiles.push({
        relativePath,
        hash: createHash('sha256').update(bytes).digest('hex'),
      });
    };
    const writeEmittedText = async (relativePath: string, text: string): Promise<void> => {
      await writeBundleText(sandboxDir, relativePath, text);
      recordEmitted(relativePath, Buffer.from(text, 'utf8'));
    };
    await writeEmittedText('skill.md', contents.skillText);
    await writeEmittedText('playbook.md', contents.playbookText);
    await writeEmittedText('preset.yaml', contents.presetText);
    await writeEmittedText('notes.json', notesText);
    await writeEmittedText('findings.json', findingsText);
    const examplePaths: string[] = [];
    for (const example of contents.examples) {
      await writeEmittedText(`examples/${example.name}`, example.text);
      examplePaths.push(`${SANDBOX_BUNDLE_DIR}/examples/${example.name}`);
    }
    const stillPaths: string[] = [];
    for (const still of contents.stills) {
      const destination = join(sandboxDir, SANDBOX_BUNDLE_DIR, 'stills', ...still.name.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      const stillBytes =
        typeof still.data === 'string' ? Buffer.from(still.data, 'utf8') : Buffer.from(still.data);
      await writeFile(destination, stillBytes, { flag: 'wx' });
      recordEmitted(`stills/${still.name}`, stillBytes);
      stillPaths.push(`${SANDBOX_BUNDLE_DIR}/stills/${still.name}`);
    }
    let transcriptPath: string | undefined;
    if (contents.transcriptText !== undefined) {
      await writeEmittedText('transcript.txt', contents.transcriptText);
      transcriptPath = `${SANDBOX_BUNDLE_DIR}/transcript.txt`;
    }
    emittedBundleFiles.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const bundleHash = createHash('sha256');
    for (const emitted of emittedBundleFiles) {
      bundleHash.update(`${SANDBOX_BUNDLE_DIR}/${emitted.relativePath}\n${emitted.hash}\n`);
    }

    // Record the authoritative identity privately before returning the
    // handle, so disposal never trusts caller-supplied device/inode
    // fields to authorize a recursive delete.
    sandboxIdentityRecords.set(sandboxDir, {
      dev: String(dirStat.dev),
      ino: String(dirStat.ino),
      prefix,
      disposed: false,
    });
    return {
      dir: sandboxDir,
      prefix,
      dirIdentity,
      bundle: {
        skill: `${SANDBOX_BUNDLE_DIR}/skill.md`,
        playbook: `${SANDBOX_BUNDLE_DIR}/playbook.md`,
        preset: `${SANDBOX_BUNDLE_DIR}/preset.yaml`,
        examples: examplePaths,
        notes: [...contents.notes],
        stills: stillPaths,
        ...(transcriptPath === undefined ? {} : { transcript: transcriptPath }),
        findings: agentFindings,
      },
      copiedFiles,
      snapshotHashes,
      inputBundleSha256: bundleHash.digest('hex'),
    };
  } catch (error) {
    // A half-built sandbox is a writable copy of an edit with no
    // owner; remove it before the failure reaches the caller.
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof CutroomError) {
      throw error;
    }
    throw sandboxError(
      'CR-E1104',
      `The sandbox folder could not be built: ${filesystemErrorReason(error)}.`,
      'Check the source edit folder and the temp folder, then try again.',
    );
  }
}

/**
 * Removes every entry inside one opened directory handle through its
 * `/proc/self/fd` path, so deletion follows the directory inode that
 * was opened and verified rather than re-resolving the sandbox
 * pathname after a check.
 *
 * @param directoryHandle - Open directory handle being emptied.
 */
async function removeDirectoryContents(directoryHandle: FileHandle): Promise<void> {
  const directoryPath = `/proc/self/fd/${String(directoryHandle.fd)}`;
  const entries = await readdir(directoryPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = `${directoryPath}/${entry.name}`;
    if (entry.isDirectory()) {
      const childHandle = await open(
        entryPath,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await removeDirectoryContents(childHandle);
      } finally {
        await childHandle.close();
      }
      await rmdir(entryPath);
    } else {
      await unlink(entryPath);
    }
  }
}

/**
 * Deletes one sandbox folder created by {@link createSandbox}. The
 * recorded folder identity is read from a module-private map, not
 * trusted from the caller's record, and the folder is opened with
 * `O_DIRECTORY | O_NOFOLLOW` before its contents are removed through
 * the opened handle. The folder is renamed to an unpredictable
 * tombstone inside its parent before the final `rmdir`, so a
 * replacement directory at the old pathname is never deleted. Repeating
 * a successful disposal is a no-op.
 *
 * @param sandbox - Sandbox record from {@link createSandbox}.
 * @throws {CutroomError} `CR-E1104` when the record does not match a
 *   sandbox this module created, or the folder was replaced.
 */
export async function disposeSandbox(sandbox: AgentSandbox): Promise<void> {
  const refuse = (): CutroomError =>
    sandboxError(
      'CR-E1104',
      `Refusing to delete ${sandbox.dir} because it is not the sandbox folder this record created.`,
      'Dispose only sandboxes that createSandbox returned.',
    );
  const record = sandboxIdentityRecords.get(sandbox.dir);
  const expectedIdentity = `${record?.dev ?? ''}:${record?.ino ?? ''}`;
  if (
    record === undefined ||
    sandbox.prefix.trim() === '' ||
    sandbox.prefix !== record.prefix ||
    !basename(sandbox.dir).startsWith(sandbox.prefix) ||
    sandbox.dirIdentity !== expectedIdentity
  ) {
    throw refuse();
  }
  if (record.disposed) {
    try {
      await lstat(sandbox.dir);
    } catch {
      return;
    }
    throw refuse();
  }
  let directoryHandle: FileHandle;
  try {
    directoryHandle = await open(
      sandbox.dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch {
    throw refuse();
  }
  let removalFailure: unknown;
  try {
    const opened = await directoryHandle.stat();
    if (
      !opened.isDirectory() ||
      String(opened.dev) !== record.dev ||
      String(opened.ino) !== record.ino
    ) {
      throw refuse();
    }
    await removeDirectoryContents(directoryHandle);
  } catch (error) {
    removalFailure = error;
  }
  try {
    await directoryHandle.close();
  } catch (error) {
    removalFailure ??= error;
  }
  if (removalFailure !== undefined) {
    if (removalFailure instanceof CutroomError) {
      throw removalFailure;
    }
    throw sandboxError(
      'CR-E1104',
      `The sandbox folder ${sandbox.dir} could not be removed: ${filesystemErrorReason(removalFailure)}.`,
      'Check the sandbox folder contents and permissions, then try disposing it again.',
      removalFailure,
    );
  }
  // Move the now-empty verified folder to a random tombstone through
  // its parent handle, confirm the moved entry is still that same
  // inode, and remove only that tombstone. A replacement directory that
  // appeared at the old name is left untouched (and moved back when
  // possible).
  let parentHandle: FileHandle | undefined;
  try {
    parentHandle = await open(
      dirname(sandbox.dir),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const parentPath = `/proc/self/fd/${String(parentHandle.fd)}`;
    const oldPath = `${parentPath}/${basename(sandbox.dir)}`;
    const tombstonePath = `${parentPath}/.cutroom-dispose-${randomUUID()}`;
    try {
      await rename(oldPath, tombstonePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // The old path vanished after its contents were removed; there
        // is no replacement directory to touch.
        record.disposed = true;
        return;
      }
      throw refuse();
    }
    let moved: Awaited<ReturnType<typeof lstat>>;
    try {
      moved = await lstat(tombstonePath);
    } catch {
      throw refuse();
    }
    if (String(moved.dev) !== record.dev || String(moved.ino) !== record.ino) {
      await rename(tombstonePath, oldPath).catch(() => undefined);
      throw refuse();
    }
    await rmdir(tombstonePath);
    record.disposed = true;
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    throw refuse();
  } finally {
    await parentHandle?.close().catch(() => undefined);
  }
}
