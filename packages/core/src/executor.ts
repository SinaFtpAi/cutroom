import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';

import { z } from 'zod';

import type { IssueEvent } from '@cutroom/schema';

import { ContentStore, cacheKey, normalizeRate } from './cache.js';
import { CutroomError, finding } from './findings.js';
import { issueEventInputForFinding, makeIssueEvent } from './issues/events.js';
import type { IssueRecordInput, IssueEventSink } from './issues/events.js';
import type { Finding } from './findings.js';
import type {
  AnyNodeKind,
  Asset,
  Logger,
  NodeKindLookup,
  NodeSpec,
  Plan,
  PortInputHash,
  PortType,
} from './graph.js';
import {
  outputAssetKey,
  safeFilesystemName,
  topologicalOrder,
  unknownNodeKindError,
} from './graph.js';
import { FileLocks } from './locks.js';
import type { LockHandle, Locks } from './locks.js';
import type { ProgressSink } from './progress.js';
import { RUNSTATE_CORRUPT_CODE, loadRunState, saveRunState } from './runstate.js';
import type { NodeRunRecord, NodeStatus, RunState } from './runstate.js';
import type { Rate } from './time.js';

/**
 * Finding code for an edit folder already running under a live process
 * (the run lock of architecture sections 8 and 9). Declared with the lock
 * in `locks.ts`, which raises it, and re-exported here with the executor.
 */
export { EDIT_RUNNING_CODE } from './locks.js';

/**
 * Finding code for a node execution that failed, whose underlying error
 * does not already carry a registered finding code.
 */
export const EXECUTOR_NODE_FAILED_CODE = 'CR-E4304' as const;

/**
 * Finding code for an invalid executor argument, such as a job count
 * below one or a memory budget below a node's own declaration.
 */
export const EXECUTOR_ARGUMENT_CODE = 'CR-E4305' as const;

/**
 * Finding code for a run cut short by the caller's abort signal (the
 * SIGINT or SIGTERM the CLI forwards): finished nodes stay done in the
 * saved state, so the next run resumes instead of restarting.
 */
export const EXECUTOR_INTERRUPTED_CODE = 'CR-E4306' as const;

/**
 * Finding code for a selected node's params that its kind's registered
 * params schema rejects. Raised before any lock is taken or work
 * starts, so a bad plan fails at once (R5b P1 major 5).
 */
export const EXECUTOR_PARAMS_INVALID_CODE = 'CR-E4307' as const;

/** Run id shape: one safe directory name under `.cutroom/runs/`. */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Delay between memory and decoder semaphore polls while a node waits. */
const RESOURCE_POLL_INTERVAL_MS = 5;

/**
 * Options for one {@link executePlan} run.
 */
export interface ExecutePlanOptions {
  /** Lookup of the kinds the plan names. */
  registry: NodeKindLookup;
  /** Folder the run's state and locks live under (the edit folder). */
  editDir: string;
  /** Folder holding node working and output files for this run. */
  workDir: string;
  /**
   * Assets that exist before the plan runs, keyed by asset key: the inputs
   * no plan node produces (source media, for example). Their hashes feed
   * cache keys, so a caller that cannot name an input's hash cannot get a
   * correct cache hit for the node consuming it.
   */
  inputAssets?: Readonly<Record<string, Asset>>;
  /** Cache root for node results; omit each run to disable caching. */
  cacheRootDir?: string;
  /** Concurrent node limit; must be a whole number of at least 1. */
  jobs: number;
  /** Total memory budget in megabytes across running nodes. */
  memoryBudgetMb: number;
  /** Timeline rate handed to every node context. */
  rate: Rate;
  /** Logger handed to every node context. */
  log: Logger;
  /** Progress receiver; omit to run silently. */
  progress?: ProgressSink;
  /** Machine locks the executor takes; omit for the file locks of section 9. */
  locks?: Locks;
  /** Aborts the run: running nodes see their signal fire and reset to pending. */
  signal?: AbortSignal;
  /** Tool versions folded into every cache key. */
  tools?: Record<string, string>;
  /** Ignores cached results (like `--no-cache`) when true. */
  noCache?: boolean;
  /** Nodes to re-run regardless of the cache, from a plan selection. */
  forcedNodeIds?: readonly string[];
  /**
   * Run id naming the persisted run directory
   * (`<editDir>/.cutroom/runs/<runId>/`). When omitted, a fresh id is
   * generated; resume callers pass the id of the run they continue so its
   * `state.json` is updated in place and its done nodes are reused.
   */
  runId?: string;
  /**
   * Previous run state merged into this run: nodes recorded `done` there
   * are reused (skipping execution) unless forced or non-deterministic,
   * and every other node starts fresh as `pending`. When omitted, the
   * state persisted under `runId` is loaded instead.
   */
  previousState?: RunState;
  /** Clock override for state timestamps; tests pass a fixed instant. */
  now?: () => string;
  /**
   * Keeps loaded records for nodes outside this plan in the persisted
   * state instead of dropping them: a `--from` slice run must not erase
   * the ancestor records a later resume still needs. Callers passing a
   * previous state from another run set this; the default keeps the
   * strict wrong-state refusal.
   */
  preservePreviousRecords?: boolean;
  /**
   * Issue event receiver (task P7.09 step 4): when supplied, the
   * executor records one issue event per failed node and, when a run
   * finishes with error findings, one event per finding code. The
   * caller binds the sink to the workspace issue store; a sink
   * failure never changes the run outcome.
   */
  issueSink?: IssueEventSink;
  /**
   * Preset family `<creator>/<kind>` folded into issue fingerprints,
   * when the caller knows it; omitted fingerprints hash without it.
   */
  presetFamily?: string;
}

/**
 * Outcome of one successful {@link executePlan} run.
 */
export interface RunOutcome {
  /** Exit code the CLI reports: 0 finished, 3 waiting on a human gate. */
  exitCode: 0 | 3;
  /** Node that stopped the run at a human gate, when {@link RunOutcome.exitCode} is 3. */
  waitingNodeId?: string;
  /** Persisted run state after the run, mirroring `state.json`. */
  state: RunState;
  /** Assets produced, reused or supplied, keyed by asset key. */
  assets: Record<string, Asset>;
  /** Findings collected from nodes and lock takeover during the run. */
  findings: Finding[];
}

/**
 * One output of a node while it is published: where the node left it in
 * its temporary directory, where it lands in the work folder, and the
 * content hash and size the executor computed or stored for it.
 */
interface PublishedOutput {
  portName: string;
  portType: PortType;
  temporaryPath: string;
  /** Single encoded filename component inside the work folder. */
  finalName: string;
  finalPath: string;
  sha256: string;
  bytes: number;
}

/**
 * Builds the CR-E4305 error for an invalid run argument.
 *
 * @param message - What is wrong with the argument, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function executorArgumentError(message: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding(EXECUTOR_ARGUMENT_CODE, { message, data }));
}

/**
 * Builds the CR-E4304 error for one failed node.
 *
 * @param nodeId - Node that failed.
 * @param cause - Underlying failure.
 * @returns The error to throw.
 */
function nodeFailedError(nodeId: string, cause?: unknown): CutroomError {
  const options = cause === undefined ? undefined : { cause };
  return new CutroomError(
    finding(EXECUTOR_NODE_FAILED_CODE, {
      message: `Node "${nodeId}" failed.`,
      data: { node: nodeId },
      location: { node: nodeId },
    }),
    options,
  );
}

/**
 * Builds the CR-E4306 error for a run the caller's signal interrupted.
 * The saved state already marks interrupted nodes pending again by the
 * time this is thrown, so the hint can promise a resume.
 *
 * @param signal - The aborted caller signal.
 * @returns The error to throw.
 */
function interruptedError(signal: AbortSignal): CutroomError {
  return new CutroomError(
    finding(EXECUTOR_INTERRUPTED_CODE, {
      message: 'Run was interrupted before it finished.',
    }),
    { cause: signal.reason },
  );
}

