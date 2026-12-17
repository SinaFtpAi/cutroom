import { readdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';

import {
  CACHE_CORRUPT_CODE,
  CACHE_IO_CODE,
  ContentStore,
  CutwrightError,
  finding,
} from '@cutwright/core';
import type { Finding, PruneReport, VerifyReport } from '@cutwright/core';
import { CACHE_SIZE_LIMIT_BYTES } from '@cutwright/media';

import type { CommandContext, CommandOutcome } from '../render.js';
import { resolveWorkspaceDir, usageFinding } from '../render.js';

/**
 * `cutwright cache stats|prune [--max-size <size>] [--yes]|verify`
 * (task P7.08, feature F-04): exposes the workspace content-addressed
 * store from `@cutwright/core` as the architecture section 7 commands.
 * Stats reports blob and action-index counts without modifying disk;
 * prune deletes least-recently-used action entries and unreferenced
 * blobs down to a size limit and refuses to run without `--yes`
 * (quality section 2 rule 4); verify re-hashes blobs and reports damage
 * as `CR-E4502` findings with the files to delete for repair.
 */

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SHARD_PATTERN = /^[0-9a-f]{2}$/;
const ACTION_FILE_PATTERN = /^([0-9a-f]{64})\.json$/;
/** Non-negative number with an optional binary unit (`20G`, `1.5M`, `1024`). */
const SIZE_PATTERN = /^(\d+(?:\.\d+)?)\s*([kmgt]?(?:i?b)?)$/i;

/** Binary unit multipliers, matching `CACHE_SIZE_LIMIT_BYTES` (20 GiB). */
const SIZE_UNIT_BYTES: Readonly<Record<string, number>> = {
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
  t: 1024 * 1024 * 1024 * 1024,
  tb: 1024 * 1024 * 1024 * 1024,
  tib: 1024 * 1024 * 1024 * 1024,
};

/** Size units for {@link formatBytes}, smallest first. */
const FORMAT_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

/** Result of `cutwright cache stats --json`. */
interface CacheStats {
  cacheDir: string;
  blobs: number;
  blobBytes: number;
  actions: number;
  indexBytes: number;
  totalBytes: number;
}

/** Result of `cutwright cache verify --json`. */
type CacheVerifyResult = VerifyReport & { cacheDir: string };
/** Result of `cutwright cache prune --json`. */
type CachePruneResult = PruneReport & { cacheDir: string; maxBytes: number };

/** Tests whether an error is Node's missing-file outcome (`ENOENT`). */
function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Wraps a failed cache read as the registered `CR-E4503` finding. The
 * failing path appears in the message and location, and the filesystem
 * error text is kept in the message too, because human rendering drops
 * `data` and error causes. Without those details the user cannot tell
 * which path failed or how to fix it.
 *
 * @param action - What failed, for example `Listing the cache folder`.
 * @param path - Failing file or folder path.
 * @param data - Machine-readable finding data for JSON consumers.
 * @param cause - Underlying filesystem error.
 * @returns The error carrying the finding.
 */
function cacheIoError(
  action: string,
  path: string,
  data: Record<string, unknown>,
  cause: unknown,
): CutwrightError {
  const causeText = cause instanceof Error && cause.message !== '' ? ` ${cause.message}` : '';
  return new CutwrightError(
    finding(CACHE_IO_CODE, {
      message: `${action} failed for ${path}.${causeText}`,
      location: { file: path },
      data,
    }),
    { cause },
  );
}

/** Formats a byte count with binary units and one decimal at or above a KiB. */
function formatBytes(bytes: number): string {
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < FORMAT_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const unit = FORMAT_UNITS[unitIndex] ?? 'B';
  return unitIndex === 0 ? `${String(bytes)} B` : `${value.toFixed(1)} ${unit}`;
}

/** Formats a counted item with singular or plural wording. */
function countLabel(count: number, singular: string, plural: string): string {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

/** Parses one `--max-size` value to whole bytes, or undefined when malformed. */
function parseCacheSizeBytes(raw: string): number | undefined {
  const match = SIZE_PATTERN.exec(raw.trim());
  const amountText = match?.[1];
  const unitText = match?.[2];
  if (amountText === undefined || unitText === undefined) {
    return undefined;
  }
  const amount = Number(amountText);
  const multiplier = SIZE_UNIT_BYTES[unitText.toLowerCase()];
  if (!Number.isFinite(amount) || multiplier === undefined) {
    return undefined;
  }
  const bytes = Math.round(amount * multiplier);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

/**
 * Lists cache entries matching `matches`, sorted by path. A missing
 * folder yields an empty list; other read failures throw CR-E4503.
 * Callers pass the file or directory test they need.
 */
async function listCacheFiles(
  directory: string,
  cacheDir: string,
  description: string,
  matches: (entry: Dirent) => boolean,
): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) {
      return [];
    }
    throw cacheIoError(`Listing ${description}`, directory, { cacheDir, path: directory }, error);
  }
  return entries
    .filter((entry) => matches(entry) && (entry.isFile() || entry.isDirectory()))
    .map((entry) => join(directory, entry.name))
    .sort();
}

