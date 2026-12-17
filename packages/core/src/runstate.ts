import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { z } from 'zod';

import { CutwrightError, FindingSchema, finding, parsedFindingToFinding } from './findings.js';
import type { Finding } from './findings.js';

/**
 * One node's lifecycle status (architecture section 8): `pending` (not
 * started), `running` (in flight), `done` (finished and stored), `failed`
 * (finished with an error), `waiting-human` (stopped at a human gate), and
 * `skipped` (not attempted in this run).
 */
export type NodeStatus = 'pending' | 'running' | 'done' | 'failed' | 'waiting-human' | 'skipped';

/**
 * Recorded outcome of one node in one run: its final status, when it
 * changed, and the cache key it ran (or reused) under.
 */
export interface NodeRunRecord {
  /** Lifecycle status of the node in this run. */
  status: NodeStatus;
  /** ISO timestamp of the last transition, when one has happened. */
  updatedAt?: string;
  /** Cache key computed for this node, when known. */
  cacheKey?: string;
  /** Content hash of each output port, when the node finished. */
  outputHashes?: Record<string, string>;
  /**
   * Published file path of each output port, when the node finished. A
   * resumed run rebuilds the node's assets from these paths instead of
   * re-running the node, which is why they are persisted beside the hashes.
   */
  outputPaths?: Record<string, string>;
  /** Byte size of each output port's file, when the node finished. */
  outputBytes?: Record<string, number>;
  /**
   * Findings the node raised while it ran, when it finished. Persisted so
   * a reused or cached node replays the same findings on the next run: a
   * node that finished with error findings (export QA failing its checks
   * while still shipping its report) must not turn silent on rerun just
   * because its outputs came from the cache (fix round, finding 1).
   */
  findings?: Finding[];
}

/**
 * The persisted run state: one record per node id, written to
 * `<editDir>/.cutwright/runs/<run-id>/state.json` (architecture section 8).
 */
export interface RunState {
  /** Node records keyed by node id. */
  nodes: Record<string, NodeRunRecord>;
}

/**
 * Finding code for a run-state file that cannot be understood:
 * unparseable JSON, a wrong schema, or a node the plan does not name.
 */
export const RUNSTATE_CORRUPT_CODE = 'CR-E4302' as const;

/**
 * Finding code for a run-state filesystem operation that failed.
 */
export const RUNSTATE_IO_CODE = 'CR-E4303' as const;

/** Node statuses the persisted schema accepts (architecture section 8). */
const NODE_STATUSES = ['pending', 'running', 'done', 'failed', 'waiting-human', 'skipped'] as const;

/**
 * Boundary schema for one persisted node record: file data is parsed with
 * zod at the file edge before its statuses and hashes are trusted inside
 * the executor (quality section 1).
 */
const NodeRunRecordSchema = z.strictObject({
  status: z.enum(NODE_STATUSES),
  updatedAt: z.string().min(1).optional(),
  cacheKey: z.string().min(1).optional(),
  outputHashes: z.record(z.string().min(1), z.string().min(1)).optional(),
  outputPaths: z.record(z.string().min(1), z.string().min(1)).optional(),
  outputBytes: z.record(z.string().min(1), z.number().int().nonnegative()).optional(),
  findings: z.array(FindingSchema).optional(),
});

/**
 * Boundary schema for one `state.json` file: exactly the node records,
 * nothing else, so a truncated or foreign file reads as corrupt.
 */
const RunStateSchema = z.strictObject({
  nodes: z.record(z.string().min(1), NodeRunRecordSchema),
});

/**
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - The caught error.
 * @returns The error code such as `ENOENT`, or undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Tests whether a failure is a missing file, the one outcome with no run
 * state yet: the load then reports an empty state instead of an error.
 *
 * @param error - The caught error.
 * @returns True when the error reports `ENOENT`.
 */
function isMissingFile(error: unknown): boolean {
  return filesystemErrorCode(error) === 'ENOENT';
}

/**
 * Builds the CR-E4302 error for a corrupt run-state file.
 *
 * @param message - What is wrong with the state file, in plain words.
 * @param cause - Underlying parse failure, when there is one.
 * @returns The error to throw.
 */
function runStateCorruptError(message: string, cause?: unknown): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(finding(RUNSTATE_CORRUPT_CODE, { message }), options);
}

/**
 * Builds the CR-E4303 error for a failed run-state filesystem operation.
 *
 * @param message - What the store was trying to do, in plain words.
 * @param cause - Underlying failure.
 * @returns The error to throw.
 */
