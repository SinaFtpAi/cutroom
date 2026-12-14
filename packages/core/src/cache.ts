import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { z } from 'zod';

import { canonicalJson } from './canonical.js';
import { CutroomError, FindingSchema, finding, parsedFindingToFinding } from './findings.js';
import type { Finding } from './findings.js';
import type { CacheKeyInput } from './graph.js';
import { FileLocks } from './locks.js';
import type { LockHandle } from './locks.js';
import type { Rate } from './time.js';

/**
 * Finding code for a cache index entry or blob whose contents do not
 * match what its name promises (task P1.08, `E45xx` range).
 */
export const CACHE_CORRUPT_CODE = 'CR-E4502' as const;

/**
 * Finding code for a cache store filesystem operation that failed,
 * including an aborted write (task P1.08, `E45xx` range).
 */
export const CACHE_IO_CODE = 'CR-E4503' as const;

/**
 * Finding code for a malformed cache key, blob hash or size budget
 * passed to the store (task P1.08, `E45xx` range).
 */
export const CACHE_ARGUMENT_CODE = 'CR-E4504' as const;

/** Lowercase hex SHA-256 shape every cache key and blob hash must have. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Two-hex-digit blob shard directory names under the cache directory. */
const SHARD_DIRECTORY_PATTERN = /^[0-9a-f]{2}$/;

/**
 * One stored action result: every output name of a node execution mapped
 * to the content hash of the blob holding that output.
 */
export interface BlobRef {
  /** Lowercase hex SHA-256 of the blob content, also its file name. */
  sha256: string;
  /** Size of the blob content in bytes. */
  bytes: number;
  /** Absolute path of the blob file inside the store. */
  path: string;
}

/**
 * The cached result of one node execution, stored at
 * `index/<key>.json`: which blob holds each named output.
 */
export interface ActionEntry {
  /** Cache key of the execution, from {@link cacheKey}. */
  key: string;
  /** Output name to blob SHA-256, for every output of the execution. */
  outputs: Record<string, string>;
  /**
   * Findings the execution raised, when the caller recorded them. Stored
   * beside the outputs so a cache hit replays them instead of silently
   * succeeding: a node that finished with error findings (export QA
   * failing its checks while still shipping its report) must fail every
   * run it satisfies, cache hit included (fix round, finding 1).
   */
  findings?: Finding[];
}

/**
 * Options for the long-running store operations: streaming writes,
 * verification and pruning, which check the signal between chunks or
 * files and stop instead of running to completion.
 */
export interface CacheOperationOptions {
  /** Aborts the operation; the store then raises CR-E4503. */
  signal?: AbortSignal;
}

/**
 * Outcome of {@link ContentStore.verify}: what was checked and every
 * entry that failed, as sorted hash and key lists. Verification reports
 * instead of throwing so one bad entry never hides the others.
 */
export interface VerifyReport {
  /** Blob files re-hashed during verification. */
  blobsChecked: number;
  /** Action index entries parsed during verification. */
  actionsChecked: number;
  /** Blob hashes whose content no longer hashes to their name. */
  corruptBlobs: string[];
  /** Action keys whose index entry is unreadable or mismatched. */
  corruptActions: string[];
  /** Blob hashes referenced by actions but missing from the store. */
  missingBlobs: string[];
}

/**
 * Outcome of {@link ContentStore.prune}: the action keys and blob hashes
 * removed, sorted, and the blob-byte accounting around the prune.
 */
export interface PruneReport {
  /** Action keys evicted, least recently used first in time, sorted here. */
  removedActions: string[];
  /** Blob hashes deleted, sorted. */
  removedBlobs: string[];
  /** Blob bytes freed by the deletions. */
  bytesFreed: number;
  /** Blob bytes remaining in the store after pruning. */
  remainingBytes: number;
}

/**
 * Boundary schema for one `index/<key>.json` file: the store's own
 * format, parsed at the file edge before its hashes are trusted.
 */
const StoredActionEntrySchema = z.strictObject({
  key: z.string().regex(SHA256_PATTERN),
  outputs: z.record(z.string().min(1), z.string().regex(SHA256_PATTERN)),
  findings: z.array(FindingSchema).optional(),
});

/**
 * Computes the cache key of one node execution (architecture section 4):
 * the SHA-256 of the canonical JSON of the kind, kind version, params,
 * input hashes and tool versions, so identical inputs always produce
 * the identical key regardless of object key order.
 *
 * Input order is significant: `inputs` is a list of (port, hash) pairs
 * hashed in order, so callers pass them in port order; kind-supplied
 * `extraInputs` hash after them in their own order. Params and tools key order
 * and `undefined` param fields never change the key. A supplied
 * `rate` joins the key in normalized form, so 60/2 and 30/1 hash
 * alike while 30000/1001 hashes differently (R5b P1 major 2).
 *
 * @param input - Kind, kind version, params, input hashes and tools.
 * @returns The lowercase hex SHA-256 cache key for `input`.
 * @throws {CutroomError} CR-E4501 when `params` is not plain JSON data
 *   with finite numbers; CR-E4504 when `rate` is not a positive
 *   integer ratio.
 */
