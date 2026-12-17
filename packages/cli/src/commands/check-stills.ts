import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Modification stamp of one existing snapshot PNG, for partial-capture detection. */
export interface SnapshotStillStamp {
  /** Last modification time in milliseconds. */
  mtimeMs: number;
  /** File size in bytes. */
  size: number;
}

/**
 * Records the snapshot PNG files already in a folder before a browser
 * audit starts, so a crash can tell stills written by this run from
 * older files left by a previous run.
 *
 * @param dir - Snapshot folder, when `--snapshots` was passed.
 * @returns File names mapped to their current modification stamp.
 */
export function snapshotStillStamps(dir: string | undefined): Map<string, SnapshotStillStamp> {
  const stamps = new Map<string, SnapshotStillStamp>();
  if (dir === undefined) {
    return stamps;
  }
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return stamps;
  }
  for (const name of names) {
    if (!name.endsWith('.png')) {
      continue;
    }
    try {
      const stat = statSync(join(dir, name));
      stamps.set(name, { mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      // A file removed between listing and stat is simply absent.
    }
  }
  return stamps;
}

/**
 * Lists the timeline frames whose snapshot PNG this run wrote before a
 * browser failure, ignoring older same-named files from a previous run.
 *
 * @param dir - Snapshot folder holding captured stills.
 * @param before - Stamps recorded before the browser audit started.
 * @returns Captured frame numbers in ascending order.
 */
export function stillFramesWrittenSince(
  dir: string,
  before: ReadonlyMap<string, SnapshotStillStamp>,
): number[] {
  const frames = new Set<number>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of names) {
    const match = /-f(\d+)\.png$/.exec(name);
    if (match?.[1] === undefined) {
      continue;
    }
    let stat;
    try {
      stat = statSync(join(dir, name));
    } catch {
      continue;
    }
    const previous = before.get(name);
    if (previous?.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
      continue;
    }
    frames.add(Number(match[1]));
  }
  return [...frames].sort((left, right) => left - right);
}
