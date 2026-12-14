import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AGENT_OUTPUT_REJECTED_CODE, CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { loadYaml } from '@cutroom/schema';
import type { StationName } from '@cutroom/schema';

import type { AgentResult, IssueEventInput } from '../adapter.js';
import { sandboxPathProblem } from '../result.js';
import type { AgentSandbox } from './sandbox.js';
import { scanSandboxFiles } from './sandbox.js';

/**
 * The server output check (P12.03; `plan/architecture.md` section 14):
 * after an agent run, compare what the sandbox holds against the
 * snapshot taken at creation, reject every change outside the
 * station's allowed files with `CR-E9301` and an issue event, lint the
 * accepted result, and hand the changed spec to the version store as a
 * new `edit_versions` row authored `agent:<run id>`.
 *
 * Lint and storage are caller ports, in the same shape P12.01 used for
 * the job queue: Cutroom's lint lives in the CLI package (above this
 * one in the tier stack) and the database writes live in the server,
 * so this module owns the check and the caller owns those two effects.
 */

/**
 * The files a station agent may change (section 14): the edit, its
 * script, the picks and segments files, and the caption overrides,
 * which live inside `edit.yaml`. The same list every station gets;
 * `@cutroom/mcp` carries the matching list for its `--scope` guard
 * (it sits above this package, so the list is stated here too).
 */
export const AGENT_STATION_ALLOWED_FILES = [
  'edit.yaml',
  'script.yaml',
  'edit/choices.json',
  'edit/segments.yaml',
] as const;

/**
 * Whether one sandbox-relative path is a station file an agent may
 * change. Unclean paths (absolute, escaping, backslash) never match,
 * so a reported `../edit.yaml` is outside by construction.
 *
 * @param relativePath - Sandbox-relative path to test.
 * @returns Whether the path is exactly a station allowed file.
 */
export function isStationAllowedFile(relativePath: string): boolean {
  if (sandboxPathProblem(relativePath) !== undefined) {
    return false;
  }
  return (AGENT_STATION_ALLOWED_FILES as readonly string[]).includes(relativePath);
}

/**
 * The record the version store persists as one `edit_versions` row
 * (section 11): the parsed spec, script, choices and segments from
 * the sandbox after the run, the spec file hash, and the
 * `agent:<run id>` author. Choices and segments ride along because a
 * station may change only those files (section 14); without them a
 * choices-only or segments-only run would store a stale spec and the
 * change would be lost when the sandbox is disposed.
 */
export interface EditVersionRecord {
  /** Edit the new version belongs to (`edit_versions.edit_id`). */
  editId: string;
  /** Previous version id, or `null` for the first version. */
  parentVersionId: string | null;
  /** Parsed `edit.yaml` object (`edit_versions.spec`). */
  spec: Record<string, unknown>;
  /** Parsed `script.yaml` object, or `null` when the edit has none. */
  script: Record<string, unknown> | null;
  /** Parsed `edit/choices.json` object, or `null` when the edit has none. */
  choices: Record<string, unknown> | null;
  /**
   * Parsed `edit/segments.yaml` document (a list of segment rows in
   * the shape `edit.yaml` references), or `null` when absent.
   */
  segments: unknown;
  /** SHA-256 hex of the sandbox `edit.yaml` bytes (`spec_sha256`). */
  specSha256: string;
  /** `agent:<run id>` (`edit_versions.author`). */
  author: string;
  /** Why this version exists (the run summary by default). */
  reason: string;
}

/**
 * What the output check decided for one agent result.
 */
export type AgentOutputVerdict =
  | {
      status: 'accepted';
      /** Changed sandbox-relative files, sorted (reported and actual). */
      changedFiles: string[];
      /** Stored version id; absent when nothing changed. */
      versionId?: string;
      /** Lint findings (warnings may ride along on an accepted result). */
      lintFindings: Finding[];
    }
  | {
      status: 'rejected';
      /** The `CR-E9301` finding naming the offending files. */
      finding: Finding;
      /** The issue event the rejection records (kind `wrong`). */
      issueEvent: IssueEventInput;
      /** Files outside the station list, sorted. */
      offendingFiles: string[];
    }
  | {
      status: 'lint-failed';
      /** Error findings from lint or spec parsing; nothing was stored. */
      findings: Finding[];
    }
  | {
      status: 'agent-failed';
      /** The agent's own failure summary, passed through untouched. */
      summary: string;
    };

