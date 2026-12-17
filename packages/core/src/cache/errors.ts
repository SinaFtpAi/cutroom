import { z } from 'zod';

import { CutwrightError, FindingSchema, finding, parsedFindingToFinding } from '../findings.js';

import { CACHE_ARGUMENT_CODE, CACHE_CORRUPT_CODE, CACHE_IO_CODE, SHA256_PATTERN } from './types.js';
import type { ActionEntry } from './types.js';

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
 * Builds the CR-E4504 error for a malformed key, hash or budget, so a
 * bad argument fails before any path is built from it (which is also
 * what keeps `../` out of store paths).
 *
 * @param message - What is wrong with the argument, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
export function cacheArgumentError(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(finding(CACHE_ARGUMENT_CODE, { message, data }));
}

/**
 * Builds the CR-E4502 error for a corrupt cache entry.
 *
 * @param message - What is wrong with the entry, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @param cause - Underlying parse or read failure, when there is one.
 * @returns The error to throw.
 */
export function cacheCorruptError(
  message: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(finding(CACHE_CORRUPT_CODE, { message, data }), options);
}

/**
 * Wraps a failed store filesystem operation as CR-E4503, keeping the
 * original error as the cause. An existing {@link CutwrightError} (for
 * example an aborted write) passes through unchanged.
 *
 * @param message - What the store was trying to do, in plain words.
 * @param cause - The underlying failure.
 * @returns The error to throw.
 */
export function cacheIoError(message: string, cause: unknown): CutwrightError {
  if (cause instanceof CutwrightError) {
    return cause;
  }
  return new CutwrightError(finding(CACHE_IO_CODE, { message }), { cause });
}

/**
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - The caught error.
 * @returns The error code such as `ENOENT`, or undefined.
 */
export function filesystemErrorCode(error: unknown): string | undefined {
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
export function isMissingFile(error: unknown): boolean {
  return filesystemErrorCode(error) === 'ENOENT';
}

/**
 * Validates one cache key or blob hash at the store boundary.
 *
 * @param value - Candidate key or hash.
 * @param argumentLabel - What the value was passed as, for the message.
 * @throws {CutwrightError} CR-E4504 when `value` is not 64 lowercase hex
 *   characters.
 */
export function assertValidSha256(value: string, argumentLabel: string): void {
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
 * @throws {CutwrightError} CR-E4503 when the signal is already aborted.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CutwrightError(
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
export function parseStoredAction(rawText: string, expectedKey: string): ActionEntry | null {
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
export interface ListedAction {
  key: string;
  entry: ActionEntry | null;
  lastUsedMs: number;
}