/**
 * Returns one map entry, or throws a plain internal error: the maps here
 * are keyed by the plan's own node ids, so a miss is a bug in this file,
 * never user input, and must not be disguised as a finding.
 *
 * @param valuesByKey - Map keyed by node id.
 * @param key - Node id to look up.
 * @returns The stored value.
 */
function requiredMapValue<T>(valuesByKey: ReadonlyMap<string, T>, key: string): T {
  const value = valuesByKey.get(key);
  if (value === undefined) {
    throw new Error(`internal error: no value for node "${key}"`);
  }
  return value;
}

/**
 * Waits one short interval between resource semaphore polls.
 *
 * @param milliseconds - Delay in milliseconds.
 * @returns Resolves after the delay.
 */
async function sleep(milliseconds: number): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

/**
 * Hashes one output file by streaming it, counting bytes as it goes, so
 * a media-sized output is never loaded whole into memory to be named.
 * The abort check between chunks stops the hash when the run is cut
 * short; the caller classifies the failure from the signal state.
 *
 * @param filePath - File to hash.
 * @param signal - Run signal; hashing stops when it fires.
 * @returns The content hash and byte count of the file.
 */
async function hashFile(
  filePath: string,
  signal: AbortSignal,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const fileStream: AsyncIterable<Uint8Array> = createReadStream(filePath);
  for await (const chunk of fileStream) {
    if (signal.aborted) {
      throw new Error('run aborted while hashing an output');
    }
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Tests whether a path exists as any filesystem entry.
 *
 * @param filePath - Path to test.
 * @returns True when stat succeeds on the path.
 */
async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Tests whether a path exists as a regular file, for gate files and
 * published outputs a directory must never satisfy.
 *
 * @param filePath - Path to test.
 * @returns True when stat finds a regular file there.
 */
async function pathIsFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/** A name a node id or port may keep verbatim as a filename component. */
const SAFE_FILENAME_COMPONENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Longest encoded filename component kept readable before hashing. */
const MAX_READABLE_ENCODED_COMPONENT_LENGTH = 180;

/**
 * Encodes one node id or port name as a single collision-free filename
 * component (R5b P1 blocker 3): safe names pass through unchanged, so
 * ordinary published names stay readable; anything else (path
 * separators, traversal segments, leading dots) becomes `~` plus the
 * hex of its UTF-8 bytes, or a `~` plus its SHA-256 when very long.
 * Encoded names start with `~`, which no safe name can, so the two
 * namespaces can never collide and no encoded component can escape
 * the directory it is joined into.
 *
 * @param value - Node id or port name to encode.
 * @returns One safe filename component.
 */
function encodeFilenameComponent(value: string): string {
  if (SAFE_FILENAME_COMPONENT_PATTERN.test(value) && !value.includes('..')) {
    return value;
  }
  const hexEncoded = `~${Buffer.from(value, 'utf8').toString('hex')}`;
  if (hexEncoded.length <= MAX_READABLE_ENCODED_COMPONENT_LENGTH) {
    return hexEncoded;
  }
  return `~${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/**
 * Builds the published filename of one output port: encoded node id
 * and port components joined by a dash, plus a sanitized extension
 * taken from the node's own temporary file name.
 *
 * @param nodeId - Producing node id.
 * @param portName - Output port name.
 * @param extension - Extension such as `.bin`, or empty.
 * @returns The single-component published filename.
 */
function publishedFileName(nodeId: string, portName: string, extension: string): string {
  const safeExtension = /^\.[A-Za-z0-9_-]+$/.test(extension) ? extension : '';
  return `${encodeFilenameComponent(nodeId)}-${encodeFilenameComponent(portName)}${safeExtension}`;
}

/**
 * Tests whether a resolved path lies strictly inside a resolved
 * directory, for the temp-tree and published-name guards.
 *
 * @param candidatePath - Resolved path to test.
 * @param directoryPath - Resolved directory it must stay inside.
 * @returns True when the path is below the directory.
 */
function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const resolvedCandidate = resolve(candidatePath);
  const resolvedDirectory = resolve(directoryPath);
  return (
    resolvedCandidate !== resolvedDirectory &&
    resolvedCandidate.startsWith(`${resolvedDirectory}${sep}`)
  );
}

/**
 * Builds the CR-E4307 error for one node's rejected params, naming
 * each offending key path and issue code without echoing values.
 *
 * @param nodeId - Node whose params failed validation.
 * @param issueSummaries - `path (code)` summaries from the schema.
 * @returns The error to throw.
 */
function paramsInvalidError(nodeId: string, issueSummaries: string[]): CutroomError {
  return new CutroomError(
    finding(EXECUTOR_PARAMS_INVALID_CODE, {
      message: `Node "${nodeId}" parameters are invalid: ${issueSummaries.join('; ')}.`,
      data: { node: nodeId, issues: issueSummaries },
      location: { node: nodeId },
    }),
  );
}

/**
 * Resolves the file that satisfies one human-gate kind: the kind's
 * `humanGateFile` hook when it declares one, otherwise a string
 * `choicesPath` param (the picks gate's convention). Undefined means
 * no outside file can satisfy the gate.
 *
 * @param kindDefinition - Gate kind to read.
 * @param parsedParams - The node's already-parsed params.
 * @returns The gate file path, or undefined.
 */
function gateFilePathFor(kindDefinition: AnyNodeKind, parsedParams: unknown): string | undefined {
  const hookedPath =
    kindDefinition.humanGateFile === undefined
      ? undefined
      : kindDefinition.humanGateFile(parsedParams);
  if (typeof hookedPath === 'string' && hookedPath !== '') {
    return hookedPath;
  }
  if (typeof parsedParams === 'object' && parsedParams !== null && 'choicesPath' in parsedParams) {
    const choicesPath: unknown = (parsedParams as { choicesPath?: unknown }).choicesPath;
    if (typeof choicesPath === 'string' && choicesPath !== '') {
      return choicesPath;
    }
  }
  return undefined;
}

/**
 * Tests whether a resolved path sits inside one folder (or is the
 * folder itself): the containment every executor filesystem operation
 * must prove before it touches a path built from a node id, a port
 * name or a recorded run-state path.
 *
 * @param candidatePath - Path to test.
 * @param baseDirectory - Folder it must stay under.
 * @returns True when the candidate is the base or below it.
 */
function isContainedIn(candidatePath: string, baseDirectory: string): boolean {
  const resolvedBase = resolve(baseDirectory);
  const resolvedCandidate = resolve(candidatePath);
  return (
    resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${sep}`)
  );
}

/**
 * Joins path segments under one folder and refuses the result when it
 * escapes, so a traversal node id can never steer a removal or a
 * publication outside the work directory.
 *
 * @param baseDirectory - Folder every segment must stay under.
 * @param segments - Segments to join.
 * @returns The contained absolute path.
 */
function containedJoin(baseDirectory: string, ...segments: string[]): string {
  const joinedPath = resolve(join(baseDirectory, ...segments));
  if (!isContainedIn(joinedPath, baseDirectory)) {
    throw new Error(`path "${joinedPath}" escapes its base directory "${baseDirectory}"`);
  }
  return joinedPath;
}

/** Boundary schema for one saved human-gate choices document (words). */
const GateWordsDocumentSchema = z
  .object({
    words: z.array(
      z
        .object({
          text: z.string().min(1),
          start: z.number().nonnegative(),
          end: z.number().nonnegative(),
        })
        .refine((word) => word.end >= word.start, {
          error: 'Gate word end must not be before its start.',
          path: ['end'],
        }),
    ),
  })
  .refine(
    (document) =>
      document.words.every((word, index) => {
        const previousWord = document.words[index - 1];
        return previousWord === undefined || word.start >= previousWord.start;
      }),
    { error: 'Gate words must be sorted by start time.', path: ['words'] },
  );

/**
 * The saved choices path one gate node's params name, when they name
 * one as a non-empty string (the compiler emits `choicesPath`).
 *
 * @param spec - Node spec to read.
 * @returns The resolved choices path, or undefined.
 */
