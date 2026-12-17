import type { Finding } from '../findings.js';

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
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Two-hex-digit blob shard directory names under the cache directory. */
export const SHARD_DIRECTORY_PATTERN = /^[0-9a-f]{2}$/;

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