function runStateIoError(message: string, cause?: unknown): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(finding(RUNSTATE_IO_CODE, { message }), options);
}

/**
 * Copies one parsed node record into the plain {@link NodeRunRecord} shape
 * the executor works with, field by field, so an absent optional field in
 * the file stays absent instead of becoming an explicit `undefined` the
 * exact-optional types reject.
 *
 * @param parsedRecord - One record the boundary schema accepted.
 * @returns The record, with only the fields the file carried.
 */
function cloneNodeRunRecord(parsedRecord: z.infer<typeof NodeRunRecordSchema>): NodeRunRecord {
  return {
    status: parsedRecord.status,
    ...(parsedRecord.updatedAt === undefined ? {} : { updatedAt: parsedRecord.updatedAt }),
    ...(parsedRecord.cacheKey === undefined ? {} : { cacheKey: parsedRecord.cacheKey }),
    ...(parsedRecord.outputHashes === undefined
      ? {}
      : { outputHashes: { ...parsedRecord.outputHashes } }),
    ...(parsedRecord.outputPaths === undefined
      ? {}
      : { outputPaths: { ...parsedRecord.outputPaths } }),
    ...(parsedRecord.outputBytes === undefined
      ? {}
      : { outputBytes: { ...parsedRecord.outputBytes } }),
    ...(parsedRecord.findings === undefined
      ? {}
      : { findings: parsedRecord.findings.map((item) => parsedFindingToFinding(item)) }),
  };
}

/**
 * Resolves the `state.json` path of one run inside an edit folder
 * (architecture section 8), the file every transition is persisted to.
 *
 * @param editDir - Edit folder owning the run.
 * @param runId - Run id naming the run directory.
 * @returns The absolute state file path.
 */
function runStateFilePath(editDir: string, runId: string): string {
  return join(resolve(editDir), '.cutwright', 'runs', runId, 'state.json');
}

/**
 * Loads the persisted state of one run, or returns null when the run has
 * no state file yet (a fresh run id). Unparseable or misshapen contents
 * are corruption, not an empty state: silently restarting would hide
 * that a killed run left the file unreadable.
 *
 * @param editDir - Edit folder owning the run.
 * @param runId - Run id naming the run directory.
 * @returns The loaded state, or null when no state file exists.
 * @throws {CutwrightError} CR-E4302 when the file exists but cannot be
 *   understood; CR-E4303 when it cannot be read.
 */
export async function loadRunState(editDir: string, runId: string): Promise<RunState | null> {
  const statePath = runStateFilePath(editDir, runId);
  let stateText: string;
  try {
    stateText = await readFile(statePath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return null;
    }
    throw runStateIoError(`Reading the run state at ${statePath} failed.`, error);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stateText) as unknown;
  } catch (error) {
    throw runStateCorruptError(`The run state at ${statePath} is not valid JSON.`, error);
  }
  const parsedState = RunStateSchema.safeParse(parsedJson);
  if (!parsedState.success) {
    throw runStateCorruptError(
      `The run state at ${statePath} does not have the expected shape.`,
      parsedState.error,
    );
  }
  const nodes: Record<string, NodeRunRecord> = {};
  for (const [nodeId, parsedRecord] of Object.entries(parsedState.data.nodes)) {
    nodes[nodeId] = cloneNodeRunRecord(parsedRecord);
  }
  return { nodes };
}

/**
 * Persists one run state atomically: the JSON is written to
 * `state.json.tmp` beside its destination, synced by the rename onto
 * `state.json`, so a run killed mid-save leaves either the old state or
 * the new one, never a half-written file a resume would misread. The
 * temporary name is fixed (`state.json.tmp`) because callers serialize
 * writes to one state file at a time.
 *
 * @param editDir - Edit folder owning the run.
 * @param runId - Run id naming the run directory.
 * @param state - State to persist whole.
 * @throws {CutwrightError} CR-E4303 when the directory cannot be created or
 *   the file cannot be written or renamed.
 */
export async function saveRunState(editDir: string, runId: string, state: RunState): Promise<void> {
  const statePath = runStateFilePath(editDir, runId);
  const temporaryPath = `${statePath}.tmp`;
  try {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await rename(temporaryPath, statePath);
  } catch (error) {
    // A failed save must not leave its temporary beside the state file,
    // where a later reader could mistake it for a state worth loading.
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw runStateIoError(`Saving the run state at ${statePath} failed.`, error);
  }
}