function gateChoicesPath(spec: NodeSpec<unknown>): string | undefined {
  if (typeof spec.params !== 'object' || spec.params === null) {
    return undefined;
  }
  const choicesPath = (spec.params as { choicesPath?: unknown }).choicesPath;
  return typeof choicesPath === 'string' && choicesPath.trim() !== ''
    ? resolve(choicesPath)
    : undefined;
}

/**
 * Reads and validates one gate node's saved choices document.
 *
 * @param spec - Gate node spec carrying `choicesPath`.
 * @returns The validated choices text, or undefined when the file is
 *   missing or is not a sorted words document.
 */
async function readGateChoicesText(spec: NodeSpec<unknown>): Promise<string | undefined> {
  const choicesPath = gateChoicesPath(spec);
  if (choicesPath === undefined) {
    return undefined;
  }
  let choicesText: string;
  try {
    choicesText = await readFile(choicesPath, 'utf8');
  } catch {
    return undefined;
  }
  let parsedChoices: unknown;
  try {
    parsedChoices = JSON.parse(choicesText) as unknown;
  } catch {
    return undefined;
  }
  return GateWordsDocumentSchema.safeParse(parsedChoices).success ? choicesText : undefined;
}

/**
 * Copies one node record field by field, maps included, so the run's
 * working state never aliases a caller's previous-state object.
 *
 * @param record - Record to copy.
 * @returns The copied record.
 */
function cloneNodeRunRecord(record: NodeRunRecord): NodeRunRecord {
  return {
    status: record.status,
    ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
    ...(record.cacheKey === undefined ? {} : { cacheKey: record.cacheKey }),
    ...(record.outputHashes === undefined ? {} : { outputHashes: { ...record.outputHashes } }),
    ...(record.outputPaths === undefined ? {} : { outputPaths: { ...record.outputPaths } }),
    ...(record.outputBytes === undefined ? {} : { outputBytes: { ...record.outputBytes } }),
    ...(record.findings === undefined
      ? {}
      : { findings: record.findings.map((item) => ({ ...item })) }),
  };
}

/**
 * Builds the persisted output fields of one finished node from its
 * assets: hash, published path and size per output port, which is
 * everything a resumed run needs to rebuild the assets without
 * re-running the node.
 *
 * @param assets - Finished assets keyed by output port name.
 * @returns The three per-port records for the run state.
 */
function outputFieldsFromAssets(assets: Record<string, Asset>): {
  outputHashes: Record<string, string>;
  outputPaths: Record<string, string>;
  outputBytes: Record<string, number>;
} {
  const outputHashes: Record<string, string> = {};
  const outputPaths: Record<string, string> = {};
  const outputBytes: Record<string, number> = {};
  for (const [portName, asset] of Object.entries(assets)) {
    outputHashes[portName] = asset.sha256;
    outputPaths[portName] = asset.path;
    outputBytes[portName] = asset.bytes;
  }
  return { outputHashes, outputPaths, outputBytes };
}

/**
 * Runs a plan's nodes respecting jobs, resource guards, the cache and
 * the persisted run state.
 *
 * Scheduling is topological: a node starts once its predecessors are
 * done, re-used from the previous state, or served from the cache, and
 * at most `jobs` nodes run at once. Inside that limit the declared
 * resources throttle further: the memory budget is summed across
 * running nodes, at most one 4K decoder runs at a time, and heavy and
 * GPU nodes take their section 9 file locks for the duration of their
 * work. Outputs are written to a per-node temporary directory, hashed
 * into the content store when one is configured, and only then renamed
 * onto their published names in the work folder, so an interrupted node
 * never leaves a partial file under a final name. Every state
 * transition is persisted atomically before the run moves on. When the
 * caller's signal fires, running nodes abort and reset to `pending`,
 * finished nodes stay `done`, and the run throws CR-E4306; the next run
 * under the same run id resumes from there. A human-gate node that
 * becomes ready stops the run instead: it is marked `waiting-human`,
 * nothing behind it starts, and the outcome exits 3.
 *
 * This function is long because the scheduler, the resource guards and
 * the per-node publish transaction share one run's counters and state;
 * splitting them across a class would hide that sharing, not remove it.
 *
 * @param plan - Plan to run, in any node order.
 * @param options - Run options.
 * @returns The run outcome: finished (exitCode 0) or waiting on a human
 *   gate (exitCode 3).
 * @throws {CutroomError} CR-E4305 for an invalid jobs count, memory
 *   budget or run id, or an input asset nobody supplied; CR-E4301 when
 *   the edit run lock is held by a live process; CR-E4302 for a corrupt
 *   persisted state; CR-E4303 for a state or lock filesystem failure;
 *   CR-E4304 (or the node's own finding) when a node fails; CR-E4306
 *   when the run signal interrupts the run; CR-E4401 for an unregistered
 *   kind; CR-E4202 or CR-E4203 for a malformed plan.
 */