/**
 * Options for {@link checkAgentOutput}: the finished sandbox and run,
 * plus the lint and store effects the caller supplies.
 */
export interface AgentOutputCheckOptions {
  /** Sandbox the agent ran in, with its creation snapshot. */
  sandbox: AgentSandbox;
  /** The adapter result under check. */
  result: AgentResult;
  /** Station that ran; recorded on the finding and issue event. */
  station?: StationName;
  /** Agent run id; the stored author is `agent:<runId>`. */
  runId: string;
  /** Edit the new version belongs to. */
  editId: string;
  /** Previous version id for the new row; `null` when none. */
  parentVersionId?: string | null;
  /** Version reason; the result summary when omitted. */
  reason?: string;
  /**
   * Lints the sandbox folder and returns its findings. Required: the
   * check never stores an unlinted spec.
   */
  lintSandbox: (sandboxDir: string) => Promise<Finding[]>;
  /**
   * Persists one version record and returns its new version id. The
   * server implements this over `packages/db` (P12.05 wires it).
   */
  storeEditVersion: (record: EditVersionRecord) => Promise<string>;
  /** Records the rejection issue event; the verdict carries it either way. */
  recordIssueEvent?: (event: IssueEventInput) => Promise<void>;
}

/**
 * SHA-256 hex of one file's bytes inside the sandbox.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Sandbox-relative file path.
 * @returns The lowercase hex digest.
 */
