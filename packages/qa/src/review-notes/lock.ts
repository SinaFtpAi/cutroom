/**
 * Cross-process lock helpers for the review notes store: lease snapshots,
 * stale detection and conditional lock removal.
 */
import { randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, stat } from 'node:fs/promises';

import { errorCode, isRecord } from './boundary.js';
import { LOCK_STALE_MS } from './types.js';

/**
 * Snapshot of one review-notes lock file, used to check its lease and
 * to verify a takeover or release still targets the same bytes.
 */
export interface ReviewLockSnapshot {
  /** Raw file contents. */
  raw: string;
  /** Ownership token from the JSON payload when present. */
  token: string | undefined;
  /** Holder pid from the JSON payload when present. */
  pid: number | undefined;
  /** Last heartbeat time as file mtime in milliseconds. */
  mtimeMs: number;
}

/**
 * Reads a lock file's contents, owner fields and mtime. A missing file
 * returns null so callers can retry their exclusive create.
 *
 * @param lockPath - Lock file path.
 * @returns The snapshot, or null when the file is absent or unreadable.
 */
export async function readReviewLockSnapshot(lockPath: string): Promise<ReviewLockSnapshot | null> {
  try {
    const info = await stat(lockPath);
    const raw = await readFile(lockPath, 'utf8');
    let token: string | undefined;
    let pid: number | undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed)) {
        if (typeof parsed.token === 'string') {
          token = parsed.token;
        }
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          pid = parsed.pid;
        }
      }
    } catch {
      // Legacy or hand-written lock files carry no JSON owner; the
      // lease mtime still decides when they are stale.
    }
    return { raw, token, pid, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Checks whether a lock process id still exists.
 *
 * @param pid - Process id recorded in a lock payload.
 * @returns True when the process exists (including without signal
 *   permission); false when the kernel reports no such process.
 */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/**
 * Checks whether a lock snapshot is past its lease or belongs to a
 * dead process.
 *
 * @param snapshot - Lock snapshot to judge.
 * @returns True when the lock can be reclaimed.
 */
export function isReviewLockStale(snapshot: ReviewLockSnapshot): boolean {
  if (Date.now() - snapshot.mtimeMs > LOCK_STALE_MS) {
    return true;
  }
  return snapshot.pid !== undefined && !processIsAlive(snapshot.pid);
}

/**
 * Atomically moves a lock file aside, verifies it still matches the
 * snapshot that authorized removal, and only then deletes it. A file
 * replaced between snapshot and rename is linked back without
 * overwriting any newer lock at the path.
 *
 * @param lockPath - Lock path to remove conditionally.
 * @param expected - Snapshot that authorized the removal.
 * @param requireStale - When true, also require the moved file to be
 *   stale at removal time (a holder may have refreshed its lease).
 * @returns True when the matching lock was removed.
 */
export async function removeLockIfUnchanged(
  lockPath: string,
  expected: ReviewLockSnapshot,
  requireStale: boolean,
): Promise<boolean> {
  const quarantinePath = `${lockPath}.${String(process.pid)}.${randomUUID()}.old`;
  try {
    await rename(lockPath, quarantinePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
  const moved = await readReviewLockSnapshot(quarantinePath);
  const matches =
    moved !== null &&
    moved.raw === expected.raw &&
    moved.token === expected.token &&
    (!requireStale || isReviewLockStale(moved));
  if (matches) {
    await rm(quarantinePath, { force: true }).catch(() => undefined);
    return true;
  }
  // Another process replaced the path after our snapshot: restore its
  // lock without overwriting a newer one that may now exist.
  await link(quarantinePath, lockPath).catch(() => undefined);
  await rm(quarantinePath, { force: true }).catch(() => undefined);
  return false;
}
