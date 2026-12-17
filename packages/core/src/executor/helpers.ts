import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

import { z } from 'zod';

import { CutwrightError, finding } from '../findings.js';
import type { AnyNodeKind, Asset, NodeSpec } from '../graph.js';
import type { NodeRunRecord } from '../runstate.js';

import {
  EXECUTOR_ARGUMENT_CODE,
  EXECUTOR_INTERRUPTED_CODE,
  EXECUTOR_NODE_FAILED_CODE,
  EXECUTOR_PARAMS_INVALID_CODE,
} from './types.js';

/**
 * Builds the CR-E4305 error for an invalid run argument.
 *
 * @param message - What is wrong with the argument, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
export function executorArgumentError(
  message: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(EXECUTOR_ARGUMENT_CODE, { message, data }));
}

/**
 * Builds the CR-E4304 error for one failed node.
 *
 * @param nodeId - Node that failed.
 * @param cause - Underlying failure.
 * @returns The error to throw.
 */
export function nodeFailedError(nodeId: string, cause?: unknown): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(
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
export function interruptedError(signal: AbortSignal): CutwrightError {
  return new CutwrightError(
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
export function requiredMapValue<T>(valuesByKey: ReadonlyMap<string, T>, key: string): T {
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
export async function sleep(milliseconds: number): Promise<void> {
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
export async function hashFile(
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
export async function pathExists(filePath: string): Promise<boolean> {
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
export async function pathIsFile(filePath: string): Promise<boolean> {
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
export function encodeFilenameComponent(value: string): string {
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
export function publishedFileName(nodeId: string, portName: string, extension: string): string {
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
export function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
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
export function paramsInvalidError(nodeId: string, issueSummaries: string[]): CutwrightError {
  return new CutwrightError(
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
export function gateFilePathFor(
  kindDefinition: AnyNodeKind,
  parsedParams: unknown,
): string | undefined {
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
export function isContainedIn(candidatePath: string, baseDirectory: string): boolean {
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
export function containedJoin(baseDirectory: string, ...segments: string[]): string {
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
export function gateChoicesPath(spec: NodeSpec<unknown>): string | undefined {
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
export async function readGateChoicesText(spec: NodeSpec<unknown>): Promise<string | undefined> {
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
export function cloneNodeRunRecord(record: NodeRunRecord): NodeRunRecord {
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
export function outputFieldsFromAssets(assets: Record<string, Asset>): {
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
 * Materializes one content-store blob onto its published path through a
 * hidden sibling temp file, so a restore never leaves partial bytes
 * under the final name.
 */
export async function materializeBlob(blobPath: string, finalPath: string): Promise<void> {
  await mkdir(dirname(finalPath), { recursive: true });
  const temporaryPath = join(dirname(finalPath), `.tmp-${randomUUID()}`);
  try {
    await copyFile(blobPath, temporaryPath);
    await rename(temporaryPath, finalPath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Finds the published path a cache hit should materialize onto: the
 * file an earlier run in this work folder published (its extension is
 * the node's own, which the content store does not record), or the
 * `.bin` fallback when the work folder holds no such file yet.
 */
export async function publishedCachePath(
  nodeId: string,
  portName: string,
  workDir: string,
): Promise<string> {
  const fallbackPath = join(workDir, publishedFileName(nodeId, portName, '.bin'));
  let workEntryNames: string[];
  try {
    workEntryNames = await readdir(workDir);
  } catch {
    return fallbackPath;
  }
  const encodedBase = `${encodeFilenameComponent(nodeId)}-${encodeFilenameComponent(portName)}`;
  const publishedName = workEntryNames
    .filter((entryName) => entryName === encodedBase || entryName.startsWith(`${encodedBase}.`))
    .sort()[0];
  return publishedName === undefined ? fallbackPath : containedJoin(workDir, publishedName);
}