/** Returns a file's byte size, or undefined when a concurrent prune removed it. */
async function sizeOfCacheFile(filePath: string, cacheDir: string): Promise<number | undefined> {
  try {
    return (await stat(filePath)).size;
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw cacheIoError(
      'Reading the size of cache file',
      filePath,
      { cacheDir, path: filePath },
      error,
    );
  }
}

/**
 * Totals one store's blobs and action index files without modifying
 * disk; a missing folder reports zeros. Only names matching the store
 * layout count, so temp files and foreign files are ignored.
 */
async function readCacheStats(store: ContentStore): Promise<CacheStats> {
  const cacheDir = store.cacheDirectory;
  const shardPaths = await listCacheFiles(
    cacheDir,
    cacheDir,
    'the cache folder',
    (entry) => entry.isDirectory() && SHARD_PATTERN.test(entry.name),
  );
  let blobs = 0;
  let blobBytes = 0;
  for (const shardPath of shardPaths) {
    const shardName = shardPath.slice(-2);
    for (const blobPath of await listCacheFiles(
      shardPath,
      cacheDir,
      `cache blob shard ${shardName}`,
      (entry) =>
        entry.isFile() && SHA256_PATTERN.test(entry.name) && entry.name.slice(0, 2) === shardName,
    )) {
      const bytes = await sizeOfCacheFile(blobPath, cacheDir);
      if (bytes !== undefined) {
        blobs += 1;
        blobBytes += bytes;
      }
    }
  }
  let actions = 0;
  let indexBytes = 0;
  for (const indexPath of await listCacheFiles(
    join(cacheDir, 'index'),
    cacheDir,
    'cache action entries',
    (entry) => entry.isFile() && ACTION_FILE_PATTERN.test(entry.name),
  )) {
    const bytes = await sizeOfCacheFile(indexPath, cacheDir);
    if (bytes !== undefined) {
      actions += 1;
      indexBytes += bytes;
    }
  }
  return { cacheDir, blobs, blobBytes, actions, indexBytes, totalBytes: blobBytes + indexBytes };
}

/** Turns a thrown cache error into its outcome; unknown errors rethrow. */
function errorOutcome(command: string, error: unknown): CommandOutcome {
  if (error instanceof CutwrightError) {
    return { command, findings: [error.finding] };
  }
  throw error;
}

/**
 * Runs `cutwright cache stats`: reports the workspace cache folder's blob
 * and action counts and byte totals without modifying anything.
 *
 * @param context - Run context (cwd, workspace, signal).
 * @returns The outcome: the stats, or findings that stopped the run.
 */
export async function cacheStatsCommand(context: CommandContext): Promise<CommandOutcome> {
  const command = 'cache stats';
  const resolution = resolveWorkspaceDir(context);
  if ('findings' in resolution) {
    return { command, findings: resolution.findings };
  }
  const store = new ContentStore(resolution.workspaceDir);
  try {
    const stats = await readCacheStats(store);
    return {
      command,
      result: stats,
      findings: [],
      humanLines: [
        `Cache ${stats.cacheDir}`,
        `Blobs: ${String(stats.blobs)} (${formatBytes(stats.blobBytes)})`,
        `Actions: ${String(stats.actions)} (${formatBytes(stats.indexBytes)})`,
        `Total: ${formatBytes(stats.totalBytes)}`,
      ],
    };
  } catch (error) {
    return errorOutcome(command, error);
  }
}

/**
 * Runs `cutwright cache prune [--max-size <size>] --yes`: deletes
 * least-recently-used action entries and unreferenced blobs down to the
 * byte limit. A missing `--yes` or malformed size is a usage error
 * (`CR-E8001`) that leaves the cache untouched; the default limit is
 * 20 GiB, matching the doctor's cache warning threshold.
 *
 * @param args - Optional size limit text and the `--yes` confirmation.
 * @param context - Run context (cwd, workspace, signal).
 * @returns The outcome: the prune report, or findings.
 */
