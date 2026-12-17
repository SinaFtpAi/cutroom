import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { AGENT_OUTPUT_REJECTED_CODE, CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { SegmentsFileSchema, loadYaml, loadYamlWithSchema } from '@cutwright/schema';
import type { Segment, StationName } from '@cutwright/schema';

import type { AgentResult, IssueEventInput } from '../adapter.js';
import { sandboxPathProblem } from '../result.js';
import type { AgentSandbox, ScannedFile } from './sandbox.js';
import { SANDBOX_MAX_TOTAL_BYTES, readContainedSandboxFile, scanSandboxFiles } from './sandbox.js';

/**
 * The server output check (P12.03; `plan/architecture.md` section 14):
 * after an agent run, compare what the sandbox holds against the
 * snapshot taken at creation, reject every change outside the
 * station's allowed files with `CR-E9301` and an issue event, lint the
 * accepted result, and hand the changed spec to the version store as a
 * new `edit_versions` row authored `agent:<run id>`.
 *
 * Lint and storage are caller ports, in the same shape P12.01 used for
 * the job queue: Cutwright's lint lives in the CLI package (above this
 * one in the tier stack) and the database writes live in the server,
 * so this module owns the check and the caller owns those two effects.
 *
 * The check reads each sandbox file once into a server-owned snapshot
 * (bounded, no-follow reads), then lints a copy of that snapshot,
 * parses the snapshot bytes and hashes the snapshot bytes, so a
 * writer that survives the agent run cannot swap in different bytes
 * between the scan, the lint and the store. References in `edit.yaml`
 * (`script`, `choices`, a string `segments`) are validated against
 * the sandbox boundary before lint sees the snapshot.
 */

/**
 * The files a station agent may change (section 14): the edit, its
 * script, the picks and segments files, and the caption overrides,
 * which live inside `edit.yaml`. The same list every station gets;
 * `@cutwright/mcp` carries the matching list for its `--scope` guard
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
   * Parsed `edit/segments.yaml` rows, validated against the segments
   * schema the CLI lint uses, or `null` when absent.
   */
  segments: Segment[] | null;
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
   * Lints a server-owned snapshot folder holding exactly the bytes
   * this check read, and returns its findings. Required: the check
   * never stores an unlinted spec.
   */
  lintSandbox: (sandboxDir: string) => Promise<Finding[]>;
  /**
   * Persists one version record and returns its new version id. The
   * server implements this over `packages/db` (P12.05 wires it).
   */
  storeEditVersion: (record: EditVersionRecord) => Promise<string>;
  /** Records the rejection issue event; the verdict carries it either way. */
  recordIssueEvent?: (event: IssueEventInput) => Promise<void>;
  /**
   * Validates a structurally canonical `edit/choices.json` against
   * the picks manifest (line and question ids, take numbers and
   * ranges, answer options) and returns one finding per problem.
   * The server supplies this from `@cutwright/takes` `validateChoices`
   * over its takes manifest, which this package cannot build (the
   * proxy duration probe lives outside the sandbox). Without it the
   * check enforces only the canonical structure; with it, a choices
   * file the picks node would reject is a lint failure here and is
   * never stored.
   */
  validateChoices?: (choices: unknown) => Finding[];
}

/** One server-owned snapshot of a sandbox: bytes and hashes per file. */
interface SandboxSnapshot {
  /** File bytes keyed by sandbox-relative path. */
  bytesByPath: ReadonlyMap<string, Buffer>;
  /** SHA-256 hex keyed by sandbox-relative path, from the same bytes. */
  hashesByPath: ReadonlyMap<string, string>;
}

/**
 * Reads every scanned regular file once, under the containment rules
 * (canonical root, no-follow open, per-file and total byte limits),
 * and hashes the bytes read. Nothing later re-reads the sandbox
 * paths, so the scan, the diff, the lint snapshot, the parse and the
 * stored hash all describe the same bytes.
 *
 * @param sandboxDir - Sandbox folder.
 * @param files - Regular files from one strict scan.
 * @returns The snapshot bytes and hashes.
 * @throws {CutwrightError} `CR-E1104` when a file escapes the sandbox,
 *   is replaced during the read, or exceeds a size limit.
 */