export function cacheKey(input: CacheKeyInput): string {
  const normalizedRate = input.rate === undefined ? undefined : normalizeRate(input.rate);
  const canonical = canonicalJson({
    kind: input.kind,
    kindVersion: input.kindVersion,
    params: input.params,
    inputs: input.inputs,
    // Kind-supplied extra hashes join only when present, so kinds
    // without them keep their plain key.
    ...(input.extraInputs === undefined || input.extraInputs.length === 0
      ? {}
      : { extraInputs: [...input.extraInputs] }),
    tools: input.tools,
    ...(normalizedRate === undefined ? {} : { rate: normalizedRate }),
    // Param-referenced file hashes join the key only when a kind
    // declares them, so kinds without them keep their plain key.
    ...(input.paramFiles === undefined || input.paramFiles.length === 0
      ? {}
      : { paramFiles: input.paramFiles }),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Reduces a frame rate ratio by its greatest common divisor, so equal
 * ratios hash and compare alike wherever they are written (60/2 and
 * 30/1 are the same rate).
 *
 * @param rate - Candidate rate to validate and reduce.
 * @returns The reduced rate.
 * @throws {CutroomError} CR-E4504 when either part is not a positive
 *   whole number.
 */
export function normalizeRate(rate: Rate): Rate {
  if (
    !Number.isInteger(rate.num) ||
    !Number.isInteger(rate.den) ||
    rate.num <= 0 ||
    rate.den <= 0
  ) {
    throw cacheArgumentError(
      `Frame rate must be a positive whole-number ratio; got ${String(rate.num)}/${String(rate.den)}.`,
      { rate: { num: rate.num, den: rate.den } },
    );
  }
  let numerator = rate.num;
  let denominator = rate.den;
  while (denominator !== 0) {
    const remainder = numerator % denominator;
    numerator = denominator;
    denominator = remainder;
  }
  const divisor = numerator;
  return { num: rate.num / divisor, den: rate.den / divisor };
}

/**
 * Digests one layer's frame hashes inside one frame range (task
 * P8.13, F-97): the range-key half of this cache. The digest covers
 * the bound labels plus the concatenated per-frame hashes in range
 * order, so a change outside the range leaves the digest (and any
 * chunk keyed by it) untouched while a change inside always moves
 * it. The render chunk keys hash their layers through this helper,
 * so the range rule lives with the cache keys it feeds (F-04).
 *
 * @param frameHashes - Every frame's lowercase hex SHA-256 content
 *   hash for one layer, in timeline order from frame 0.
 * @param startFrame - First frame of the range, inclusive.
 * @param endFrame - Frame after the range, exclusive.
 * @returns Lowercase hex SHA-256 of the range's frame hashes.
 * @throws {CutroomError} CR-E4504 when the bounds are not a positive
 *   whole-number span inside the layer, or a hash in range is not a
 *   64 character lowercase hex SHA-256.
 */
export function frameRangeDigest(
  frameHashes: readonly string[],
  startFrame: number,
  endFrame: number,
): string {
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame)) {
    throw cacheArgumentError('Frame range bounds must be whole frame numbers.', {
      startFrame,
      endFrame,
    });
  }
  if (startFrame < 0 || endFrame <= startFrame) {
    throw cacheArgumentError(
      `Frame range must be a positive frame span; got ${String(startFrame)}-${String(endFrame)}.`,
      { startFrame, endFrame },
    );
  }
  if (endFrame > frameHashes.length) {
    throw cacheArgumentError(
      `Frame range ${String(startFrame)}-${String(endFrame)} needs ${String(endFrame)} frame hashes, got ${String(frameHashes.length)}.`,
      { startFrame, endFrame, frameHashCount: frameHashes.length },
    );
  }
  const hash = createHash('sha256');
  // Frame numbers bound the digest and each hash is fixed-width hex,
  // so plain concatenation has no field ambiguity.
  hash.update(`${String(startFrame)}:${String(endFrame)}:`);
  for (let frame = startFrame; frame < endFrame; frame += 1) {
    const frameHash = frameHashes[frame] ?? '';
    if (!SHA256_PATTERN.test(frameHash)) {
      throw cacheArgumentError(
        `Layer frame ${String(frame)} must be a 64 character lowercase hex SHA-256 hash; got "${frameHash}".`,
        { frame, frameHash },
      );
    }
    hash.update(frameHash);
  }
  return hash.digest('hex');
}

/**
 * Writes one whole chunk to an open file handle, looping over the
 * short writes `FileHandle.write` is allowed to report until every
 * byte has landed (R5b P1 blocker 4): a caller that hashes the whole
 * chunk after a partial write would otherwise publish truncated
 * content under the full-content name.
 *
 * @param handle - Open file handle to write to.
 * @param chunk - Bytes to write completely.
 * @throws {CutroomError} CR-E4503 when a write fails or makes no
 *   progress.
 */
export async function writeAllToFileHandle(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  const buffer: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  let offset = 0;
  while (offset < buffer.length) {
    let bytesWritten: number;
    try {
      bytesWritten = (await handle.write(buffer, offset, buffer.length - offset)).bytesWritten;
    } catch (error) {
      throw cacheIoError('Writing cache data failed.', error);
    }
    if (bytesWritten <= 0) {
      throw cacheIoError(
        'Writing cache data made no progress.',
        new Error(`write returned ${String(bytesWritten)} bytes written`),
      );
    }
    offset += bytesWritten;
  }
}

/**
 * Builds the CR-E4504 error for a malformed key, hash or budget, so a
 * bad argument fails before any path is built from it (which is also
 * what keeps `../` out of store paths).
 *
 * @param message - What is wrong with the argument, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function cacheArgumentError(message: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding(CACHE_ARGUMENT_CODE, { message, data }));
}

/**
 * Builds the CR-E4502 error for a corrupt cache entry.
 *
 * @param message - What is wrong with the entry, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @param cause - Underlying parse or read failure, when there is one.
 * @returns The error to throw.
 */
function cacheCorruptError(
  message: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutroomError {
  const options = cause === undefined ? undefined : { cause };
  return new CutroomError(finding(CACHE_CORRUPT_CODE, { message, data }), options);
}

/**
 * Wraps a failed store filesystem operation as CR-E4503, keeping the
 * original error as the cause. An existing {@link CutroomError} (for
 * example an aborted write) passes through unchanged.
 *
 * @param message - What the store was trying to do, in plain words.
 * @param cause - The underlying failure.
 * @returns The error to throw.
 */
function cacheIoError(message: string, cause: unknown): CutroomError {
  if (cause instanceof CutroomError) {
    return cause;
  }
  return new CutroomError(finding(CACHE_IO_CODE, { message }), { cause });
}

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
 * Tests whether a failure is a missing file, the one filesystem outcome
 * lookups treat as a plain cache miss instead of an error.
 *
 * @param error - The caught error.
 * @returns True when the error reports `ENOENT`.
 */
function isMissingFile(error: unknown): boolean {
  return filesystemErrorCode(error) === 'ENOENT';
}

/**
 * Validates one cache key or blob hash at the store boundary.
 *
 * @param value - Candidate key or hash.
 * @param argumentLabel - What the value was passed as, for the message.
 * @throws {CutroomError} CR-E4504 when `value` is not 64 lowercase hex
 *   characters.
 */
function assertValidSha256(value: string, argumentLabel: string): void {
  if (!SHA256_PATTERN.test(value)) {
    throw cacheArgumentError(
      `${argumentLabel} must be a 64 character lowercase hex SHA-256; got "${value}".`,
      { argument: argumentLabel, value },
    );
  }
}

/**
 * Refuses to continue a long-running operation whose signal has fired,
 * as CR-E4503 with the abort reason kept as the cause.
 *
 * @param signal - Caller cancellation signal, when one was passed.
 * @throws {CutroomError} CR-E4503 when the signal is already aborted.
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CutroomError(
      finding(CACHE_IO_CODE, { message: 'Cache operation was aborted before it finished.' }),
      { cause: signal.reason },
    );
  }
}

/**
 * Parses one index file body, returning null for every corrupt shape:
 * unparseable JSON, a wrong schema, or a key that does not match the
 * file name it was stored under. Callers decide whether corruption is
 * an error (a lookup miss), a report entry (verify) or garbage to
 * collect (prune).
 *
 * @param rawText - Index file contents.
 * @param expectedKey - Cache key taken from the index file name.
 * @returns The stored entry, or null when the contents are corrupt.
 */
function parseStoredAction(rawText: string, expectedKey: string): ActionEntry | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText) as unknown;
  } catch {
    return null;
  }
  const parsedEntry = StoredActionEntrySchema.safeParse(parsedJson);
  if (!parsedEntry.success || parsedEntry.data.key !== expectedKey) {
    return null;
  }
  return {
    key: parsedEntry.data.key,
    outputs: { ...parsedEntry.data.outputs },
    ...(parsedEntry.data.findings === undefined
      ? {}
      : { findings: parsedEntry.data.findings.map((item) => parsedFindingToFinding(item)) }),
  };
}