export async function executePlan(plan: Plan, options: ExecutePlanOptions): Promise<RunOutcome> {
  // Validate arguments before touching any lock or state file, so a bad
  // call fails at once and never holds the edit lock while failing.
  if (!Number.isInteger(options.jobs) || options.jobs < 1) {
    throw executorArgumentError(
      `Jobs must be a whole number of at least 1; got ${String(options.jobs)}.`,
      { jobs: options.jobs },
    );
  }
  if (!Number.isFinite(options.memoryBudgetMb) || options.memoryBudgetMb <= 0) {
    throw executorArgumentError(
      `Memory budget must be a positive number of megabytes; got ${String(options.memoryBudgetMb)}.`,
      { memoryBudgetMb: options.memoryBudgetMb },
    );
  }
  const runId = options.runId ?? `run-${randomUUID()}`;
  if (!RUN_ID_PATTERN.test(runId)) {
    throw executorArgumentError(`Run id "${runId}" is not a safe directory name.`, { runId });
  }
  // The rate joins every cache key in normalized form; a malformed
  // one fails here, before any lock, instead of mid-run.
  const normalizedRate = normalizeRate(options.rate);
  const knownKindNames = options.registry.list().map((kind) => kind.kind);
  const specById = new Map<string, NodeSpec<unknown>>();
  const kindById = new Map<string, AnyNodeKind>();
  const parsedParamsById = new Map<string, unknown>();
  for (const spec of plan.nodes) {
    const kindDefinition = options.registry.get(spec.kind);
    if (kindDefinition === undefined) {
      throw unknownNodeKindError(spec.kind, knownKindNames, spec.id);
    }
    // Parse every selected node's params against its kind's registered
    // schema before any lock or work (R5b P1 major 5): the parsed
    // values (defaults applied) are what hashing and execution share.
    const parsedParams = kindDefinition.params.safeParse(spec.params);
    if (!parsedParams.success) {
      throw paramsInvalidError(
        spec.id,
        parsedParams.error.issues.map(
          (issue) => `${issue.path.join('.') === '' ? '$' : issue.path.join('.')} (${issue.code})`,
        ),
      );
    }
    parsedParamsById.set(spec.id, parsedParams.data);
    if (kindDefinition.resources.memoryMb > options.memoryBudgetMb) {
      throw executorArgumentError(
        `Node "${spec.id}" declares ${String(kindDefinition.resources.memoryMb)} MB ` +
          `but the memory budget is ${String(options.memoryBudgetMb)} MB.`,
        {
          node: spec.id,
          memoryMb: kindDefinition.resources.memoryMb,
          memoryBudgetMb: options.memoryBudgetMb,
        },
      );
    }
    specById.set(spec.id, spec);
    kindById.set(spec.id, kindDefinition);
  }
  const orderedNodeIds = topologicalOrder(plan);
  const predecessorsById = new Map<string, string[]>();
  for (const nodeId of orderedNodeIds) {
    predecessorsById.set(nodeId, []);
  }
  for (const [fromNodeId, toNodeId] of plan.edges) {
    requiredMapValue(predecessorsById, toNodeId).push(fromNodeId);
  }

  // One controller couples the caller's signal with a sibling failure:
  // nodes always see this signal, so either cause stops the run the
  // same way, and the listeners and state handling below stay singular.
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  if (controller.signal.aborted && externalSignal !== undefined) {
    externalSignal.removeEventListener('abort', onExternalAbort);
    throw interruptedError(externalSignal);
  }

  const collectedFindings: Finding[] = [];

  /**
   * Records one issue event through the caller's sink, when one was
   * supplied. Issue capture is best-effort telemetry about the run:
   * a sink that cannot write (a full disk, a lock it cannot take)
   * must never mask the run's own outcome, so a failed record is
   * dropped here instead of failing the run that already decided it.
   *
   * @param input - Event fields for this failure.
   */
  const recordIssueEvent = async (input: IssueRecordInput): Promise<void> => {
    if (options.issueSink === undefined) {
      return;
    }
    try {
      const issueEvent: IssueEvent = makeIssueEvent(input);
      await options.issueSink.record(issueEvent);
    } catch {
      // Dropped on purpose, for the reason above: the run outcome
      // (success, gate, or the node's own failure) already carries
      // everything the user acts on.
    }
  };
  const locks: Locks =
    options.locks ??
    new FileLocks({
      onStaleLock: (staleFinding) => {
        collectedFindings.push(staleFinding);
      },
    });
  const contentStore =
    options.cacheRootDir === undefined ? undefined : new ContentStore(options.cacheRootDir);
  const forcedNodeIds = new Set<string>(options.forcedNodeIds ?? []);
  const now = options.now ?? ((): string => new Date().toISOString());

  let runLockHandle: LockHandle | undefined;
  try {
    runLockHandle = await locks.acquireRunLock(options.editDir, controller.signal);

    const loadedState = options.previousState ?? (await loadRunState(options.editDir, runId));
    // An explicitly passed previous state naming a node outside the
    // plan is corrupt (the caller handed us the wrong run's state).
    // Records loaded from disk for nodes outside this (possibly
    // selected) plan are instead dropped: `--until`/`--from`
    // selections legitimately run a slice of a plan a previous run
    // recorded whole, and the cache-key comparison below is what
    // protects reuse correctness there.
    if (
      options.previousState !== undefined &&
      loadedState !== null &&
      options.preservePreviousRecords !== true
    ) {
      for (const loadedNodeId of Object.keys(loadedState.nodes)) {
        if (!specById.has(loadedNodeId)) {
          throw new CutroomError(
            finding(RUNSTATE_CORRUPT_CODE, {
              message: `The run state names node "${loadedNodeId}", which the plan does not contain.`,
              data: { node: loadedNodeId },
              location: { node: loadedNodeId },
            }),
          );
        }
      }
    }

    const state: RunState = { nodes: {} };
    // Preserved records for nodes outside this plan ride along in the
    // persisted state, so a slice run never erases ancestors a later
    // resume still needs (the scheduler below only walks plan nodes).
    if (options.preservePreviousRecords === true && loadedState !== null) {
      for (const [preservedNodeId, preservedRecord] of Object.entries(loadedState.nodes)) {
        if (!specById.has(preservedNodeId)) {
          state.nodes[preservedNodeId] = cloneNodeRunRecord(preservedRecord);
        }
      }
    }
    const assetsByKey = new Map<string, Asset>();
    for (const suppliedAsset of Object.values(options.inputAssets ?? {})) {
      assetsByKey.set(suppliedAsset.key, suppliedAsset);
    }
    const completedNodeIds = new Set<string>();

    /**
     * Copies one content-store blob onto its published path through a
     * hidden sibling temp file, so a restore never leaves partial
     * bytes under the final name.
     */
    const materializeBlob = async (blobPath: string, finalPath: string): Promise<void> => {
      await mkdir(dirname(finalPath), { recursive: true });
      const temporaryPath = join(dirname(finalPath), `.tmp-${randomUUID()}`);
      try {
        await copyFile(blobPath, temporaryPath);
        await rename(temporaryPath, finalPath);
      } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        throw error;
      }
    };

    // Every node starts pending here. Nodes recorded done by an
    // earlier run are validated against current inputs below, in
    // dependency order, and only then marked complete (R5b P1
    // blocker 1): a done record alone never reuses stale bytes.
    for (const nodeId of orderedNodeIds) {
      state.nodes[nodeId] = { status: 'pending' };
    }

    // State saves are serialized through one chain: parallel node
    // completions enqueue whole-state writes one at a time, so the fixed
    // `state.json.tmp` name never collides between two transitions.
    let saveChain: Promise<void> = Promise.resolve();
    const persistState = (): Promise<void> => {
      const operation = saveChain.then(async (): Promise<void> => {
        await saveRunState(options.editDir, runId, state);
      });
      saveChain = operation.catch((): void => undefined);
      return operation;
    };

    /**
     * Records one node's transition and persists it before returning, so
     * the file on disk always trails the in-memory state by at most the
     * transition in flight.
     */
    const transition = async (
      nodeId: string,
      status: NodeStatus,
      fields: {
        cacheKey?: string;
        outputHashes?: Record<string, string>;
        outputPaths?: Record<string, string>;
        outputBytes?: Record<string, number>;
        findings?: readonly Finding[];
      } = {},
    ): Promise<void> => {
      const record: NodeRunRecord = { status, updatedAt: now() };
      if (fields.cacheKey !== undefined) {
        record.cacheKey = fields.cacheKey;
      }
      if (fields.outputHashes !== undefined) {
        record.outputHashes = { ...fields.outputHashes };
      }
      if (fields.outputPaths !== undefined) {
        record.outputPaths = { ...fields.outputPaths };
      }
      if (fields.outputBytes !== undefined) {
        record.outputBytes = { ...fields.outputBytes };
      }
      if (fields.findings !== undefined && fields.findings.length > 0) {
        record.findings = fields.findings.map((item) => ({ ...item }));
      }
      state.nodes[nodeId] = record;
      await persistState();
    };

    // Resource semaphores. Acquisition order is fixed (memory, then the
    // 4K decoder slot, then heavy, then GPU) for every node, so waiters
    // can never form a cycle: whoever holds a later resource is already
    // executing and will release everything in turn.
    let memoryUsedMb = 0;
    let decoderActive = false;
    const acquireMemory = async (memoryMb: number): Promise<void> => {
      while (memoryUsedMb + memoryMb > options.memoryBudgetMb) {
        if (controller.signal.aborted) {
          throw new Error('run aborted while waiting for the memory budget');
        }
        await sleep(RESOURCE_POLL_INTERVAL_MS);
      }
      memoryUsedMb += memoryMb;
    };
    const acquireDecoder = async (): Promise<void> => {
      while (decoderActive) {
        if (controller.signal.aborted) {
          throw new Error('run aborted while waiting for a 4K decoder');
        }
        await sleep(RESOURCE_POLL_INTERVAL_MS);
      }
      decoderActive = true;
    };

    /**
     * Resolves one node's input assets by port name, failing the node
     * when the plan wires a port to an asset neither an earlier node
     * produced nor the caller supplied.
     */
    const resolveInputs = (
      spec: NodeSpec<unknown>,
      kindDefinition: AnyNodeKind,
    ): Record<string, Asset> => {
      const inputs: Record<string, Asset> = {};
      // Required ports first; optional ports (the grade node's
      // matte) resolve only when the plan wires them, so an unwired
      // optional input is absent from the context, not an error.
      const requiredPorts = Object.keys(kindDefinition.inputs);
      const wiredOptionalPorts = Object.keys(kindDefinition.optionalInputs ?? {}).filter(
        (portName) => portName in spec.inputs,
      );
      for (const portName of [...requiredPorts, ...wiredOptionalPorts]) {
        const assetKey = spec.inputs[portName];
        if (assetKey === undefined) {
          throw executorArgumentError(`Node "${spec.id}" does not wire its input "${portName}".`, {
            node: spec.id,
            port: portName,
          });
        }
        const asset = assetsByKey.get(assetKey);
        if (asset === undefined) {
          throw executorArgumentError(
            `No asset was supplied for input "${portName}" (${assetKey}) of node "${spec.id}".`,
            { node: spec.id, port: portName, assetKey },
          );
        }
        inputs[portName] = asset;
      }
      return inputs;
    };

    /**
     * Finds the published path a cache hit should materialize onto: the
     * file an earlier run in this work folder published (its extension is
     * the node's own, which the content store does not record), or the
     * `.bin` fallback when the work folder holds no such file yet.
     */
    const publishedCachePath = async (nodeId: string, portName: string): Promise<string> => {
      const fallbackPath = join(options.workDir, publishedFileName(nodeId, portName, '.bin'));
      let workEntryNames: string[];
      try {
        workEntryNames = await readdir(options.workDir);
      } catch {
        return fallbackPath;
      }
      const encodedBase = `${encodeFilenameComponent(nodeId)}-${encodeFilenameComponent(portName)}`;
      const publishedName = workEntryNames
        .filter((entryName) => entryName === encodedBase || entryName.startsWith(`${encodedBase}.`))
        .sort()[0];
      return publishedName === undefined
        ? fallbackPath
        : containedJoin(options.workDir, publishedName);
    };

    /**
     * Computes one node's current cache key from its parsed params,
     * resolved input hashes in alphabetical port order, any extra
     * hashes its kind supplies, its human-gate file hash when it is a
     * gate, content hashes of any param-referenced files, and the
     * normalized execution rate. Execution and resume
     * validation share this one calculation, so a node can never be
     * resumed under a key it would not execute under.
     *
     * @param spec - Node spec being keyed.
     * @param kindDefinition - The node's registered kind.
     * @param inputs - Input assets resolved by port name.
     * @returns The current cache key.
     */
    const computeNodeCacheKey = async (
      spec: NodeSpec<unknown>,
      kindDefinition: AnyNodeKind,
      inputs: Record<string, Asset>,
    ): Promise<string> => {
      const parsedParams = requiredMapValue(parsedParamsById, spec.id);
      // Wired optional ports (the grade node's matte) are in the
      // resolved inputs, so they hash too; unwired ones are absent
      // from both sides, matching explainPlan.
      const sortedPortNames = Object.keys(inputs).sort();
      const inputHashes: PortInputHash[] = [];
      for (const portName of sortedPortNames) {
        const inputAsset = inputs[portName];
        if (inputAsset === undefined) {
          throw new Error(`internal error: no resolved input "${portName}" for node "${spec.id}"`);
        }
        // The port name hashes with the content hash: bare ordered
        // lists coincide when a different optional socket carries
        // the same content, which must never share a cache identity.
        inputHashes.push({ portName, sha256: inputAsset.sha256 });
      }
      const extraInputHashes: string[] = [];
      if (kindDefinition.cacheInputHashes !== undefined) {
        extraInputHashes.push(...(await kindDefinition.cacheInputHashes(parsedParams, inputs)));
      }
      if (kindDefinition.humanGate === true) {
        const gateFilePath = gateFilePathFor(kindDefinition, parsedParams);
        if (gateFilePath !== undefined) {
          extraInputHashes.push((await hashFile(gateFilePath, controller.signal)).sha256);
        }
      }
      // Param-referenced files (findings 1 and 9): a kind may name
      // files only inside its params (cut-plan `sourcePath`s, a
      // libass `fontsDir`). Hash each distinct path by content so
      // replacing the file at the same path misses the cache; a
      // missing file fails here instead of silently reusing a stale
      // result measured from the old bytes. Extractor order matches
      // explainPlan.
      const paramFilePaths = [
        ...new Set(
          (kindDefinition.paramFilePaths?.(spec.params) ?? []).filter((entry) => entry !== ''),
        ),
      ];
      const paramFiles: { path: string; sha256: string }[] = [];
      for (const paramFilePath of paramFilePaths) {
        const hashed = await hashFile(paramFilePath, controller.signal);
        paramFiles.push({ path: paramFilePath, sha256: hashed.sha256 });
      }
      return cacheKey({
        kind: spec.kind,
        kindVersion: kindDefinition.version,
        params: parsedParams,
        inputs: inputHashes,
        ...(extraInputHashes.length === 0 ? {} : { extraInputs: extraInputHashes }),
        tools: options.tools ?? {},
        rate: normalizedRate,
        ...(paramFiles.length === 0 ? {} : { paramFiles }),
      });
    };

    /**
     * Validates nodes an earlier run recorded done, in dependency
     * order: a record is reused only when its cache key still equals
     * the key computed from current inputs (parsed params, input and
     * extra hashes, gate file, rate, tools, kind version) and every
     * recorded output file still hashes to its recorded content. Any
     * mismatch, missing file, or unresolvable input leaves the node
     * pending for a rerun, and its dependents then revalidate against
     * whatever the rerun produces (R5b P1 blocker 1).
     */
    const tryReuseResumedNode = async (nodeId: string): Promise<boolean> => {
      const spec = requiredMapValue(specById, nodeId);
      const kindDefinition = requiredMapValue(kindById, nodeId);
      const previousRecord = loadedState?.nodes[nodeId];
      if (
        previousRecord?.status !== 'done' ||
        !kindDefinition.deterministic ||
        forcedNodeIds.has(nodeId) ||
        options.noCache === true
      ) {
        return false;
      }
      let inputs: Record<string, Asset>;
      try {
        inputs = resolveInputs(spec, kindDefinition);
      } catch {
        return false;
      }
      let verifiedAssets: Record<string, Asset> | null = null;
      try {
        const currentCacheKey = await computeNodeCacheKey(spec, kindDefinition, inputs);
        if (previousRecord.cacheKey === currentCacheKey) {
          const candidateAssets: Record<string, Asset> = {};
          let allOutputsVerified = true;
          for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
            const recordedHash = previousRecord.outputHashes?.[portName];
            const candidatePath =
              previousRecord.outputPaths?.[portName] ??
              (await publishedCachePath(nodeId, portName));
            if (recordedHash === undefined) {
              allOutputsVerified = false;
              break;
            }
            const recordedBytes = previousRecord.outputBytes?.[portName];
            let hashedFile: { sha256: string; bytes: number } | undefined;
            if (await pathIsFile(candidatePath)) {
              hashedFile = await hashFile(candidatePath, controller.signal);
              if (
                hashedFile.sha256 !== recordedHash ||
                (recordedBytes !== undefined && hashedFile.bytes !== recordedBytes)
              ) {
                hashedFile = undefined;
              }
            }
            if (
              hashedFile === undefined &&
              isContainedIn(candidatePath, options.workDir) &&
              contentStore !== undefined
            ) {
              // A missing or tampered published file restores its blob
              // from the content store when one is configured, so a
              // still-valid record reuses instead of rerunning.
              const blob = await contentStore.getBlob(recordedHash).catch(() => null);
              if (blob !== null) {
                await materializeBlob(blob.path, resolve(candidatePath));
                if (await pathIsFile(candidatePath)) {
                  const restored = await hashFile(candidatePath, controller.signal);
                  if (
                    restored.sha256 === recordedHash &&
                    (recordedBytes === undefined || restored.bytes === recordedBytes)
                  ) {
                    hashedFile = restored;
                  }
                }
              }
            }
            if (hashedFile === undefined) {
              allOutputsVerified = false;
              break;
            }
            candidateAssets[portName] = {
              key: outputAssetKey(nodeId, portName),
              type: portType,
              path: candidatePath,
              sha256: hashedFile.sha256,
              bytes: hashedFile.bytes,
              producedBy: {
                node: nodeId,
                kind: spec.kind,
                kindVersion: kindDefinition.version,
                inputs: [...Object.values(spec.inputs)],
              },
            };
          }
          if (allOutputsVerified) {
            verifiedAssets = candidateAssets;
          }
        }
      } catch {
        verifiedAssets = null;
      }
      if (verifiedAssets !== null) {
        state.nodes[nodeId] = cloneNodeRunRecord(previousRecord);
        // Replay the findings the node raised when it first ran, so a
        // reused node fails the rerun exactly as it failed the first
        // run: without this, a cached QA failure turned silent.
        for (const replayedFinding of previousRecord.findings ?? []) {
          collectedFindings.push({ ...replayedFinding });
        }
        for (const asset of Object.values(verifiedAssets)) {
          assetsByKey.set(asset.key, asset);
        }
        completedNodeIds.add(nodeId);
        return true;
      }
      return false;
    };

    /**
     * Validates every resumable node up front in dependency order.
     * A node whose predecessor is itself awaiting a rerun cannot be
     * judged yet, so the scheduler retries it through
     * {@link tryReuseResumedNode} once its predecessors complete: a
     * rerun that reproduces the same bytes leaves the downstream
     * record valid, a changed output invalidates it for real.
     */
    const validateResumedNodes = async (): Promise<void> => {
      for (const nodeId of orderedNodeIds) {
        await tryReuseResumedNode(nodeId);
      }
    };
    await validateResumedNodes();
    await persistState();

    /**
     * Serves one node from the content store when its cache key has a
     * stored action, materializing each blob onto the node's published
     * path so consumers read the same file an executed run would leave.
     *
     * @returns The node's assets by output port plus the findings the
     *   cached execution raised, or null on a miss.
     */
    const lookupCache = async (
      spec: NodeSpec<unknown>,
      kindDefinition: AnyNodeKind,
      nodeCacheKey: string,
    ): Promise<{ assets: Record<string, Asset>; findings: Finding[] } | null> => {
      if (
        contentStore === undefined ||
        options.noCache === true ||
        !kindDefinition.deterministic ||
        // A human gate node's output depends on its gate file content,
        // which no input hash covers, so it never serves from cache.
        kindDefinition.humanGate === true ||
        forcedNodeIds.has(spec.id)
      ) {
        return null;
      }
      // One reader lease spans the action lookup and every blob copy,
      // so a concurrent prune waits instead of removing a blob
      // between lookup and copy (R5b P1 major 3).
      return contentStore.withExclusiveLock(
        async () => {
          const entry = await contentStore.getAction(nodeCacheKey);
          if (entry === null) {
            return null;
          }
          const cachedAssets: Record<string, Asset> = {};
          for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
            const blobHash = entry.outputs[portName];
            if (blobHash === undefined) {
              return null;
            }
            const blob = await contentStore.getBlob(blobHash);
            if (blob === null) {
              return null;
            }
            const finalPath = await publishedCachePath(spec.id, portName);
            // A published name may hold bytes from an older run that reused
            // this work folder with a different cache entry, or a half-written
            // file a previous crash left behind. Trust it only when its hash
            // equals the blob the cache entry names; otherwise materialize the
            // blob through a hidden sibling temp file and rename it over the
            // final name, so a reader never sees stale or partial bytes.
            let publishedContentMatches = false;
            if (await pathExists(finalPath)) {
              const publishedHash = await hashFile(finalPath, controller.signal);
              publishedContentMatches = publishedHash.sha256 === blobHash;
            }
            if (!publishedContentMatches) {
              await materializeBlob(blob.path, finalPath);
            }
            cachedAssets[portName] = {
              key: outputAssetKey(spec.id, portName),
              type: portType,
              path: finalPath,
              sha256: blobHash,
              bytes: blob.bytes,
              producedBy: {
                node: spec.id,
                kind: spec.kind,
                kindVersion: kindDefinition.version,
                inputs: [...Object.values(spec.inputs)],
              },
            };
          }
          return {
            assets: cachedAssets,
            findings: (entry.findings ?? []).map((item) => ({ ...item })),
          };
        },
        { signal: controller.signal },
      );
    };

    /**
     * Publishes one executed node's outputs atomically as a set
     * (R5b P1 major 4): every port is hashed (into the content store
     * when configured, the action committed under the node's cache
     * key inside one cache lease), then all ports are staged into one
     * generated generation directory in the work folder, existing
     * final files move aside to a generated backup directory, and
     * only then does the generation land on the final names. Any
     * failure after staging removes the finals already placed and
     * restores the backups, so a failed node never leaves a partial
     * set of final outputs and never loses the previous set. Final
     * names are encoded single components, so they cannot escape the
     * work folder however hostile the node id or port name is.
     */
    const publishOutputs = async (
      spec: NodeSpec<unknown>,
      kindDefinition: AnyNodeKind,
      result: Record<string, Asset>,
      temporaryDir: string,
      nodeCacheKey: string,
      nodeFindings: readonly Finding[],
    ): Promise<Record<string, Asset>> => {
      const resolvedTemporaryDir = resolve(temporaryDir);
      const resolvedWorkDir = resolve(options.workDir);
      const publishedOutputs: PublishedOutput[] = [];
      const outputHashes: Record<string, string> = {};

      /**
       * Validates, hashes and stages one returned output.
       *
       * @param portName - Output port being staged.
       * @param portType - Declared type of that port.
       */
      const stageOneOutput = async (portName: string, portType: PortType): Promise<void> => {
        const returnedAsset = result[portName];
        if (returnedAsset === undefined) {
          throw nodeFailedError(
            spec.id,
            new Error(`node "${spec.id}" did not return its declared output "${portName}"`),
          );
        }
        const temporaryPath = resolve(returnedAsset.path);
        if (
          temporaryPath !== resolvedTemporaryDir &&
          !temporaryPath.startsWith(`${resolvedTemporaryDir}${sep}`)
        ) {
          throw nodeFailedError(
            spec.id,
            new Error(
              `node "${spec.id}" returned output "${portName}" outside its temporary directory`,
            ),
          );
        }
        const finalName = publishedFileName(spec.id, portName, extname(temporaryPath));
        const finalPath = join(resolvedWorkDir, finalName);
        if (!isPathInsideDirectory(finalPath, resolvedWorkDir)) {
          throw nodeFailedError(
            spec.id,
            new Error(
              `node "${spec.id}" output "${portName}" would publish outside the work folder`,
            ),
          );
        }
        let sha256: string;
        let bytes: number;
        if (contentStore === undefined) {
          const hashedFile = await hashFile(temporaryPath, controller.signal);
          sha256 = hashedFile.sha256;
          bytes = hashedFile.bytes;
        } else {
          const blob = await contentStore.putBlobFromFile(temporaryPath, {
            signal: controller.signal,
          });
          sha256 = blob.sha256;
          bytes = blob.bytes;
        }
        outputHashes[portName] = sha256;
        publishedOutputs.push({
          portName,
          portType,
          temporaryPath,
          finalName,
          finalPath,
          sha256,
          bytes,
        });
      };

      if (contentStore === undefined) {
        for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
          await stageOneOutput(portName, portType);
        }
      } else {
        // One lease spans every blob store and the action commit, so
        // a pruner cannot delete a just-published blob before its
        // action lands (R5b P1 major 3).
        await contentStore.withExclusiveLock(
          async () => {
            for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
              await stageOneOutput(portName, portType);
            }
            // A human gate's output depends on its gate file content
            // at run time, so its action is never published: lookup
            // already refuses gate kinds, and a published entry could
            // only go stale against the owner's latest choices (P4.02).
            if (kindDefinition.humanGate !== true) {
              await contentStore.putAction(nodeCacheKey, outputHashes, { findings: nodeFindings });
            }
          },
          { signal: controller.signal },
        );
      }

      await mkdir(resolvedWorkDir, { recursive: true });
      const generationDir = await mkdtemp(join(resolvedWorkDir, '.tmp-gen-'));
      const backupDir = await mkdtemp(join(resolvedWorkDir, '.tmp-backup-'));
      const placedFinalPaths: string[] = [];
      const backedUpOutputs: { finalPath: string; backupPath: string }[] = [];
      try {
        for (const publishedOutput of publishedOutputs) {
          await rename(
            publishedOutput.temporaryPath,
            join(generationDir, publishedOutput.finalName),
          );
        }
        for (const publishedOutput of publishedOutputs) {
          let existingInfo;
          try {
            existingInfo = await stat(publishedOutput.finalPath);
          } catch {
            continue;
          }
          if (existingInfo.isFile()) {
            const backupPath = join(backupDir, publishedOutput.finalName);
            await rename(publishedOutput.finalPath, backupPath);
            backedUpOutputs.push({ finalPath: publishedOutput.finalPath, backupPath });
          }
        }
        for (const publishedOutput of publishedOutputs) {
          await rename(join(generationDir, publishedOutput.finalName), publishedOutput.finalPath);
          placedFinalPaths.push(publishedOutput.finalPath);
        }
      } catch (error) {
        for (const placedFinalPath of placedFinalPaths) {
          await rm(placedFinalPath, { force: true }).catch(() => undefined);
        }
        for (const backedUpOutput of backedUpOutputs) {
          await rename(backedUpOutput.backupPath, backedUpOutput.finalPath).catch(() => undefined);
        }
        await rm(generationDir, { recursive: true, force: true }).catch(() => undefined);
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
        throw error instanceof CutroomError ? error : nodeFailedError(spec.id, error);
      }
      await rm(generationDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
      const publishedAssets: Record<string, Asset> = {};
      for (const publishedOutput of publishedOutputs) {
        const assetKey = outputAssetKey(spec.id, publishedOutput.portName);
        publishedAssets[publishedOutput.portName] = {
          key: assetKey,
          type: publishedOutput.portType,
          path: publishedOutput.finalPath,
          sha256: publishedOutput.sha256,
          bytes: publishedOutput.bytes,
          producedBy: {
            node: spec.id,
            kind: spec.kind,
            kindVersion: kindDefinition.version,
            inputs: [...Object.values(spec.inputs)],
          },
        };
      }
      return publishedAssets;
    };

    // The first failure lives in a holder object because node tasks
    // (closures) are the ones that set it: a plain let would keep its
    // initial null type in the scheduler's flow analysis.
    const firstFailureHolder: { value: CutroomError | null } = { value: null };
    const settledNodeIds = new Set<string>();

    /**
     * Executes one node as a transaction: cache lookup, resource
     * acquisition, execution into a private temporary folder, publish,
     * state transition. The catch classifies by signal state first (an
     * interrupted node resets to pending for the resume), then records
     * the first real failure and aborts siblings through the shared
     * controller; resources release in reverse acquisition order either
     * way. This is one long function because the acquisition flags, the
     * temporary folder and the state record are one node's transaction.
     */
    const executeNode = async (nodeId: string): Promise<void> => {
      const spec = requiredMapValue(specById, nodeId);
      const kindDefinition = requiredMapValue(kindById, nodeId);
      let nodeCacheKey = '';
      let temporaryDir: string | undefined;
      let lastFrameProgress: { framesDone: number; framesTotal: number } | undefined;
      let memoryAcquired = false;
      let decoderAcquired = false;
      let heavyHandle: LockHandle | undefined;
      let gpuHandle: LockHandle | undefined;
      try {
        const inputs = resolveInputs(spec, kindDefinition);
        // The shared key calculation hashes the parsed params, input
        // and extra hashes, any gate file, param-referenced file
        // hashes, and the normalized rate, matching resume validation
        // and explainPlan, so a node an explanation called cached
        // computes the same key here.
        nodeCacheKey = await computeNodeCacheKey(spec, kindDefinition, inputs);

        const cachedResult = await lookupCache(spec, kindDefinition, nodeCacheKey);
        if (cachedResult !== null) {
          const cachedAssets = cachedResult.assets;
          // Replay the cached execution's findings into this run and
          // persist them on the record, so a cache hit fails exactly
          // like the execution it replaces (fix round, finding 1).
          for (const cachedFinding of cachedResult.findings) {
            collectedFindings.push(cachedFinding);
          }
          await transition(nodeId, 'done', {
            cacheKey: nodeCacheKey,
            findings: cachedResult.findings,
            ...outputFieldsFromAssets(cachedAssets),
          });
          for (const asset of Object.values(cachedAssets)) {
            assetsByKey.set(asset.key, asset);
          }
          completedNodeIds.add(nodeId);
          return;
        }

        await acquireMemory(kindDefinition.resources.memoryMb);
        memoryAcquired = true;
        if ((kindDefinition.resources.decoders4k ?? 0) > 0) {
          await acquireDecoder();
          decoderAcquired = true;
        }
        if (kindDefinition.resources.heavy === true) {
          heavyHandle = await locks.acquireHeavy(controller.signal);
        }
        if (kindDefinition.resources.gpu !== undefined) {
          gpuHandle = await locks.acquireGpu(controller.signal);
        }

        await transition(nodeId, 'running', { cacheKey: nodeCacheKey });
        options.progress?.emit({ type: 'node-start', nodeId });

        const observeFrameProgress = (meta: Record<string, unknown> | undefined): void => {
          if (typeof meta?.framesDone === 'number' && typeof meta.framesTotal === 'number') {
            lastFrameProgress = { framesDone: meta.framesDone, framesTotal: meta.framesTotal };
            options.progress?.emit({
              type: 'node-progress',
              nodeId,
              framesDone: meta.framesDone,
              framesTotal: meta.framesTotal,
            });
          }
        };
        const nodeLogger: Logger = {
          debug: (message, meta) => {
            observeFrameProgress(meta);
            options.log.debug(message, meta);
          },
          info: (message, meta) => {
            observeFrameProgress(meta);
            options.log.info(message, meta);
          },
          warn: (message, meta) => {
            observeFrameProgress(meta);
            options.log.warn(message, meta);
          },
          error: (message, meta) => {
            observeFrameProgress(meta);
            options.log.error(message, meta);
          },
        };

        // A generated temporary directory, never one named from the
        // node id: recursive cleanup of this folder can then never
        // escape the work folder, whatever the node id contains
        // (R5b P1 blocker 3).
        await mkdir(join(options.workDir, '.tmp'), { recursive: true });
        temporaryDir = await mkdtemp(join(options.workDir, '.tmp', 'node-'));
        if (!isPathInsideDirectory(temporaryDir, options.workDir)) {
          throw nodeFailedError(
            nodeId,
            new Error(`temporary directory for node "${nodeId}" escaped the work folder`),
          );
        }
        // Findings raised by this execution collect in their own list
        // (and in the run-wide list), so they persist on this node's
        // record and cache entry even when sibling nodes run in
        // parallel (fix round, finding 1).
        const nodeFindings: Finding[] = [];
        // A human gate with a valid saved choices document produces
        // its approved words here, through the same staging and
        // publish transaction as any executed node; the kind's own
        // execute never runs for a gate whose choices validate (the
        // planned picks kind refuses, and a real picks implementation
        // lands in P4). A gate satisfied through a hook file instead
        // of a choices document falls through to its own execute.
        const gateChoicesText =
          kindDefinition.humanGate === true ? await readGateChoicesText(spec) : undefined;
        const result =
          gateChoicesText !== undefined
            ? await (async (): Promise<Record<string, Asset>> => {
                const gateAssets: Record<string, Asset> = {};
                for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
                  const gateOutputPath = containedJoin(
                    temporaryDir,
                    `${safeFilesystemName(portName)}.json`,
                  );
                  await writeFile(gateOutputPath, gateChoicesText, 'utf8');
                  const hashedGateOutput = await hashFile(gateOutputPath, controller.signal);
                  gateAssets[portName] = {
                    key: outputAssetKey(nodeId, portName),
                    type: portType,
                    path: gateOutputPath,
                    sha256: hashedGateOutput.sha256,
                    bytes: hashedGateOutput.bytes,
                    producedBy: {
                      node: nodeId,
                      kind: spec.kind,
                      kindVersion: kindDefinition.version,
                      inputs: [...Object.values(spec.inputs)],
                    },
                  };
                }
                return gateAssets;
              })()
            : await kindDefinition.execute({
                params: requiredMapValue(parsedParamsById, nodeId),
                inputs,
                tmpDir: temporaryDir,
                outDir: options.workDir,
                rate: options.rate,
                log: nodeLogger,
                signal: controller.signal,
                findings: {
                  add: (nodeFinding: Finding): void => {
                    nodeFindings.push(nodeFinding);
                    collectedFindings.push(nodeFinding);
                  },
                },
                locks,
              });
        const publishedAssets = await publishOutputs(
          spec,
          kindDefinition,
          result,
          temporaryDir,
          nodeCacheKey,
          nodeFindings,
        );
        await rm(temporaryDir, { recursive: true, force: true });
        await transition(nodeId, 'done', {
          cacheKey: nodeCacheKey,
          findings: nodeFindings,
          ...outputFieldsFromAssets(publishedAssets),
        });
        for (const asset of Object.values(publishedAssets)) {
          assetsByKey.set(asset.key, asset);
        }
        completedNodeIds.add(nodeId);
        options.progress?.emit({
          type: 'node-end',
          nodeId,
          ...(lastFrameProgress === undefined
            ? {}
            : {
                framesDone: lastFrameProgress.framesDone,
                framesTotal: lastFrameProgress.framesTotal,
              }),
        });
      } catch (error) {
        if (temporaryDir !== undefined) {
          await rm(temporaryDir, { recursive: true, force: true }).catch(() => undefined);
        }
        const recordedCacheKey = nodeCacheKey === '' ? {} : { cacheKey: nodeCacheKey };
        if (controller.signal.aborted) {
          // Interrupted (by the caller or by a sibling's failure): the
          // node never finished, so it resets to pending for the resume
          // and its temporary outputs are already removed above.
          try {
            await transition(nodeId, 'pending', recordedCacheKey);
          } catch {
            // The outcome (interruption or the sibling failure) is
            // already decided; a failed save leaves the last persisted
            // state for the next run to reload and re-derive from.
          }
        } else {
          const failure = error instanceof CutroomError ? error : nodeFailedError(nodeId, error);
          firstFailureHolder.value ??= failure;
          controller.abort(failure);
          try {
            await transition(nodeId, 'failed', recordedCacheKey);
          } catch {
            // As above: the failure being reported matters more than
            // persisting its record when the disk itself is failing.
          }
          // One issue event per failed node (task P7.09 step 4): the
          // failure finding carries the code, and the spec and kind
          // known here supply the fingerprint's node identity.
          await recordIssueEvent(
            issueEventInputForFinding(failure.finding, {
              source: 'run',
              kind: 'crash',
              nodeKind: spec.kind,
              nodeVersion: kindDefinition.version,
              ...(options.presetFamily === undefined ? {} : { presetFamily: options.presetFamily }),
              edit: options.editDir,
              run: runId,
            }),
          );
        }
      } finally {
        if (gpuHandle !== undefined) {
          await gpuHandle.release().catch(() => undefined);
        }
        if (heavyHandle !== undefined) {
          await heavyHandle.release().catch(() => undefined);
        }
        if (decoderAcquired) {
          decoderActive = false;
        }
        if (memoryAcquired) {
          memoryUsedMb -= kindDefinition.resources.memoryMb;
        }
        settledNodeIds.add(nodeId);
      }
    };

    const buildOutcome = (exitCode: 0 | 3, waitingNodeId?: string): RunOutcome => {
      const clonedNodes: Record<string, NodeRunRecord> = {};
      for (const [nodeId, record] of Object.entries(state.nodes)) {
        clonedNodes[nodeId] = cloneNodeRunRecord(record);
      }
      return {
        exitCode,
        ...(waitingNodeId === undefined ? {} : { waitingNodeId }),
        state: { nodes: clonedNodes },
        assets: Object.fromEntries(assetsByKey),
        findings: [...collectedFindings],
      };
    };

    const runningNodeTasks = new Map<string, Promise<void>>();
    let waitingNodeId: string | null = null;
    let stopStarting = false;
    for (;;) {
      if (!stopStarting && firstFailureHolder.value === null && !controller.signal.aborted) {
        for (const nodeId of orderedNodeIds) {
          if (completedNodeIds.has(nodeId) || runningNodeTasks.has(nodeId)) {
            continue;
          }
          const predecessorIds = requiredMapValue(predecessorsById, nodeId);
          if (!predecessorIds.every((predecessorId) => completedNodeIds.has(predecessorId))) {
            continue;
          }
          const kindDefinition = requiredMapValue(kindById, nodeId);
          // A node left pending only because a predecessor had to
          // rerun gets its resumed record rejudged now that the
          // predecessor's outputs exist: unchanged bytes reuse the
          // record, changed bytes fall through to execution.
          if (await tryReuseResumedNode(nodeId)) {
            continue;
          }
          if (kindDefinition.humanGate === true) {
            // The gate stops the run only while unsatisfied: a hook
            // file appearing (R5b P1 major 6), or a saved choices
            // document that exists and validates as approved words
            // (the picks gate). Once satisfied the gate node executes
            // and its dependents follow; until then the run waits
            // here (exit 3) and nothing downstream starts.
            const gateSpec = requiredMapValue(specById, nodeId);
            const parsedGateParams = requiredMapValue(parsedParamsById, nodeId);
            const hookedGatePath =
              kindDefinition.humanGateFile === undefined
                ? undefined
                : kindDefinition.humanGateFile(parsedGateParams);
            const gateSatisfied =
              (typeof hookedGatePath === 'string' &&
                hookedGatePath !== '' &&
                (await pathIsFile(hookedGatePath))) ||
              (await readGateChoicesText(gateSpec)) !== undefined;
            if (!gateSatisfied) {
              await transition(nodeId, 'waiting-human');
              waitingNodeId = nodeId;
              stopStarting = true;
              break;
            }
          }
          if (runningNodeTasks.size >= options.jobs) {
            break;
          }
          runningNodeTasks.set(nodeId, executeNode(nodeId));
        }
      }
      if (runningNodeTasks.size === 0) {
        if (
          waitingNodeId !== null ||
          firstFailureHolder.value !== null ||
          controller.signal.aborted ||
          completedNodeIds.size === orderedNodeIds.length
        ) {
          break;
        }
        // Unreachable behind a validated topological order (an incomplete
        // predecessor is running, failed, or the gate above), but the
        // scheduler must fail loudly instead of spinning if that changes.
        const incompleteNodeId = orderedNodeIds.find(
          (candidateNodeId) => !completedNodeIds.has(candidateNodeId),
        );
        throw nodeFailedError(incompleteNodeId ?? orderedNodeIds[0] ?? 'unknown');
      }
      await Promise.race(runningNodeTasks.values());
      for (const runningNodeId of [...runningNodeTasks.keys()]) {
        if (settledNodeIds.has(runningNodeId)) {
          runningNodeTasks.delete(runningNodeId);
        }
      }
    }

    if (firstFailureHolder.value !== null) {
      throw firstFailureHolder.value;
    }
    if (externalSignal?.aborted === true) {
      throw interruptedError(externalSignal);
    }
    if (waitingNodeId === null) {
      // A finished run that collected error findings (a QA node that
      // shipped its report, for example) records one issue event per
      // finding code (task P7.09 step 4). A thrown node failure
      // already recorded its crash event above, and an interrupted
      // or gate-stopped run recorded nothing: neither ended with
      // findings to group. The node kind for a finding comes from
      // the node its location names, when the plan still knows it.
      const errorFindings = collectedFindings.filter((item) => item.severity === 'error');
      const recordedCodes = new Set<string>();
      for (const errorFinding of errorFindings) {
        if (recordedCodes.has(errorFinding.code)) {
          continue;
        }
        recordedCodes.add(errorFinding.code);
        const originNodeId = errorFinding.location?.node;
        const originSpec = originNodeId === undefined ? undefined : specById.get(originNodeId);
        const originKind = originSpec === undefined ? undefined : kindById.get(originSpec.id);
        await recordIssueEvent(
          issueEventInputForFinding(errorFinding, {
            source: 'run',
            kind: 'wrong',
            ...(originSpec === undefined || originKind === undefined
              ? {}
              : { nodeKind: originSpec.kind, nodeVersion: originKind.version }),
            ...(options.presetFamily === undefined ? {} : { presetFamily: options.presetFamily }),
            edit: options.editDir,
            run: runId,
          }),
        );
      }
    }
    if (waitingNodeId !== null) {
      return buildOutcome(3, waitingNodeId);
    }
    return buildOutcome(0);
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (runLockHandle !== undefined) {
      await runLockHandle.release().catch(() => undefined);
    }
  }
}