async function readSandboxSnapshot(
  sandboxDir: string,
  files: readonly ScannedFile[],
): Promise<SandboxSnapshot> {
  const bytesByPath = new Map<string, Buffer>();
  const hashesByPath = new Map<string, string>();
  let totalBytes = 0;
  for (const file of files) {
    const bytes = await readContainedSandboxFile(sandboxDir, file.absolutePath);
    totalBytes += bytes.byteLength;
    if (totalBytes > SANDBOX_MAX_TOTAL_BYTES) {
      throw new CutwrightError(
        finding('CR-E1104', {
          message: `The sandbox holds more than ${String(SANDBOX_MAX_TOTAL_BYTES)} bytes of text files.`,
          hint: 'Remove generated text from the sandbox, or raise the sandbox size limit deliberately.',
        }),
      );
    }
    bytesByPath.set(file.relativePath, bytes);
    hashesByPath.set(file.relativePath, createHash('sha256').update(bytes).digest('hex'));
  }
  return { bytesByPath, hashesByPath };
}

/**
 * Compares one snapshot of the sandbox against the creation snapshot:
 * modified and new files by hash, deleted files by absence.
 *
 * @param sandbox - Sandbox with its creation snapshot.
 * @param snapshot - Bytes and hashes read in this check.
 * @returns The paths whose bytes differ from the snapshot.
 */