/**
 * One action index entry as listed from disk, with its last-use time.
 * A null entry marks a corrupt index file prune collects first.
 */
interface ListedAction {
  key: string;
  entry: ActionEntry | null;
  lastUsedMs: number;
}

/**
 * Content-addressed store at `<root>/.cutroom/cache/` (task P1.08):
 * blobs under the first two hex digits of their SHA-256
 * (`{ab}/{hash}`), action results as `index/<key>.json` mapping output
 * names to blob hashes.
 *
 * Every write lands in a uniquely named temporary file on the same
 * filesystem, is synced, and is then renamed onto its final path, so a
 * crashed or killed writer can never leave a visible half-written
 * entry (constitution C4) and concurrent writers in different
 * processes only ever replace whole files with identical content.
 * Directories are created lazily on first write; reads and reports on
 * an untouched store behave as an empty store.
 *
 * Pruning, publishing and executor reads/publishes coordinate through
 * one workspace cache lock on a persistent inode (`cache.lock`,
 * flocked like the machine locks): `prune` and `verify` hold it for
 * their whole run, an action commit holds it from its blob check to
 * its index rename, and the executor holds it across a whole publish
 * (blobs then action) or a whole cache lookup (action then blob
 * copy) through {@link ContentStore.withExclusiveLock}. A pruner therefore waits
 * out an in-flight publish instead of deleting a blob whose action
 * has not committed yet, and a reader holding the lease instead of
 * losing its blob between lookup and copy (R5b P1 major 3).
 */
export class ContentStore {
  /** Directory that owns `.cutroom/cache`, usually a workspace or edit. */
  readonly rootDirectory: string;

  /** Absolute path of the cache directory holding blobs and the index. */
  readonly cacheDirectory: string;

  /**
   * Marks async work already running under this store's cache lock, so
   * nested store calls inside one lease run directly instead of
   * deadlocking on a second flock for the same lease.
   */
  readonly #cacheLockContext = new AsyncLocalStorage<true>();

  /**
   * Opens the store owned by one root directory. Nothing is created on
   * disk until the first write.
   *
   * @param rootDirectory - Workspace or edit directory; the store lives
   *   at `<rootDirectory>/.cutroom/cache`.
   */
  constructor(rootDirectory: string) {
    this.rootDirectory = resolve(rootDirectory);
    this.cacheDirectory = join(this.rootDirectory, '.cutroom', 'cache');
  }

  /** Persistent lock file every cache lease flocks; never unlinked. */
  private get cacheLockPath(): string {
    return join(this.cacheDirectory, 'cache.lock');
  }