export async function cachePruneCommand(
  args: { maxSize?: string; yes: boolean },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'cache prune';
  if (!args.yes) {
    return {
      command,
      findings: [
        usageFinding(
          command,
          'Pruning deletes cached entries and needs --yes.',
          'Check cutwright cache stats first, then pass --max-size 20G --yes to prune.',
          { flag: '--yes' },
        ),
      ],
    };
  }
  const maxBytes =
    args.maxSize === undefined ? CACHE_SIZE_LIMIT_BYTES : parseCacheSizeBytes(args.maxSize);
  if (maxBytes === undefined) {
    return {
      command,
      findings: [
        usageFinding(
          command,
          `--max-size must be a non-negative size such as 20G, 500M or 1024; got '${args.maxSize ?? ''}'.`,
          'Pass --max-size with a number and an optional unit B, K, M, G or T.',
          { flag: '--max-size', value: args.maxSize ?? null },
        ),
      ],
    };
  }
  const resolution = resolveWorkspaceDir(context);
  if ('findings' in resolution) {
    return { command, findings: resolution.findings };
  }
  const store = new ContentStore(resolution.workspaceDir);
  try {
    const report = await store.prune(
      maxBytes,
      context.signal === undefined ? undefined : { signal: context.signal },
    );
    const result: CachePruneResult = { cacheDir: store.cacheDirectory, maxBytes, ...report };
    return {
      command,
      result,
      findings: [],
      humanLines: [
        `Pruned ${store.cacheDirectory} to at most ${formatBytes(maxBytes)}.`,
        `Removed ${countLabel(report.removedActions.length, 'action entry', 'action entries')} and ` +
          `${countLabel(report.removedBlobs.length, 'blob', 'blobs')}; freed ${formatBytes(report.bytesFreed)}; ` +
          `${formatBytes(report.remainingBytes)} remains.`,
      ],
    };
  } catch (error) {
    return errorOutcome(command, error);
  }
}

/**
 * Runs `cutwright cache verify`: re-hashes every blob and re-parses every
 * action entry, reporting clean counts or a `CR-E4502` finding naming
 * the corrupt blobs, corrupt actions and missing blobs it found.
 *
 * @param context - Run context (cwd, workspace, signal).
 * @returns The outcome: the verification report and any damage finding.
 */
export async function cacheVerifyCommand(context: CommandContext): Promise<CommandOutcome> {
  const command = 'cache verify';
  const resolution = resolveWorkspaceDir(context);
  if ('findings' in resolution) {
    return { command, findings: resolution.findings };
  }
  const store = new ContentStore(resolution.workspaceDir);
  try {
    const report = await store.verify(
      context.signal === undefined ? undefined : { signal: context.signal },
    );
    const result: CacheVerifyResult = { cacheDir: store.cacheDirectory, ...report };
    const findings: Finding[] = [];
    if (
      report.corruptBlobs.length > 0 ||
      report.corruptActions.length > 0 ||
      report.missingBlobs.length > 0
    ) {
      // Name the exact blob and corrupt-action files to delete, so the
      // repair needs no knowledge of the shard layout. Actions that
      // refer to a corrupt or missing blob are not listed by key in the
      // report, so the hint names the damaged hashes to search the
      // index folder for instead. Prune cannot do this repair: below
      // its size limit it leaves referenced corrupt blobs and actions
      // pointing at missing blobs in place.
      const filesToDelete = [
        ...report.corruptBlobs.map((sha256) =>
          join(store.cacheDirectory, sha256.slice(0, 2), sha256),
        ),
        ...report.corruptActions.map((key) => join(store.cacheDirectory, 'index', `${key}.json`)),
      ];
      const damagedHashes = [...report.corruptBlobs, ...report.missingBlobs];
      const hintParts = [
        filesToDelete.length > 0 ? `Delete these files: ${filesToDelete.join(', ')}.` : '',
        damagedHashes.length > 0
          ? `Also delete every action file under ${join(store.cacheDirectory, 'index')}/ ` +
            `whose contents name one of these damaged blob hashes: ${damagedHashes.join(', ')}.`
          : '',
        'Then run the command that used them again.',
      ];
      findings.push(
        finding(CACHE_CORRUPT_CODE, {
          message:
            `Cache verification found ${countLabel(report.corruptBlobs.length, 'corrupt blob', 'corrupt blobs')}, ` +
            `${countLabel(report.corruptActions.length, 'corrupt action', 'corrupt actions')} and ` +
            `${countLabel(report.missingBlobs.length, 'missing blob', 'missing blobs')}.`,
          hint: hintParts.filter((part) => part !== '').join(' '),
          location: { file: store.cacheDirectory },
          data: {
            corruptBlobs: report.corruptBlobs,
            corruptActions: report.corruptActions,
            missingBlobs: report.missingBlobs,
          },
        }),
      );
    }
    const counts =
      `${countLabel(report.blobsChecked, 'blob', 'blobs')} and ` +
      countLabel(report.actionsChecked, 'action entry', 'action entries');
    return {
      command,
      result,
      findings,
      humanLines: [
        `Verified ${store.cacheDirectory}: ${counts}, ` +
          (findings.length === 0 ? 'no damage.' : 'damage found.'),
      ],
    };
  } catch (error) {
    return errorOutcome(command, error);
  }
}