async function sha256OfSandboxFile(sandboxDir: string, relativePath: string): Promise<string> {
  const bytes = await readFile(join(sandboxDir, ...relativePath.split('/')));
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Compares one scan of the sandbox against the creation snapshot:
 * modified and new files by hash, deleted files by absence.
 *
 * @param sandbox - Sandbox with its creation snapshot.
 * @param scannedPaths - Regular file paths from one scan of the sandbox.
 * @returns The paths whose bytes differ from the snapshot.
 */
async function changedPathsInScan(
  sandbox: AgentSandbox,
  scannedPaths: readonly string[],
): Promise<Set<string>> {
  const changed = new Set<string>();
  const seen = new Set<string>(scannedPaths);
  for (const relativePath of scannedPaths) {
    const currentHash = await sha256OfSandboxFile(sandbox.dir, relativePath);
    if (sandbox.snapshotHashes[relativePath] !== currentHash) {
      changed.add(relativePath);
    }
  }
  for (const snapshotPath of Object.keys(sandbox.snapshotHashes)) {
    if (!seen.has(snapshotPath)) {
      changed.add(snapshotPath);
    }
  }
  return changed;
}

/**
 * Scans one sandbox folder, turning a raw filesystem failure (folder
 * deleted by the agent, unreadable entry) into the registered
 * `CR-E1104` error callers of this module already handle.
 *
 * @param sandboxDir - Sandbox folder to scan.
 * @returns Regular files and symlink paths from {@link scanSandboxFiles}.
 * @throws {CutroomError} `CR-E1104` when the folder cannot be scanned.
 */
async function scanSandboxOrThrow(
  sandboxDir: string,
): Promise<Awaited<ReturnType<typeof scanSandboxFiles>>> {
  try {
    return await scanSandboxFiles(sandboxDir);
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    throw new CutroomError(
      finding('CR-E1104', {
        message: `The sandbox folder ${sandboxDir} cannot be read: ${error instanceof Error ? error.message : 'unknown filesystem error'}.`,
        hint: 'Recreate the sandbox and run the station again; the agent result cannot be checked without it.',
      }),
    );
  }
}

/**
 * Lists the files whose bytes differ from the creation snapshot:
 * modified, new and deleted files, bundle folder excluded. Symlinks
 * are excluded here and reported by the check separately, because a
 * symlink is offending at any path (it can point outside the sandbox).
 *
 * @param sandbox - Sandbox with its creation snapshot.
 * @returns Sorted sandbox-relative paths that actually changed.
 * @throws {CutroomError} `CR-E1104` when the sandbox folder cannot be scanned.
 */
export async function listSandboxChangedFiles(sandbox: AgentSandbox): Promise<string[]> {
  const { files } = await scanSandboxOrThrow(sandbox.dir);
  const changed = await changedPathsInScan(
    sandbox,
    files.map((file) => file.relativePath),
  );
  return [...changed].sort();
}

/**
 * Reads one sandbox YAML file and parses it as a plain object for the
 * version record. A missing optional file reads as `null`; a parse
 * failure or a non-object document is a lint-level finding, because
 * the lint verdict is where the caller learns the spec is broken.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Sandbox-relative YAML path.
 * @param required - Whether a missing file is a finding.
 * @returns The parsed object or `null`, plus any findings.
 */
async function readSandboxYamlObject(
  sandboxDir: string,
  relativePath: string,
  required: boolean,
): Promise<{ value: Record<string, unknown> | null; findings: Finding[] }> {
  let text: string;
  try {
    text = await readFile(join(sandboxDir, ...relativePath.split('/')), 'utf8');
  } catch {
    if (!required) {
      return { value: null, findings: [] };
    }
    return {
      value: null,
      findings: [
        finding('CR-E1103', {
          message: `The agent result has no ${relativePath} in the sandbox.`,
          hint: 'Restore the file, or run the station again.',
          location: { file: relativePath },
        }),
      ],
    };
  }
  const loaded = loadYaml(text, { file: relativePath, env: {}, envAllowedKeyPaths: [] });
  const errorFindings = loaded.findings.filter((item) => item.severity === 'error');
  if (errorFindings.length > 0 || loaded.data === undefined) {
    return { value: null, findings: errorFindings };
  }
  if (typeof loaded.data !== 'object' || loaded.data === null || Array.isArray(loaded.data)) {
    return {
      value: null,
      findings: [
        finding('CR-E1102', {
          message: `${relativePath} must hold one YAML object at its top level.`,
          hint: 'Write the spec as key and value pairs at the top level.',
          location: { file: relativePath },
        }),
      ],
    };
  }
  return { value: loaded.data as Record<string, unknown>, findings: [] };
}

/**
 * Reads the optional `edit/choices.json` from the sandbox and parses
 * it as a plain JSON object for the version record. A missing file
 * reads as `null`; invalid JSON or a non-object document is a
 * lint-level finding, so a broken picks file is never stored.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Sandbox-relative JSON path.
 * @returns The parsed object or `null`, plus any findings.
 */
async function readSandboxJsonObject(
  sandboxDir: string,
  relativePath: string,
): Promise<{ value: Record<string, unknown> | null; findings: Finding[] }> {
  let text: string;
  try {
    text = await readFile(join(sandboxDir, ...relativePath.split('/')), 'utf8');
  } catch {
    return { value: null, findings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      value: null,
      findings: [
        finding('CR-E1105', {
          message: `${relativePath} is not valid JSON.`,
          hint: 'Write the choices as one JSON object keyed by segment id.',
          location: { file: relativePath },
        }),
      ],
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      value: null,
      findings: [
        finding('CR-E1102', {
          message: `${relativePath} must hold one JSON object at its top level.`,
          hint: 'Write the choices as one JSON object keyed by segment id.',
          location: { file: relativePath },
        }),
      ],
    };
  }
  return { value: parsed as Record<string, unknown>, findings: [] };
}

/**
 * Reads the optional `edit/segments.yaml` from the sandbox and parses
 * it as a YAML document for the version record. Unlike the spec, the
 * segments document is a list of segment rows, so any parsed document
 * passes through untouched. A missing or empty file reads as `null`;
 * a parse failure is a lint-level finding, so a broken segments file
 * is never stored.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Sandbox-relative YAML path.
 * @returns The parsed document or `null`, plus any findings.
 */
async function readSandboxYamlDocument(
  sandboxDir: string,
  relativePath: string,
): Promise<{ value: unknown; findings: Finding[] }> {
  let text: string;
  try {
    text = await readFile(join(sandboxDir, ...relativePath.split('/')), 'utf8');
  } catch {
    return { value: null, findings: [] };
  }
  const loaded = loadYaml(text, { file: relativePath, env: {}, envAllowedKeyPaths: [] });
  const errorFindings = loaded.findings.filter((item) => item.severity === 'error');
  if (errorFindings.length > 0) {
    return { value: null, findings: errorFindings };
  }
  return { value: loaded.data ?? null, findings: [] };
}

/**
 * Checks one finished agent run and, when it is accepted, stores the
 * new edit version. The check trusts neither half of the result: the
 * reported `changedFiles` and the actual sandbox diff (against the
 * creation snapshot) must both stay inside the station allowed list,
 * and any symlink in the sandbox is offending at any path. A rejected
 * result records its issue event through the optional sink and stores
 * nothing; a lint failure (error findings, or an unparseable spec)
 * also stores nothing, so the caller can send the findings back to
 * the agent (P12.05). A `no-change` result is accepted with no lint
 * and no store call.
 *
 * @param options - Sandbox, result, run identity and effect ports.
 * @returns The verdict described above.
 * @throws {CutroomError} `CR-E1104` when `runId` or `editId` is empty,
 *   or when the sandbox folder cannot be scanned (for example, the
 *   agent deleted it).
 */
export async function checkAgentOutput(
  options: AgentOutputCheckOptions,
): Promise<AgentOutputVerdict> {
  if (options.runId.trim() === '' || options.editId.trim() === '') {
    throw new CutroomError(
      finding('CR-E1104', {
        message: 'The output check needs a run id and an edit id.',
        hint: 'Pass the agent run id and the edit id from the claimed job.',
      }),
    );
  }
  const { result } = options;
  if (result.outcome === 'failed') {
    return { status: 'agent-failed', summary: result.summary };
  }

  const { files, symlinkPaths } = await scanSandboxOrThrow(options.sandbox.dir);
  const actualChanged = await changedPathsInScan(
    options.sandbox,
    files.map((file) => file.relativePath),
  );

  const offending = new Set<string>(symlinkPaths);
  for (const reported of result.changedFiles) {
    if (!isStationAllowedFile(reported)) {
      offending.add(reported);
    }
  }
  for (const actual of actualChanged) {
    if (!isStationAllowedFile(actual)) {
      offending.add(actual);
    }
  }
  if (offending.size > 0) {
    const offendingFiles = [...offending].sort();
    const firstOffendingFile = offendingFiles[0];
    const rejectionFinding = finding(AGENT_OUTPUT_REJECTED_CODE, {
      message: `The agent changed files outside its station: ${offendingFiles.join(', ')}.`,
      ...(firstOffendingFile === undefined ? {} : { location: { file: firstOffendingFile } }),
      data: {
        ...(options.station === undefined ? {} : { station: options.station }),
        runId: options.runId,
        files: offendingFiles,
        allowedFiles: [...AGENT_STATION_ALLOWED_FILES],
      },
    });
    const issueEvent: IssueEventInput = {
      kind: 'wrong',
      code: AGENT_OUTPUT_REJECTED_CODE,
      text: rejectionFinding.message,
      data: {
        ...(options.station === undefined ? {} : { station: options.station }),
        runId: options.runId,
        files: offendingFiles,
      },
    };
    if (options.recordIssueEvent !== undefined) {
      await options.recordIssueEvent(issueEvent);
    }
    return { status: 'rejected', finding: rejectionFinding, issueEvent, offendingFiles };
  }

  const changedFiles = [...new Set([...result.changedFiles, ...actualChanged])].sort();
  if (changedFiles.length === 0) {
    return { status: 'accepted', changedFiles: [], lintFindings: [] };
  }

  const lintFindings = await options.lintSandbox(options.sandbox.dir);
  if (lintFindings.some((item) => item.severity === 'error')) {
    return { status: 'lint-failed', findings: lintFindings };
  }

  const specRead = await readSandboxYamlObject(options.sandbox.dir, 'edit.yaml', true);
  const scriptRead = await readSandboxYamlObject(options.sandbox.dir, 'script.yaml', false);
  const choicesRead = await readSandboxJsonObject(options.sandbox.dir, 'edit/choices.json');
  const segmentsRead = await readSandboxYamlDocument(options.sandbox.dir, 'edit/segments.yaml');
  const parseFindings = [
    ...specRead.findings,
    ...scriptRead.findings,
    ...choicesRead.findings,
    ...segmentsRead.findings,
  ];
  if (parseFindings.length > 0 || specRead.value === null) {
    return {
      status: 'lint-failed',
      findings: parseFindings.length > 0 ? parseFindings : lintFindings,
    };
  }

  const versionId = await options.storeEditVersion({
    editId: options.editId,
    parentVersionId: options.parentVersionId ?? null,
    spec: specRead.value,
    script: scriptRead.value,
    choices: choicesRead.value,
    segments: segmentsRead.value,
    specSha256: await sha256OfSandboxFile(options.sandbox.dir, 'edit.yaml'),
    author: `agent:${options.runId}`,
    reason: options.reason ?? result.summary,
  });
  return { status: 'accepted', changedFiles, versionId, lintFindings };
}