function changedPathsInSnapshot(sandbox: AgentSandbox, snapshot: SandboxSnapshot): Set<string> {
  const changed = new Set<string>();
  for (const [relativePath, currentHash] of snapshot.hashesByPath) {
    if (sandbox.snapshotHashes[relativePath] !== currentHash) {
      changed.add(relativePath);
    }
  }
  for (const snapshotPath of Object.keys(sandbox.snapshotHashes)) {
    if (!snapshot.hashesByPath.has(snapshotPath)) {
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
 * @throws {CutwrightError} `CR-E1104` when the folder cannot be scanned.
 */
async function scanSandboxOrThrow(
  sandboxDir: string,
): Promise<Awaited<ReturnType<typeof scanSandboxFiles>>> {
  try {
    // The strict scan walks hidden entries and `node_modules` too: a
    // change hidden where a lax scan never looks is still a change.
    return await scanSandboxFiles(sandboxDir, { includeHidden: true });
  } catch (error) {
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw new CutwrightError(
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
 * @throws {CutwrightError} `CR-E1104` when the sandbox folder cannot be scanned.
 */
export async function listSandboxChangedFiles(sandbox: AgentSandbox): Promise<string[]> {
  const { files } = await scanSandboxOrThrow(sandbox.dir);
  const snapshot = await readSandboxSnapshot(sandbox.dir, files);
  const changed = changedPathsInSnapshot(sandbox, snapshot);
  return [...changed].sort();
}

/**
 * Parses one snapshot YAML file as a plain object for the version
 * record. A missing optional file reads as `null`; a parse failure or
 * a non-object document is a lint-level finding, because the lint
 * verdict is where the caller learns the spec is broken.
 *
 * @param bytesByPath - Snapshot bytes keyed by relative path.
 * @param relativePath - Sandbox-relative YAML path.
 * @param required - Whether a missing file is a finding.
 * @returns The parsed object or `null`, plus any findings.
 */
function parseSandboxYamlObject(
  bytesByPath: ReadonlyMap<string, Buffer>,
  relativePath: string,
  required: boolean,
): { value: Record<string, unknown> | null; findings: Finding[] } {
  const bytes = bytesByPath.get(relativePath);
  if (bytes === undefined) {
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
  const loaded = loadYaml(bytes.toString('utf8'), {
    file: relativePath,
    env: {},
    envAllowedKeyPaths: [],
  });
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
 * Whether a parsed JSON value is a plain object record.
 *
 * @param value - Value to test.
 * @returns Whether the value is a non-array object.
 */
function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks that a record holds exactly the expected keys, in the same
 * sense the picks consumer (`validateChoices` in `@cutwright/takes`)
 * checks its decoded body.
 *
 * @param value - Record to test.
 * @param expectedKeys - The only keys allowed.
 * @returns Whether the key sets match exactly.
 */
function hasExactKeys(value: Record<string, unknown>, expectedKeys: readonly string[]): boolean {
  const actualKeys = Object.keys(value).sort();
  const wantedKeys = [...expectedKeys].sort();
  return JSON.stringify(actualKeys) === JSON.stringify(wantedKeys);
}

/**
 * Validates the canonical structure of one `edit/choices.json`
 * document: exactly `lines` and `answers`, each line choice a
 * `take`, `other` or `skip` object with its exact keys and a sane
 * range, each answer an `options` list plus `note`. This is the
 * consumer's shape check without a manifest: which takes exist is
 * the picks node's job, but a flat `{"L01": "take-2"}` map that the
 * picks node rejects must never be stored as a version.
 *
 * @param value - Parsed JSON value.
 * @param relativePath - File named in finding locations.
 * @returns One finding per structural problem found.
 */
function choicesStructureFindings(value: unknown, relativePath: string): Finding[] {
  const problems: Finding[] = [];
  const problem = (message: string): void => {
    problems.push(
      finding('CR-E1102', {
        message,
        hint: 'Save the choices again on the picks page, or write the canonical lines and answers structure.',
        location: { file: relativePath },
      }),
    );
  };
  if (!isPlainRecordValue(value) || !hasExactKeys(value, ['lines', 'answers'])) {
    problem(`${relativePath} must hold one JSON object with exactly the lines and answers keys.`);
    return problems;
  }
  const linesValue: unknown = value.lines;
  if (!isPlainRecordValue(linesValue)) {
    problem(`${relativePath} lines must be one JSON object keyed by line id.`);
  } else {
    for (const [lineId, choice] of Object.entries(linesValue)) {
      if (!isPlainRecordValue(choice) || typeof choice.note !== 'string') {
        problem(`${relativePath} lines.${lineId} must be a choice object with a text note.`);
        continue;
      }
      const startValue: unknown = choice.start;
      const endValue: unknown = choice.end;
      const rangeIsSound =
        typeof startValue === 'number' &&
        typeof endValue === 'number' &&
        Number.isFinite(startValue) &&
        Number.isFinite(endValue) &&
        0 <= startValue &&
        startValue < endValue;
      if (choice.choice === 'take') {
        if (
          !hasExactKeys(choice, ['choice', 'take', 'start', 'end', 'note']) ||
          typeof choice.take !== 'number' ||
          !Number.isInteger(choice.take) ||
          choice.take < 1 ||
          !rangeIsSound
        ) {
          problem(
            `${relativePath} lines.${lineId} must be a take choice with a whole take number and a valid range.`,
          );
        }
      } else if (choice.choice === 'other') {
        if (!hasExactKeys(choice, ['choice', 'start', 'end', 'note']) || !rangeIsSound) {
          problem(`${relativePath} lines.${lineId} must be an other choice with a valid range.`);
        }
      } else if (choice.choice === 'skip') {
        if (!hasExactKeys(choice, ['choice', 'note'])) {
          problem(`${relativePath} lines.${lineId} must be a skip choice with only a note.`);
        }
      } else {
        problem(`${relativePath} lines.${lineId} choice must be take, other or skip.`);
      }
    }
  }
  const answersValue: unknown = value.answers;
  if (!isPlainRecordValue(answersValue)) {
    problem(`${relativePath} answers must be one JSON object keyed by question id.`);
  } else {
    for (const [questionId, answer] of Object.entries(answersValue)) {
      const optionsValue: unknown = isPlainRecordValue(answer) ? answer.options : undefined;
      const optionsAreSound =
        Array.isArray(optionsValue) &&
        optionsValue.length > 0 &&
        optionsValue.every((option) => typeof option === 'string') &&
        new Set(optionsValue).size === optionsValue.length;
      if (
        !isPlainRecordValue(answer) ||
        !hasExactKeys(answer, ['options', 'note']) ||
        typeof answer.note !== 'string' ||
        !optionsAreSound
      ) {
        problem(
          `${relativePath} answers.${questionId} must hold a non-empty unique options list and a text note.`,
        );
      }
    }
  }
  return problems;
}

/**
 * Parses the optional choices JSON from the snapshot bytes and
 * validates its canonical structure. A missing file reads as `null`;
 * invalid JSON, a non-object document, a structurally wrong choices
 * body, or a file the manifest-aware picks validator refuses is a
 * lint-level finding, so a choices file its consumer would reject is
 * never stored. The caller's `validateChoices` port is required when
 * the file is present.
 *
 * @param bytesByPath - Snapshot bytes keyed by relative path.
 * @param relativePath - Sandbox-relative JSON path.
 * @param validateChoices - Manifest-aware consumer check.
 * @returns The parsed object or `null`, plus any findings.
 */
function parseSandboxChoices(
  bytesByPath: ReadonlyMap<string, Buffer>,
  relativePath: string,
  validateChoices?: (choices: unknown) => Finding[],
): { value: Record<string, unknown> | null; findings: Finding[] } {
  const bytes = bytesByPath.get(relativePath);
  if (bytes === undefined) {
    return { value: null, findings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return {
      value: null,
      findings: [
        finding('CR-E1105', {
          message: `${relativePath} is not valid JSON.`,
          hint: 'Save the choices again on the picks page, or write the canonical lines and answers structure.',
          location: { file: relativePath },
        }),
      ],
    };
  }
  const structureFindings = choicesStructureFindings(parsed, relativePath);
  if (structureFindings.length > 0 || !isPlainRecordValue(parsed)) {
    return { value: null, findings: structureFindings };
  }
  // Choices are never stored on the shape check alone: the caller must
  // supply the manifest-aware picks validator, so a structurally valid
  // file that disagrees with takes.yaml cannot slip into edit_versions.
  if (validateChoices === undefined) {
    return {
      value: null,
      findings: [
        finding('CR-E1104', {
          message: `${relativePath} was not validated against the picks manifest.`,
          hint: 'Pass the server validateChoices port to checkAgentOutput before storing choices.',
          location: { file: relativePath },
        }),
      ],
    };
  }
  // The manifest-aware consumer check only ever sees a canonical
  // value, so its findings name manifest disagreements only.
  const consumerFindings = validateChoices(parsed);
  if (consumerFindings.length > 0) {
    return { value: null, findings: consumerFindings };
  }
  return { value: parsed, findings: [] };
}

/**
 * Parses the optional `edit/segments.yaml` from the snapshot bytes
 * against the segments schema the CLI lint validates with, so a
 * segments value the consumer rejects (a scalar, a row with the
 * wrong fields) is a lint-level finding and never stored. A missing
 * file reads as `null`.
 *
 * @param bytesByPath - Snapshot bytes keyed by relative path.
 * @param relativePath - Sandbox-relative YAML path.
 * @returns The validated rows or `null`, plus any findings.
 */
function parseSandboxSegments(
  bytesByPath: ReadonlyMap<string, Buffer>,
  relativePath: string,
): { value: Segment[] | null; findings: Finding[] } {
  const bytes = bytesByPath.get(relativePath);
  if (bytes === undefined) {
    return { value: null, findings: [] };
  }
  const loaded = loadYamlWithSchema(bytes.toString('utf8'), SegmentsFileSchema, {
    file: relativePath,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    return { value: null, findings: loaded.findings };
  }
  return { value: loaded.data, findings: [] };
}

/**
 * Normalises one `edit.yaml` file reference to a clean sandbox-relative
 * path, or returns undefined when it is empty, absolute, uses
 * backslashes, or climbs past the sandbox root.
 *
 * @param value - Reference value read from the spec.
 * @returns Clean relative path, or undefined when unsafe.
 */
function cleanEditReference(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined;
  }
  if (isAbsolute(value) || value.includes('\\')) {
    return undefined;
  }
  const segments: string[] = [];
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (segments.length === 0) {
        return undefined;
      }
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.length === 0 ? undefined : segments.join('/');
}

/**
 * The `edit.yaml` references (`script`, `choices`, a string
 * `segments`) whose value resolves outside the sandbox: absolute
 * paths, backslash paths, and `..` climbs past the root. Lint follows
 * these references, so the output check validates them against the
 * snapshot before any lint call opens a referenced file.
 *
 * @param bytesByPath - Snapshot bytes keyed by relative path.
 * @returns The escaping reference values, as written, sorted.
 */
function escapingEditReferences(bytesByPath: ReadonlyMap<string, Buffer>): string[] {
  const bytes = bytesByPath.get('edit.yaml');
  if (bytes === undefined) {
    return [];
  }
  const loaded = loadYaml(bytes.toString('utf8'), {
    file: 'edit.yaml',
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!isPlainRecordValue(loaded.data)) {
    return [];
  }
  const escaping: string[] = [];
  for (const key of ['script', 'choices', 'segments']) {
    const value: unknown = loaded.data[key];
    if (typeof value !== 'string' || value.trim() === '') {
      continue;
    }
    if (cleanEditReference(value) === undefined) {
      escaping.push(value);
    }
  }
  return escaping.sort();
}

/**
 * Builds the rejection verdict for one set of offending paths and
 * records its issue event through the optional sink.
 *
 * @param options - Check options carrying station, run id and sink.
 * @param offendingFiles - Offending paths, already sorted.
 * @returns The rejected verdict.
 */
async function rejectedVerdict(
  options: AgentOutputCheckOptions,
  offendingFiles: string[],
): Promise<AgentOutputVerdict> {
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

/**
 * Checks one finished agent run and, when it is accepted, stores the
 * new edit version. The check trusts neither half of the result: the
 * reported `changedFiles` and the actual sandbox diff (against the
 * creation snapshot) must both stay inside the station allowed list,
 * and any symlink or special file in the sandbox is offending at any
 * path. A `failed` outcome is still scanned: out-of-policy writes it
 * left behind reject, and only a clean failed run passes through as
 * `agent-failed`. The store decision uses the verified diff alone:
 * a result that merely reports an allowed path whose bytes never
 * changed stores no identical version, and lints nothing. When the
 * diff is real, `edit.yaml` references are validated against the
 * sandbox boundary before lint, lint runs over a server-owned copy
 * of the snapshot bytes, and parse, hash and store all read that
 * same snapshot. A rejected result records its issue event and
 * stores nothing; a lint failure also stores nothing, so the caller
 * can send the findings back to the agent (P12.05).
 *
 * @param options - Sandbox, result, run identity and effect ports.
 * @returns The verdict described above.
 * @throws {CutwrightError} `CR-E1104` when `runId` or `editId` is empty,
 *   or when the sandbox folder cannot be scanned (for example, the
 *   agent deleted it).
 */
export async function checkAgentOutput(
  options: AgentOutputCheckOptions,
): Promise<AgentOutputVerdict> {
  if (options.runId.trim() === '' || options.editId.trim() === '') {
    throw new CutwrightError(
      finding('CR-E1104', {
        message: 'The output check needs a run id and an edit id.',
        hint: 'Pass the agent run id and the edit id from the claimed job.',
      }),
    );
  }
  const { result } = options;
  const scan = await scanSandboxOrThrow(options.sandbox.dir);
  const offending = new Set<string>([...scan.symlinkPaths, ...scan.unsupportedPaths]);
  for (const reported of result.changedFiles) {
    if (!isStationAllowedFile(reported)) {
      offending.add(reported);
    }
  }
  // A new regular file outside the station list is offending even when
  // reading the snapshot refuses it (for example an oversized file) or
  // the agent reported failure: the path scan already names it.
  // Unchanged files copied into the sandbox at creation are not agent
  // changes, so only a path absent from the creation snapshot is
  // marked here; modified and deleted files are detected by the
  // snapshot diff below.
  for (const scanned of scan.files) {
    if (
      !isStationAllowedFile(scanned.relativePath) &&
      !Object.hasOwn(options.sandbox.snapshotHashes, scanned.relativePath)
    ) {
      offending.add(scanned.relativePath);
    }
  }

  let snapshot: SandboxSnapshot;
  try {
    snapshot = await readSandboxSnapshot(options.sandbox.dir, scan.files);
  } catch (error) {
    if (!(error instanceof CutwrightError)) {
      throw error;
    }
    // A failed run still reports its scan-level violations; any other
    // outcome surfaces the unreadable or oversized snapshot as a
    // lint-level refusal and stores nothing.
    if (result.outcome === 'failed') {
      const offendingFiles = [...offending].sort();
      return offendingFiles.length > 0
        ? rejectedVerdict(options, offendingFiles)
        : { status: 'agent-failed', summary: result.summary };
    }
    return { status: 'lint-failed', findings: [error.finding] };
  }

  const actualChanged = changedPathsInSnapshot(options.sandbox, snapshot);
  for (const actual of actualChanged) {
    if (!isStationAllowedFile(actual)) {
      offending.add(actual);
    }
  }

  if (result.outcome === 'failed') {
    const offendingFiles = [...offending].sort();
    return offendingFiles.length > 0
      ? rejectedVerdict(options, offendingFiles)
      : { status: 'agent-failed', summary: result.summary };
  }
  if (offending.size > 0) {
    return rejectedVerdict(options, [...offending].sort());
  }

  // The verified diff decides: no byte change means no lint and no
  // identical version, however the result reported its change.
  const changedFiles = [...actualChanged].sort();
  if (changedFiles.length === 0) {
    return { status: 'accepted', changedFiles: [], lintFindings: [] };
  }

  // References are validated before lint opens any referenced file.
  const escapingReferences = escapingEditReferences(snapshot.bytesByPath);
  if (escapingReferences.length > 0) {
    return rejectedVerdict(options, escapingReferences);
  }

  // Lint reads a server-owned copy of the snapshot, never the live
  // sandbox folder a surviving writer could still mutate.
  const snapshotDir = await mkdtemp(join(tmpdir(), 'cutwright-output-snapshot-'));
  try {
    for (const [relativePath, bytes] of snapshot.bytesByPath) {
      const destination = join(snapshotDir, ...relativePath.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes, { flag: 'wx' });
    }
    const lintFindings = await options.lintSandbox(snapshotDir);
    if (lintFindings.some((item) => item.severity === 'error')) {
      return { status: 'lint-failed', findings: lintFindings };
    }

    const specRead = parseSandboxYamlObject(snapshot.bytesByPath, 'edit.yaml', true);
    // Follow the consumer's paths: compile and picks read `edit.yaml`'s
    // `script` and `choices` references when present, otherwise their
    // default authored paths.
    const scriptRelativePath =
      specRead.value !== null && typeof specRead.value.script === 'string'
        ? (cleanEditReference(specRead.value.script) ?? 'script.yaml')
        : 'script.yaml';
    const scriptRead = parseSandboxYamlObject(snapshot.bytesByPath, scriptRelativePath, false);
    const choicesRelativePath =
      specRead.value === null
        ? undefined
        : (cleanEditReference(specRead.value.choices) ?? 'edit/choices.json');
    const choicesRead = parseSandboxChoices(
      snapshot.bytesByPath,
      choicesRelativePath ?? 'edit/choices.json',
      options.validateChoices,
    );
    const segmentsRelativePath =
      specRead.value !== null && typeof specRead.value.segments === 'string'
        ? (cleanEditReference(specRead.value.segments) ?? 'edit/segments.yaml')
        : 'edit/segments.yaml';
    const segmentsRead = parseSandboxSegments(snapshot.bytesByPath, segmentsRelativePath);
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

    const specSha256 = snapshot.hashesByPath.get('edit.yaml');
    if (specSha256 === undefined) {
      return {
        status: 'lint-failed',
        findings: [
          finding('CR-E1103', {
            message: 'The agent result has no edit.yaml in the sandbox.',
            hint: 'Restore the file, or run the station again.',
            location: { file: 'edit.yaml' },
          }),
        ],
      };
    }
    const versionId = await options.storeEditVersion({
      editId: options.editId,
      parentVersionId: options.parentVersionId ?? null,
      spec: specRead.value,
      script: scriptRead.value,
      choices: choicesRead.value,
      segments: segmentsRead.value,
      specSha256,
      author: `agent:${options.runId}`,
      reason: options.reason ?? result.summary,
    });
    return { status: 'accepted', changedFiles, versionId, lintFindings };
  } finally {
    await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
