import { createHash } from 'node:crypto';
import { stat, writeFile, rename } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

import { run as runCappedCommand } from '@cutwright/media';

/**
 * Bench cache keying and slice validation (task P8.02): cache
 * files are keyed by source path, slice window and source
 * size/mtime, are written beside their final name and renamed
 * over it only once complete and duration-checked, so a changed
 * window or an interrupted slice never silently reuses stale or
 * truncated media.
 */

/**
 * Environment and signal for cache probe subprocesses.
 */
export interface CacheProbeOptions {
  /** Environment handed to probe subprocesses. */
  env: Readonly<Record<string, string | undefined>>;
  /** Cancellation signal forwarded to probe subprocesses. */
  signal?: AbortSignal | undefined;
}

/**
 * Hashes the cache-key inputs of one source file slice: the
 * resolved source path, its size and modification time, and the
 * slice window. Any source replacement (new size or mtime) or
 * window change yields a different key, so stale media is never
 * reused under a fresh name; the digest is cut to 16 hex chars,
 * ample beside the fixture id and extension in the file name.
 *
 * @param sourcePath - Source media or transcript path.
 * @param startSeconds - Slice start inside the source.
 * @param durationSeconds - Slice length in seconds.
 * @returns The 16-character cache key fragment.
 */
export async function cacheKeyFragment(
  sourcePath: string,
  startSeconds: number,
  durationSeconds: number,
): Promise<string> {
  let sizeAndMtime = 'missing';
  try {
    const sourceStat = await stat(sourcePath);
    sizeAndMtime = `${String(sourceStat.size)}|${String(sourceStat.mtimeMs)}`;
  } catch {
    // A missing source keeps the path+window key; the caller records
    // the missing source separately before any cache use matters.
  }
  return createHash('sha256')
    .update(
      `${resolve(sourcePath)}|${sizeAndMtime}|${String(startSeconds)}|${String(durationSeconds)}`,
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * The cache path of one sliced manifest fixture: fixture id plus
 * the source-and-window key plus the source extension.
 *
 * @param cacheDir - Bench media cache folder.
 * @param fixtureId - Fixture id from `bench/fixtures.yaml`.
 * @param sourcePath - Manifest source media path.
 * @param startSeconds - Slice start inside the source.
 * @param durationSeconds - Slice length in seconds.
 * @returns The keyed cache path.
 */
export async function benchMediaCachePath(
  cacheDir: string,
  fixtureId: string,
  sourcePath: string,
  startSeconds: number,
  durationSeconds: number,
): Promise<string> {
  const key = await cacheKeyFragment(sourcePath, startSeconds, durationSeconds);
  const extension = extname(sourcePath) === '' ? '.mov' : extname(sourcePath);
  return join(cacheDir, `${fixtureId}-${key}${extension}`);
}

/**
 * The cache folder of the synthetic media, keyed by the media
 * script's path, size and mtime: editing `make.sh` builds into a
 * fresh folder instead of reusing the previous script's output.
 *
 * @param cacheDir - Bench media cache folder.
 * @param repoRoot - Repo root holding `tests/fixtures/media/make.sh`.
 * @returns The keyed synthetic cache folder.
 */
export async function syntheticBenchCacheDir(cacheDir: string, repoRoot: string): Promise<string> {
  const scriptPath = join(repoRoot, 'tests', 'fixtures', 'media', 'make.sh');
  const key = await cacheKeyFragment(scriptPath, 0, 0);
  return join(cacheDir, `synthetic-${key}`);
}

/**
 * Probes one media file's container duration in seconds through
 * ffprobe, or returns undefined when the file cannot be probed
 * (not media, missing ffprobe): callers then fall back to a
 * non-empty size check instead of failing on the probe itself.
 *
 * @param filePath - Media file to probe.
 * @param options - Environment and signal for the probe subprocess.
 * @returns The probed duration, when readable.
 */
export async function probeDurationSeconds(
  filePath: string,
  options: CacheProbeOptions,
): Promise<number | undefined> {
  try {
    const result = await runCappedCommand(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
      {
        env: { ...options.env },
        memoryMb: 512,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    const seconds = Number.parseFloat(result.stdout.trim());
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Computes the slice length a fixture should produce: the requested
 * duration, shortened when the source ends sooner. When the source
 * cannot be probed the requested duration stands and is checked
 * only against the slice probe.
 *
 * @param sourcePath - Manifest source media path.
 * @param startSeconds - Slice start inside the source.
 * @param durationSeconds - Requested slice length.
 * @param options - Environment and signal for probing.
 * @returns The expected slice duration in seconds.
 */
export async function expectedSliceDuration(
  sourcePath: string,
  startSeconds: number,
  durationSeconds: number,
  options: CacheProbeOptions,
): Promise<number> {
  const sourceDuration = await probeDurationSeconds(sourcePath, options);
  if (sourceDuration === undefined) {
    return durationSeconds;
  }
  return Math.max(0, Math.min(durationSeconds, sourceDuration - startSeconds));
}

/**
 * Tests whether a sliced file is usable cache content: present,
 * non-empty, and — when ffprobe can read it — within a generous
 * duration band of the expectation (stream-copy slices land on
 * keyframes, so the band allows half under and half plus 5 s over;
 * a truncated slice from an interrupted run falls below it).
 *
 * @param filePath - Sliced file to test.
 * @param expectedSeconds - Expected slice duration.
 * @param options - Environment and signal for probing.
 * @returns True when the file may be reused or kept.
 */
export async function sliceIsUsable(
  filePath: string,
  expectedSeconds: number,
  options: CacheProbeOptions,
): Promise<boolean> {
  try {
    if ((await stat(filePath)).size === 0) {
      return false;
    }
  } catch {
    return false;
  }
  const probed = await probeDurationSeconds(filePath, options);
  if (probed === undefined) {
    return true;
  }
  return (
    probed >= expectedSeconds * 0.5 &&
    probed <= expectedSeconds + Math.max(5, expectedSeconds * 0.5)
  );
}

/**
 * Writes text beside its final path and renames over it, so a
 * reader never sees a half-written cache file (constitution C4).
 *
 * @param finalPath - Finished cache file path.
 * @param text - File content.
 * @returns Resolves once the final file stands complete.
 */
export async function writeTextAtomically(finalPath: string, text: string): Promise<void> {
  const tempPath = `${finalPath}.tmp-${String(process.pid)}`;
  await writeFile(tempPath, text, 'utf8');
  await rename(tempPath, finalPath);
}
