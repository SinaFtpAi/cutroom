import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rmdir,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { CutwrightError } from '@cutwright/core';

import {
  filesystemErrorCode,
  filesystemErrorReason,
  isSensitiveFileName,
  isTextFile,
  readContainedSandboxFile,
  referencedAuthoredPaths,
  sandboxError,
  scanSandboxFiles,
} from './sandbox-fs.js';
import {
  SANDBOX_AUTHORED_FILES,
  SANDBOX_BUNDLE_DIR,
  SANDBOX_MAX_FILES,
  SANDBOX_MAX_TOTAL_BYTES,
  DEFAULT_SANDBOX_PREFIX,
} from './sandbox-types.js';
import type { AgentSandbox, CreateSandboxOptions } from './sandbox-types.js';
import {
  agentFacingFinding,
  checkBundlePartName,
  checkBundlePartSize,
  writeBundleText,
} from './sandbox-bundle.js';

export {
  SANDBOX_AUTHORED_FILES,
  SANDBOX_BUNDLE_DIR,
  SANDBOX_MAX_FILE_BYTES,
  SANDBOX_MAX_FILES,
  SANDBOX_MAX_TOTAL_BYTES,
  SANDBOX_TEXT_EXTENSIONS,
} from './sandbox-types.js';
export type {
  AgentSandbox,
  CreateSandboxOptions,
  SandboxBundleContents,
  SandboxBundleExample,
  SandboxBundleStill,
  SandboxScan,
  ScanSandboxFilesOptions,
  ScannedFile,
} from './sandbox-types.js';
export { readContainedSandboxFile, scanSandboxFiles } from './sandbox-fs.js';
export { agentFacingFinding } from './sandbox-bundle.js';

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
 * Creates one per-job sandbox: a fresh temp folder with copies of the
 * source edit's text files only (media, hidden state and symlinks are
 * left behind), the bundle parts under `.bundle/`, a content-hash
 * snapshot of the copied files, and the frozen-contract bundle paths.
 * On any failure the half-built folder is removed again, so a failed
 * creation leaves no writable copy behind.
 *
 * @param options - Source edit folder, bundle contents and temp settings.
 * @returns The created sandbox, ready for `buildAgentJob`.
 * @throws {CutwrightError} `CR-E1103` when the source folder holds no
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
        error instanceof CutwrightError &&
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
    if (error instanceof CutwrightError) {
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
    if (error instanceof CutwrightError) {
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
 * @throws {CutwrightError} `CR-E1104` when the record does not match a
 *   sandbox this module created, or the folder was replaced.
 */
export async function disposeSandbox(sandbox: AgentSandbox): Promise<void> {
  const refuse = (): CutwrightError =>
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
    if (removalFailure instanceof CutwrightError) {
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
    const tombstonePath = `${parentPath}/.cutwright-dispose-${randomUUID()}`;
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
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw refuse();
  } finally {
    await parentHandle?.close().catch(() => undefined);
  }
}
