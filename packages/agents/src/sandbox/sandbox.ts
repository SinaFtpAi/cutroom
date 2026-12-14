import { createHash } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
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
 * folder whose name does not carry the sandbox prefix, so a caller bug
 * can never turn dispose into a recursive delete of a real edit folder.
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
 * @returns The error to throw.
 */
function sandboxError(code: string, message: string, hint: string): CutroomError {
  return new CutroomError(finding(code, { message, hint }));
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
 * One regular file found by {@link scanSandboxFiles} and its
 * sandbox-relative POSIX path.
 */
export interface ScannedFile {
  /** Sandbox-relative path with `/` separators. */
  relativePath: string;
  /** Absolute path on disk. */
  absolutePath: string;
}

/**
 * Scans one folder tree the way sandbox creation and the output check
 * both need: regular files in sorted order, symlinks recorded but
 * never followed, hidden entries and dependency folders skipped. A
 * symlink is never followed because a link inside the edit could point
 * outside it, and the sandbox must contain no path out (P7.04 guards
 * the MCP side; this guard keeps the outside content out entirely).
 *
 * @param rootDir - Folder to scan.
 * @returns Regular files and symlink paths, both sorted by relative path.
 */
export async function scanSandboxFiles(
  rootDir: string,
): Promise<{ files: ScannedFile[]; symlinkPaths: string[] }> {
  const files: ScannedFile[] = [];
  const symlinkPaths: string[] = [];
  async function walk(relativeDir: string): Promise<void> {
    const absoluteDir = relativeDir === '' ? rootDir : join(rootDir, ...relativeDir.split('/'));
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      // Hidden entries (state folders, the bundle folder itself) are
      // never edit text; skipping them also keeps the output check
      // from reading the agent's own bundle copies as changes.
      if (entry.name.startsWith('.') || SKIPPED_DIRECTORY_NAMES.has(entry.name)) {
        continue;
      }
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        symlinkPaths.push(relativePath);
      } else if (entry.isDirectory()) {
        await walk(relativePath);
      } else if (entry.isFile()) {
        files.push({ relativePath, absolutePath: join(rootDir, ...relativePath.split('/')) });
      }
    }
  }
  await walk('');
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  symlinkPaths.sort();
  return { files, symlinkPaths };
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
 * SHA-256 hex of one file's bytes.
 *
 * @param absolutePath - File to hash.
 * @returns The lowercase hex digest.
 */
async function sha256OfFile(absolutePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(absolutePath))
    .digest('hex');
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

  let sourceFiles: ScannedFile[];
  try {
    const sourceStat = await lstat(options.sourceEditDir);
    if (!sourceStat.isDirectory()) {
      throw sandboxError(
        'CR-E1103',
        `Edit folder ${options.sourceEditDir} is not a folder.`,
        'Pass the folder that holds edit.yaml as the sandbox source.',
      );
    }
    const scanned = await scanSandboxFiles(options.sourceEditDir);
    sourceFiles = scanned.files.filter((file) => isTextFile(file.relativePath));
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
  const copiedFiles = sourceFiles.map((file) => file.relativePath);
  if (!copiedFiles.includes('edit.yaml')) {
    throw sandboxError(
      'CR-E1103',
      `Edit folder ${options.sourceEditDir} holds no edit.yaml text file.`,
      'Pass the folder that holds edit.yaml as the sandbox source.',
    );
  }

  const prefix = options.prefix ?? DEFAULT_SANDBOX_PREFIX;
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
    for (const file of sourceFiles) {
      const destination = join(sandboxDir, ...file.relativePath.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(file.absolutePath, destination);
    }
    const snapshotHashes: Record<string, string> = {};
    for (const relativePath of copiedFiles) {
      snapshotHashes[relativePath] = await sha256OfFile(
        join(sandboxDir, ...relativePath.split('/')),
      );
    }

    await writeBundleText(sandboxDir, 'skill.md', contents.skillText);
    await writeBundleText(sandboxDir, 'playbook.md', contents.playbookText);
    await writeBundleText(sandboxDir, 'preset.yaml', contents.presetText);
    await writeBundleText(sandboxDir, 'notes.json', `${JSON.stringify(contents.notes, null, 2)}\n`);
    await writeBundleText(
      sandboxDir,
      'findings.json',
      `${JSON.stringify(contents.findings, null, 2)}\n`,
    );
    const examplePaths: string[] = [];
    for (const example of contents.examples) {
      await writeBundleText(sandboxDir, `examples/${example.name}`, example.text);
      examplePaths.push(`${SANDBOX_BUNDLE_DIR}/examples/${example.name}`);
    }
    const stillPaths: string[] = [];
    for (const still of contents.stills) {
      const destination = join(sandboxDir, SANDBOX_BUNDLE_DIR, 'stills', ...still.name.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, still.data);
      stillPaths.push(`${SANDBOX_BUNDLE_DIR}/stills/${still.name}`);
    }
    let transcriptPath: string | undefined;
    if (contents.transcriptText !== undefined) {
      await writeBundleText(sandboxDir, 'transcript.txt', contents.transcriptText);
      transcriptPath = `${SANDBOX_BUNDLE_DIR}/transcript.txt`;
    }

    // The input bundle hash covers every bundle file (notes and
    // findings included as their JSON files), in sorted path order,
    // so the same bundle always hashes the same way (C3).
    const bundleScan = await scanSandboxFiles(join(sandboxDir, SANDBOX_BUNDLE_DIR));
    const bundleHash = createHash('sha256');
    for (const file of bundleScan.files) {
      const fileHash = await sha256OfFile(file.absolutePath);
      bundleHash.update(`${SANDBOX_BUNDLE_DIR}/${file.relativePath}\n${fileHash}\n`);
    }

    return {
      dir: sandboxDir,
      prefix,
      bundle: {
        skill: `${SANDBOX_BUNDLE_DIR}/skill.md`,
        playbook: `${SANDBOX_BUNDLE_DIR}/playbook.md`,
        preset: `${SANDBOX_BUNDLE_DIR}/preset.yaml`,
        examples: examplePaths,
        notes: [...contents.notes],
        stills: stillPaths,
        ...(transcriptPath === undefined ? {} : { transcript: transcriptPath }),
        findings: [...contents.findings],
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
 * Deletes one sandbox folder created by {@link createSandbox}. Refuses
 * any folder whose name does not start with the sandbox prefix, so a
 * caller bug (a wrong path, a forged record) can never recursively
 * delete a real folder.
 *
 * @param sandbox - Sandbox record from {@link createSandbox}.
 * @throws {CutroomError} `CR-E1104` when the folder name is not a
 *   sandbox folder name.
 */
export async function disposeSandbox(sandbox: AgentSandbox): Promise<void> {
  if (!basename(sandbox.dir).startsWith(sandbox.prefix)) {
    throw sandboxError(
      'CR-E1104',
      `Refusing to delete ${sandbox.dir} because it is not a sandbox folder.`,
      'Dispose only sandboxes that createSandbox returned.',
    );
  }
  await rm(sandbox.dir, { recursive: true, force: true });
}
