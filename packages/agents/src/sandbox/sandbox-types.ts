import type { Finding } from '@cutwright/core';
import type { Note } from '@cutwright/schema';

import type { AgentJobBundle } from '../adapter.js';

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
export const DEFAULT_SANDBOX_PREFIX = 'cutwright-sandbox-';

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
export const SENSITIVE_BASENAME_PATTERN =
  /(^|[._-])(secrets?|credentials?|tokens?|passwords?|passwd|api[_-]?keys?|private[_-]?keys?|access[_-]?keys?)([._-]|$)|^\.env($|\.)/i;

/**
 * Basenames each edit reference key may select. Only the authored file
 * roles of architecture section 3.3 enter a sandbox; any other text
 * file an edit names stays behind even when its name passes the
 * credential denylist.
 */
export const REFERENCED_AUTHORED_BASENAMES: Readonly<Record<string, readonly string[]>> = {
  script: ['script.yaml'],
  choices: ['choices.json'],
  segments: ['segments.yaml', 'segments.yml'],
};

/**
 * Directories never copied or scanned: VCS and Cutwright state plus
 * installed dependencies are not edit text, and the bundle folder is
 * the sandbox's own output area (the output check ignores it).
 */
export const SKIPPED_DIRECTORY_NAMES = new Set(['node_modules']);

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