  /**
   * Runs one operation under the workspace cache lock (R5b P1 major
   * 3): prune, verify, action commits and blob publishes wait for the
   * lease, and store calls made inside it run directly under the
   * already-held flock. The executor leases a whole publish (every
   * blob, then the action) and a whole lookup (action, then blob
   * copy); a nested lease on the same store is a no-op.
   *
   * @param operation - Work to run while holding the lock.
   * @param options - Optional abort signal for the lock wait.
   * @returns Whatever the operation returns.
   * @throws {CutroomError} CR-E4503 when the wait is aborted or the
   *   lock cannot be taken; the operation's own errors pass through.
   */
  async withExclusiveLock<T>(
    operation: () => Promise<T>,
    options?: CacheOperationOptions,
  ): Promise<T> {
    return this.#withCacheLock(operation, options);
  }

  /**
   * Runs one operation under the cache flock unless this async context
   * already holds it. The flock lives on the persistent `cache.lock`
   * inode through the shared {@link FileLocks} protocol, so leases
   * coordinate across processes as well as within one.
   *
   * @param operation - Work to run while holding the lock.
   * @param options - Optional abort signal for the lock wait.
   * @returns Whatever the operation returns.
   */
  async #withCacheLock<T>(
    operation: () => Promise<T>,
    options?: CacheOperationOptions,
  ): Promise<T> {
    if (this.#cacheLockContext.getStore() === true) {
      return operation();
    }
    const cacheLocks = new FileLocks({ heavyLockPath: this.cacheLockPath });
    let lockHandle: LockHandle;
    try {
      lockHandle = await cacheLocks.acquireHeavy(options?.signal ?? new AbortController().signal);
    } catch (error) {
      throw cacheIoError('Taking the workspace cache lock failed.', error);
    }
    try {
      return await this.#cacheLockContext.run(true, operation);
    } finally {
      await lockHandle.release().catch(() => undefined);
    }
  }

  /** Directory holding the `index/<key>.json` action entries. */
  private get indexDirectory(): string {
    return join(this.cacheDirectory, 'index');
  }

  /** Directory holding in-flight temporary files before their rename. */
  private get tmpDirectory(): string {
    return join(this.cacheDirectory, 'tmp');
  }

  /**
   * Path of the blob file for one content hash, without touching disk.
   *
   * @param sha256 - Lowercase hex SHA-256 of the blob content.
   * @returns `<cache>/<first two hex digits>/<sha256>`.
   * @throws {CutroomError} CR-E4504 when `sha256` is malformed.
   */
  blobPath(sha256: string): string {
    assertValidSha256(sha256, 'Blob hash');
    return join(this.cacheDirectory, sha256.slice(0, 2), sha256);
  }

  /**
   * Path of the index file for one action cache key.
   *
   * @param key - Cache key from {@link cacheKey}.
   * @returns `<cache>/index/<key>.json`.
   * @throws {CutroomError} CR-E4504 when `key` is malformed.
   */
  actionPath(key: string): string {
    assertValidSha256(key, 'Cache key');
    return join(this.indexDirectory, `${key}.json`);
  }

  /**
   * Stores in-memory bytes or text as a blob and returns its reference.
   * Text is encoded as UTF-8. Storing content already present returns
   * the existing blob without rewriting it.
   *
   * @param data - Bytes or UTF-8 text to store.
   * @param options - Optional abort signal for the write.
   * @returns The blob digest, byte count and final path.
   * @throws {CutroomError} CR-E4503 when the write or an abort fails.
   */
  async putBlob(data: Uint8Array | string, options?: CacheOperationOptions): Promise<BlobRef> {
    const singleChunk = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    return this.putBlobStream([singleChunk], options);
  }

  /**
   * Stores a streamed blob, hashing while copying to a temporary file
   * and renaming it onto its content path only once complete, so large
   * outputs never sit whole in memory and a crash or abort mid-stream
   * leaves no visible blob. A failed write removes its temporary file.
   *
   * @param chunks - Blob chunks in order, from a synchronous iterable
   *   or an asynchronous stream.
   * @param options - Optional abort signal checked between chunks.
   * @returns The blob digest, byte count and final path.
   * @throws {CutroomError} CR-E4503 when reading, writing or an abort
   *   fails; the underlying error is kept as the cause.
   */
  async putBlobStream(
    chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    options?: CacheOperationOptions,
  ): Promise<BlobRef> {
    throwIfAborted(options?.signal);
    await this.ensureDirectory(this.tmpDirectory, 'Creating the cache temporary directory failed.');
    const temporaryPath = join(this.tmpDirectory, `.tmp-${String(process.pid)}-${randomUUID()}`);
    const hash = createHash('sha256');
    let bytesWritten = 0;
    let temporaryHandle: FileHandle | undefined;
    try {
      temporaryHandle = await open(temporaryPath, 'w');
      for await (const chunk of chunks) {
        throwIfAborted(options?.signal);
        await writeAllToFileHandle(temporaryHandle, chunk);
        hash.update(chunk);
        bytesWritten += chunk.length;
      }
      await temporaryHandle.sync();
      await temporaryHandle.close();
      temporaryHandle = undefined;
      const sha256 = hash.digest('hex');
      return await this.publishBlob(temporaryPath, sha256, bytesWritten);
    } catch (error) {
      await this.discardTemporaryFile(temporaryHandle, temporaryPath);
      throw cacheIoError(
        `Writing a cache blob through ${temporaryPath} failed; no blob was stored.`,
        error,
      );
    }
  }

  /**
   * Stores a file as a blob by streaming it through the same
   * temp-then-rename path, hashing as it copies, so media-sized outputs
   * are never loaded whole into memory. The source file is only read.
   *
   * @param sourcePath - File to store (for example a node output file).
   * @param options - Optional abort signal checked between chunks.
   * @returns The blob digest, byte count and final path.
   * @throws {CutroomError} CR-E4503 when the source cannot be read, the
   *   write fails, or the operation is aborted.
   */
  async putBlobFromFile(sourcePath: string, options?: CacheOperationOptions): Promise<BlobRef> {
    return this.putBlobStream(createReadStream(sourcePath), options);
  }

  /**
   * Looks up one blob by content hash without reading its content.
   *
   * @param sha256 - Lowercase hex SHA-256 of the wanted content.
   * @returns The blob reference, or null when the store has no such blob.
   * @throws {CutroomError} CR-E4504 when `sha256` is malformed;
   *   CR-E4502 when something that is not a file sits at the blob path;
   *   CR-E4503 when the lookup itself fails.
   */
  async getBlob(sha256: string): Promise<BlobRef | null> {
    const blobPath = this.blobPath(sha256);
    let blobInfo;
    try {
      blobInfo = await stat(blobPath);
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw cacheIoError(`Reading cache blob ${sha256} info failed.`, error);
    }
    if (!blobInfo.isFile()) {
      throw cacheCorruptError(`Cache blob ${sha256} is not a regular file.`, { sha256 });
    }
    return { sha256, bytes: blobInfo.size, path: blobPath };
  }

  /**
   * Tests whether the store holds one blob.
   *
   * @param sha256 - Lowercase hex SHA-256 of the wanted content.
   * @returns True when the blob file exists.
   * @throws {CutroomError} CR-E4504 when `sha256` is malformed.
   */
  async hasBlob(sha256: string): Promise<boolean> {
    return (await this.getBlob(sha256)) !== null;
  }

  /**
   * Reads one whole blob into memory. Intended for small outputs;
   * large blobs should be consumed through the path from
   * {@link ContentStore.getBlob} instead.
   *
   * @param sha256 - Lowercase hex SHA-256 of the wanted content.
   * @returns The blob bytes, or null when the store has no such blob.
   * @throws {CutroomError} CR-E4504 when `sha256` is malformed;
   *   CR-E4503 when reading fails for another reason.
   */
  async readBlob(sha256: string): Promise<Buffer | null> {
    const blobPath = this.blobPath(sha256);
    try {
      return await readFile(blobPath);
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw cacheIoError(`Reading cache blob ${sha256} failed.`, error);
    }
  }

  /**
   * Records one execution's outputs in the index, replacing any entry
   * stored under the same key. Every referenced blob must already be
   * in the store, so a cached action can never point at a missing file
   * through this path. The index write is temp-then-rename: readers
   * see the old entry or the new one, never a half-written file.
   *
   * @param key - Cache key of the execution, from {@link cacheKey}.
   * @param outputs - Output name to blob SHA-256 for every output.
   * @param options - Optional findings the execution raised, stored so a
   *   later cache hit replays them (fix round, finding 1). Entries stored
   *   without findings replay none, exactly as before this option existed.
   * @returns The stored entry.
   * @throws {CutroomError} CR-E4504 when the key or an output hash is
   *   malformed, an output name is empty, or a referenced blob is
   *   missing; CR-E4503 when writing the index fails.
   */
  async putAction(
    key: string,
    outputs: Record<string, string>,
    options?: { findings?: readonly Finding[] },
  ): Promise<ActionEntry> {
    assertValidSha256(key, 'Cache key');
    for (const [outputName, outputSha256] of Object.entries(outputs)) {
      if (outputName === '') {
        throw cacheArgumentError('Action output names must not be empty.', { key });
      }
      assertValidSha256(outputSha256, `Output "${outputName}" blob hash`);
    }
    // The blob check and the index rename commit atomically under the
    // cache lock, so a pruner cannot remove a referenced blob between
    // the check and the commit (R5b P1 major 3).
    return this.#withCacheLock(async () => this.#putActionLocked(key, outputs, options));
  }

  /**
   * The locked body of {@link ContentStore.putAction}: blob existence
   * checks plus the atomic index write, run only under the cache lock.
   *
   * @param key - Cache key of the execution.
   * @param outputs - Output name to blob SHA-256 for every output.
   * @param options - Optional findings to store beside the outputs.
   * @returns The stored entry.
   */
  async #putActionLocked(
    key: string,
    outputs: Record<string, string>,
    options?: { findings?: readonly Finding[] },
  ): Promise<ActionEntry> {
    for (const outputSha256 of new Set(Object.values(outputs))) {
      if (!(await this.hasBlob(outputSha256))) {
        throw cacheArgumentError(
          `Action ${key} refers to blob ${outputSha256}, which is not in the cache.`,
          { key, missingBlob: outputSha256 },
        );
      }
    }
    const entry: ActionEntry = {
      key,
      outputs: { ...outputs },
      ...(options?.findings === undefined || options.findings.length === 0
        ? {}
        : { findings: options.findings.map((item) => ({ ...item })) }),
    };
    const indexText = `${canonicalJson(entry)}\n`;
    await this.writeTextAtomically(this.actionPath(key), indexText);
    return entry;
  }

  /**
   * Looks up one cached execution by key. A hit refreshes the entry's
   * last-use time, which is what {@link ContentStore.prune} evicts by.
   *
   * @param key - Cache key from {@link cacheKey}.
   * @returns The stored entry, or null when nothing is cached under it.
   * @throws {CutroomError} CR-E4504 when `key` is malformed; CR-E4502
   *   when the index entry exists but is corrupt; CR-E4503 when reading
   *   or refreshing it fails.
   */
  async getAction(key: string): Promise<ActionEntry | null> {
    assertValidSha256(key, 'Cache key');
    const listedAction = await this.readIndexEntry(key);
    if (listedAction === null) {
      return null;
    }
    if (listedAction.entry === null) {
      throw cacheCorruptError(`Cache index entry ${key} is corrupt.`, { key });
    }
    try {
      const now = new Date();
      await utimes(this.actionPath(key), now, now);
    } catch (error) {
      if (isMissingFile(error)) {
        // Pruned by another process between the read and the touch:
        // reporting a miss is the honest answer.
        return null;
      }
      throw cacheIoError(`Refreshing cache entry ${key} last-use time failed.`, error);
    }
    return listedAction.entry;
  }

  /**
   * Re-hashes every blob and re-parses every action entry, reporting
   * corrupt blobs (content no longer matches its hash name), corrupt
   * actions (unreadable index entries) and blobs that actions refer to
   * but the store is missing. Nothing is modified.
   *
   * @param options - Optional abort signal checked between entries.
   * @returns The verification report with sorted failure lists.
   * @throws {CutroomError} CR-E4503 when an entry cannot be read for a
   *   reason other than corruption, or the operation is aborted.
   */
  async verify(options?: CacheOperationOptions): Promise<VerifyReport> {
    throwIfAborted(options?.signal);
    return this.#withCacheLock(async () => this.#verifyLocked(options), options);
  }

  /**
   * The locked body of {@link ContentStore.verify}.
   *
   * @param options - Optional abort signal checked between entries.
   * @returns The verification report with sorted failure lists.
   */
  async #verifyLocked(options?: CacheOperationOptions): Promise<VerifyReport> {
    throwIfAborted(options?.signal);
    const corruptActions: string[] = [];
    const missingBlobSet = new Set<string>();
    let actionsChecked = 0;
    for (const key of await this.listActionKeys()) {
      throwIfAborted(options?.signal);
      const listedAction = await this.readIndexEntry(key);
      if (listedAction === null) {
        continue;
      }
      actionsChecked += 1;
      if (listedAction.entry === null) {
        corruptActions.push(key);
        continue;
      }
      for (const outputSha256 of new Set(Object.values(listedAction.entry.outputs))) {
        if (!(await this.hasBlob(outputSha256))) {
          missingBlobSet.add(outputSha256);
        }
      }
    }
    const corruptBlobs: string[] = [];
    const blobHashes = await this.listBlobHashes();
    for (const sha256 of blobHashes) {
      throwIfAborted(options?.signal);
      const actualSha256 = await this.hashBlobFile(sha256);
      if (actualSha256 !== null && actualSha256 !== sha256) {
        corruptBlobs.push(sha256);
      }
    }
    return {
      blobsChecked: blobHashes.length,
      actionsChecked,
      corruptBlobs: corruptBlobs.sort(),
      corruptActions: corruptActions.sort(),
      missingBlobs: [...missingBlobSet].sort(),
    };
  }

  /**
   * Frees space down to a byte budget, measured in blob bytes (index
   * files are small metadata and do not count against it): corrupt and
   * then least-recently-used action entries are evicted (oldest index
   * last-use time first, cache key as the tiebreak) together with the
   * blobs no surviving action references, and blobs no action ever
   * referenced are always collected. A zero budget empties the store.
   *
   * @param maxBytes - Blob byte budget to prune down to; must be a
   *   non-negative whole number.
   * @param options - Optional abort signal checked between entries.
   * @returns Which actions and blobs were removed and the byte totals.
   * @throws {CutroomError} CR-E4504 when `maxBytes` is negative,
   *   fractional or non-finite; CR-E4503 when reading or deleting
   *   entries fails, or the operation is aborted.
   */
  async prune(maxBytes: number, options?: CacheOperationOptions): Promise<PruneReport> {
    if (!Number.isInteger(maxBytes) || maxBytes < 0) {
      throw cacheArgumentError(
        `Cache size limit must be a non-negative whole number of bytes; got ${String(maxBytes)}.`,
        { maxBytes: String(maxBytes) },
      );
    }
    throwIfAborted(options?.signal);
    // The whole prune runs under the cache lock, so no publish or
    // reader lease can be mid-commit while entries are judged.
    return this.#withCacheLock(async () => this.#pruneLocked(maxBytes, options), options);
  }

  /**
   * The locked body of {@link ContentStore.prune}.
   *
   * @param maxBytes - Blob byte budget to prune down to.
   * @param options - Optional abort signal checked between entries.
   * @returns Which actions and blobs were removed and the byte totals.
   */
  async #pruneLocked(maxBytes: number, options?: CacheOperationOptions): Promise<PruneReport> {
    throwIfAborted(options?.signal);

    const removedActions: string[] = [];
    const removedBlobs: string[] = [];
    let bytesFreed = 0;

    const validActions: ListedAction[] = [];
    for (const key of await this.listActionKeys()) {
      throwIfAborted(options?.signal);
      const listedAction = await this.readIndexEntry(key);
      if (listedAction === null) {
        continue;
      }
      if (listedAction.entry === null) {
        // A corrupt entry can never be a hit again, so it is collected
        // before any healthy entry is considered for eviction.
        await this.deleteStoreFile(
          this.actionPath(key),
          `Removing corrupt cache entry ${key} failed.`,
        );
        removedActions.push(key);
      } else {
        validActions.push(listedAction);
      }
    }

    const blobBytesBySha256 = new Map<string, number>();
    for (const sha256 of await this.listBlobHashes()) {
      throwIfAborted(options?.signal);
      const blobPath = join(this.cacheDirectory, sha256.slice(0, 2), sha256);
      try {
        blobBytesBySha256.set(sha256, (await stat(blobPath)).size);
      } catch (error) {
        if (!isMissingFile(error)) {
          throw cacheIoError(`Reading cache blob ${sha256} size failed.`, error);
        }
      }
    }

    // Reference counts drive both orphan collection and eviction: a
    // blob shared by two actions survives until the last one leaves.
    const referenceCounts = new Map<string, number>();
    for (const listedAction of validActions) {
      if (listedAction.entry === null) {
        continue;
      }
      for (const outputSha256 of new Set(Object.values(listedAction.entry.outputs))) {
        referenceCounts.set(outputSha256, (referenceCounts.get(outputSha256) ?? 0) + 1);
      }
    }

    let remainingBytes = [...blobBytesBySha256.values()].reduce(
      (totalBytes, blobBytes) => totalBytes + blobBytes,
      0,
    );
    for (const sha256 of [...blobBytesBySha256.keys()].sort()) {
      if ((referenceCounts.get(sha256) ?? 0) > 0) {
        continue;
      }
      const blobBytes = blobBytesBySha256.get(sha256) ?? 0;
      await this.deleteStoreFile(
        join(this.cacheDirectory, sha256.slice(0, 2), sha256),
        `Removing unreferenced cache blob ${sha256} failed.`,
      );
      blobBytesBySha256.delete(sha256);
      removedBlobs.push(sha256);
      bytesFreed += blobBytes;
      remainingBytes -= blobBytes;
    }

    const leastRecentFirst = [...validActions].sort(
      (firstAction, secondAction) =>
        firstAction.lastUsedMs - secondAction.lastUsedMs ||
        (firstAction.key < secondAction.key ? -1 : firstAction.key > secondAction.key ? 1 : 0),
    );
    for (const listedAction of leastRecentFirst) {
      if (remainingBytes <= maxBytes) {
        break;
      }
      throwIfAborted(options?.signal);
      if (listedAction.entry === null) {
        continue;
      }
      await this.deleteStoreFile(
        this.actionPath(listedAction.key),
        `Removing cache entry ${listedAction.key} failed.`,
      );
      removedActions.push(listedAction.key);
      for (const outputSha256 of new Set(Object.values(listedAction.entry.outputs))) {
        const remainingReferences = (referenceCounts.get(outputSha256) ?? 1) - 1;
        referenceCounts.set(outputSha256, remainingReferences);
        const orphanedBytes =
          remainingReferences <= 0 ? blobBytesBySha256.get(outputSha256) : undefined;
        if (orphanedBytes === undefined) {
          continue;
        }
        await this.deleteStoreFile(
          join(this.cacheDirectory, outputSha256.slice(0, 2), outputSha256),
          `Removing cache blob ${outputSha256} failed.`,
        );
        blobBytesBySha256.delete(outputSha256);
        removedBlobs.push(outputSha256);
        bytesFreed += orphanedBytes;
        remainingBytes -= orphanedBytes;
      }
    }

    return {
      removedActions: removedActions.sort(),
      removedBlobs: removedBlobs.sort(),
      bytesFreed,
      remainingBytes,
    };
  }

  /**
   * Creates one store directory and its parents.
   *
   * @param directory - Directory to create.
   * @param failureMessage - Message for a CR-E4503 on failure.
   * @throws {CutroomError} CR-E4503 when the directory cannot be created.
   */
  private async ensureDirectory(directory: string, failureMessage: string): Promise<void> {
    try {
      await mkdir(directory, { recursive: true });
    } catch (error) {
      throw cacheIoError(failureMessage, error);
    }
  }

  /**
   * Closes and removes a failed blob write's temporary file, best
   * effort: the original write failure is the error that matters, and
   * a leftover temporary file is invisible to every lookup anyway.
   *
   * @param temporaryHandle - Open temp handle, when the write got that far.
   * @param temporaryPath - Temp file path to remove.
   * @returns Resolves once cleanup has been attempted.
   */
  private async discardTemporaryFile(
    temporaryHandle: FileHandle | undefined,
    temporaryPath: string,
  ): Promise<void> {
    if (temporaryHandle !== undefined) {
      try {
        await temporaryHandle.close();
      } catch {
        // The write already failed; a failed close adds no information.
      }
    }
    try {
      await rm(temporaryPath, { force: true });
    } catch {
      // Best effort only, for the reason above.
    }
  }

  /**
   * Renames a completed temporary blob onto its content path, or drops
   * the temporary when the blob is already stored. Renaming over an
   * existing destination (a racing writer stored identical content
   * first) replaces it atomically with the same bytes.
   *
   * @param temporaryPath - Completed temporary blob file.
   * @param sha256 - Digest computed while writing the temporary.
   * @param bytesWritten - Blob size in bytes.
   * @returns The published blob reference.
   * @throws {CutroomError} CR-E4503 when publishing fails.
   */
  private async publishBlob(
    temporaryPath: string,
    sha256: string,
    bytesWritten: number,
  ): Promise<BlobRef> {
    // The rename itself is atomic. Pooling this publish with its
    // action commit is the caller's lease: the executor holds one
    // cache lease across every blob publish and the action commit,
    // while a standalone caller that skips the lease gets a safe
    // refusal from putAction (never a dangling entry) if a pruner
    // collected the still-unreferenced blob in between.
    const blobPath = join(this.cacheDirectory, sha256.slice(0, 2), sha256);
    await this.ensureDirectory(
      dirname(blobPath),
      `Creating the cache blob shard for ${sha256} failed.`,
    );
    try {
      const existingBlob = await this.getBlob(sha256);
      if (existingBlob !== null) {
        await rm(temporaryPath, { force: true });
        return existingBlob;
      }
      await rename(temporaryPath, blobPath);
    } catch (error) {
      await this.discardTemporaryFile(undefined, temporaryPath);
      throw cacheIoError(`Publishing cache blob ${sha256} failed.`, error);
    }
    return { sha256, bytes: bytesWritten, path: blobPath };
  }

  /**
   * Writes text to a destination through a synced temporary file in the
   * same directory and an atomic rename, for the small index entries.
   *
   * @param destinationPath - Final file path.
   * @param text - Whole file content.
   * @throws {CutroomError} CR-E4503 when writing or publishing fails.
   */
  private async writeTextAtomically(destinationPath: string, text: string): Promise<void> {
    const destinationDirectory = dirname(destinationPath);
    await this.ensureDirectory(destinationDirectory, `Creating the cache index directory failed.`);
    const temporaryPath = join(destinationDirectory, `.tmp-${String(process.pid)}-${randomUUID()}`);
    let temporaryHandle: FileHandle | undefined;
    try {
      temporaryHandle = await open(temporaryPath, 'w');
      await writeAllToFileHandle(temporaryHandle, Buffer.from(text, 'utf8'));
      await temporaryHandle.sync();
      await temporaryHandle.close();
      temporaryHandle = undefined;
      await rename(temporaryPath, destinationPath);
    } catch (error) {
      await this.discardTemporaryFile(temporaryHandle, temporaryPath);
      throw cacheIoError(
        `Writing cache index entry ${destinationPath} failed; no entry was stored.`,
        error,
      );
    }
  }

  /**
   * Deletes one store file, treating a file already removed by a
   * concurrent process as success.
   *
   * @param filePath - File to delete.
   * @param failureMessage - Message for a CR-E4503 on failure.
   * @throws {CutroomError} CR-E4503 when deletion fails for another reason.
   */
  private async deleteStoreFile(filePath: string, failureMessage: string): Promise<void> {
    try {
      await unlink(filePath);
    } catch (error) {
      if (!isMissingFile(error)) {
        throw cacheIoError(failureMessage, error);
      }
    }
  }

  /**
   * Lists the cache keys of every index file in the store, sorted.
   * Temporary files and foreign files in the index directory are not
   * action entries and are ignored.
   *
   * @returns Sorted action keys, empty for an untouched store.
   * @throws {CutroomError} CR-E4503 when the index directory cannot be read.
   */
  private async listActionKeys(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.indexDirectory, { withFileTypes: true });
    } catch (error) {
      if (isMissingFile(error)) {
        return [];
      }
      throw cacheIoError('Listing cache index entries failed.', error);
    }
    const keys: string[] = [];
    for (const entry of entries) {
      const keyMatch = /^([0-9a-f]{64})\.json$/.exec(entry.name);
      if (entry.isFile() && keyMatch?.[1] !== undefined) {
        keys.push(keyMatch[1]);
      }
    }
    return keys.sort();
  }

  /**
   * Lists the content hashes of every blob file in the store, sorted.
   * Only files in their correct two-digit shard with a full hash name
   * count as blobs; the `index` and `tmp` directories never do.
   *
   * @returns Sorted blob hashes, empty for an untouched store.
   * @throws {CutroomError} CR-E4503 when a shard cannot be read.
   */
  private async listBlobHashes(): Promise<string[]> {
    let shardEntries;
    try {
      shardEntries = await readdir(this.cacheDirectory, { withFileTypes: true });
    } catch (error) {
      if (isMissingFile(error)) {
        return [];
      }
      throw cacheIoError('Listing cache blobs failed.', error);
    }
    const sha256Values: string[] = [];
    for (const shardEntry of shardEntries) {
      if (!shardEntry.isDirectory() || !SHARD_DIRECTORY_PATTERN.test(shardEntry.name)) {
        continue;
      }
      const shardDirectory = join(this.cacheDirectory, shardEntry.name);
      let blobEntries;
      try {
        blobEntries = await readdir(shardDirectory, { withFileTypes: true });
      } catch (error) {
        if (isMissingFile(error)) {
          continue;
        }
        throw cacheIoError(`Listing cache blob shard ${shardEntry.name} failed.`, error);
      }
      for (const blobEntry of blobEntries) {
        if (
          blobEntry.isFile() &&
          SHA256_PATTERN.test(blobEntry.name) &&
          blobEntry.name.slice(0, 2) === shardEntry.name
        ) {
          sha256Values.push(blobEntry.name);
        }
      }
    }
    return sha256Values.sort();
  }

  /**
   * Reads one index file together with its last-use time (the file
   * modification time {@link ContentStore.getAction} refreshes).
   * A corrupt file lists with a null entry instead of throwing, so
   * verify and prune can report or collect it.
   *
   * @param key - Cache key of the entry.
   * @returns The listed entry, or null when no index file exists.
   * @throws {CutroomError} CR-E4503 when the entry cannot be read.
   */
  private async readIndexEntry(key: string): Promise<ListedAction | null> {
    const indexPath = this.actionPath(key);
    let lastUsedMs: number;
    try {
      lastUsedMs = (await stat(indexPath)).mtimeMs;
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw cacheIoError(`Reading cache entry ${key} info failed.`, error);
    }
    let indexText: string;
    try {
      indexText = await readFile(indexPath, 'utf8');
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw cacheIoError(`Reading cache entry ${key} failed.`, error);
    }
    return { key, entry: parseStoredAction(indexText, key), lastUsedMs };
  }

  /**
   * Re-hashes one blob file by streaming it, for verification.
   *
   * @param sha256 - Expected content hash, used to find the file.
   * @returns The actual hash of the stored bytes, or null when the
   *   blob vanished mid-verification.
   * @throws {CutroomError} CR-E4503 when the blob cannot be read.
   */
  private async hashBlobFile(sha256: string): Promise<string | null> {
    const hash = createHash('sha256');
    // Name the stream's chunk type explicitly: Node's typings leave the
    // read stream's chunks untyped, which strict lint reads as `any`.
    const blobStream: AsyncIterable<Uint8Array> = createReadStream(this.blobPath(sha256));
    try {
      for await (const chunk of blobStream) {
        hash.update(chunk);
      }
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw cacheIoError(`Re-hashing cache blob ${sha256} failed.`, error);
    }
    return hash.digest('hex');
  }
}
