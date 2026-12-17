import { stat, statfs } from 'node:fs/promises';

import { CutwrightError, finding } from '@cutwright/core';

/** Finding code for an upload or job refused to protect the disk reserve. */
export const DISK_RESERVE_CODE = 'CR-E9613';

/**
 * Where admission reads free disk space from. Production reads the
 * media filesystem with `statfs`; tests hand in a number they control,
 * so the reserve arithmetic is pinned without filling a real disk.
 */
export interface DiskSpaceProvider {
  /** Returns the filesystem free bytes right now. */
  freeBytes(): Promise<number>;
}

/**
 * Builds the system disk-space provider for one directory: `statfs` on
 * the directory's filesystem, read fresh on every call because free
 * space is a moving number on a shared machine (C9).
 *
 * @param directory - A directory on the filesystem the media lives on.
 * @returns A provider reading that filesystem.
 */
export function systemDiskSpace(directory: string): DiskSpaceProvider {
  return {
    freeBytes: async () => {
      const stats = await statfs(directory);
      // statfs reports blocks and the fragment size they hold; their
      // product is the free byte count. bsize, not frsize, matches the
      // bavail block count on Linux.
      return stats.bavail * stats.bsize;
    },
  };
}

/**
 * Whether two directories live on one filesystem: a staged original and
 * the copy the media store promotes it to only hold two copies at once
 * when both paths share a volume (P9.06 admission). Compares the device
 * ids `stat` reports, which are stable for a mounted filesystem.
 *
 * @param first - One existing directory.
 * @param second - The other existing directory.
 * @returns True when both directories sit on the same filesystem.
 */
export async function directoriesShareFilesystem(first: string, second: string): Promise<boolean> {
  const [firstStats, secondStats] = await Promise.all([stat(first), stat(second)]);
  return firstStats.dev === secondStats.dev;
}

/** The numbers one admission decision needs, all in bytes. */
export interface DiskAdmissionInput {
  /** Free bytes on the media filesystem right now. */
  freeBytes: number;
  /** Bytes that must always stay free (`disk_reserve_gb`, factory.yaml). */
  reserveBytes: number;
  /** Bytes the new upload or job would write. */
  incomingBytes: number;
  /** Declared output bytes of jobs already queued (the scheduler's word). */
  queuedOutputBytes: number;
}

/**
 * Refuses an upload or job that would cross the disk reserve (P9.06):
 * free space minus the reserve is the budget, and both the incoming
 * bytes and the queued jobs' declared outputs draw on it. Landing
 * exactly on the reserve line is admitted; one byte past it is not,
 * because the reserve is the floor the machine must never go under.
 *
 * @param input - Free space, reserve, incoming and queued bytes.
 * @throws {CutwrightError} `CR-E9613` when the budget would be crossed,
 *   with every number in `data` so the refusal explains itself.
 */
export function assertDiskAdmission(input: DiskAdmissionInput): void {
  const available = input.freeBytes - input.reserveBytes - input.queuedOutputBytes;
  if (input.incomingBytes > available) {
    throw new CutwrightError(
      finding(DISK_RESERVE_CODE, {
        message:
          `Refusing ${String(input.incomingBytes)} bytes: only ${String(Math.max(0, available))} bytes ` +
          `stay above the ${String(input.reserveBytes)} byte disk reserve once queued outputs are counted.`,
        data: {
          freeBytes: input.freeBytes,
          reserveBytes: input.reserveBytes,
          incomingBytes: input.incomingBytes,
          queuedOutputBytes: input.queuedOutputBytes,
        },
      }),
    );
  }
}
