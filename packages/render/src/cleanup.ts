import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';

/**
 * Temp-cache cleanup and spool limits (task P5.09 part c):
 * HyperFrames leaves an extract cache and project artifacts
 * behind; the render removes its own per-layer caches after each
 * layer so `/tmp` growth stays bounded, and rendered frames pass
 * through a spool that refuses work past a byte cap
 * (back-pressure) instead of piling up without limit. The spool
 * cap is the task bound: a full reel renders without a frame pile
 * over 2 GB.
 */

/**
 * Default spool bound in bytes: 2 GiB, the largest frame pile a
 * layer render may hold before back-pressure refuses more.
 */
export const SPOOL_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Finding code for an invalid cleanup or spool argument.
 */
const INVALID_ARGUMENT_CODE = 'CR-E6204';

/**
 * Finding code for a spool push past its byte cap.
 */
const SPOOL_LIMIT_CODE = 'CR-E6203';

/**
 * Builds a registered render error.
 *
 * @param code - Registered finding code.
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable detail for the finding.
 * @param cause - Underlying failure, when wrapping one.
 * @returns The error to throw.
 */
function renderFailure(
  code: string,
  message: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = finding(code, { message, data });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Sums the bytes under one folder without following symlinks: a
 * symlink counts its own link size and its target is never
 * walked, so a cache folder pointing outside itself cannot
 * inflate the measure (or aim a later delete outside it).
 *
 * @param dir - Folder to measure.
 * @param signal - Abort signal for the walk.
 * @returns Total file bytes, or 0 when the folder is missing.
 */
export async function measureDirectoryBytes(dir: string, signal?: AbortSignal): Promise<number> {
  let total = 0;
  const walk = async (current: string): Promise<void> => {
    if (signal?.aborted === true) {
      throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else {
        try {
          total += (await lstat(entryPath)).size;
        } catch {
          // A file removed mid-walk by a parallel cleaner counts 0:
          // the measure is a bound for reporting, not an audit.
        }
      }
    }
  };
  await walk(dir);
  return total;
}

/**
 * The outcome for one cache folder of a cleanup pass.
 */
export interface CleanupDirectoryResult {
  /** Folder the pass looked at. */
  path: string;
  /** True when the folder existed when the pass reached it. */
  existed: boolean;
  /** Bytes held before removal (0 when missing). */
  bytesBefore: number;
  /** Bytes the removal freed (0 when missing or failed). */
  removedBytes: number;
  /** Removal failure detail, when this folder could not be removed. */
  error?: string;
}

/**
 * The report of one {@link cleanupDirectories} pass.
 */
export interface CleanupReport {
  /** Per-folder outcomes, in request order. */
  results: CleanupDirectoryResult[];
  /** Total bytes held before the pass. */
  totalBytesBefore: number;
  /** Total bytes freed by the pass. */
  totalRemovedBytes: number;
}

/**
 * Removes each listed cache folder and reports what was freed.
 * One folder's failure never stops the pass: the remaining
 * folders are still cleaned and the failure rides in the report
 * (the caller turns it into a `CR-W6202` warning). Symlinked
 * folders are refused rather than followed, because a cache path
 * must never delete through a link into an unrelated tree.
 *
 * @param paths - Cache folders to remove, owned by this render.
 * @param signal - Abort signal; an abort stops the pass early.
 * @returns The per-folder report.
 */
export async function cleanupDirectories(
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<CleanupReport> {
  const results: CleanupDirectoryResult[] = [];
  let totalBytesBefore = 0;
  let totalRemovedBytes = 0;
  for (const path of paths) {
    if (signal?.aborted === true) {
      throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
    }
    let existed = false;
    try {
      existed = (await lstat(path)).isDirectory();
    } catch {
      existed = false;
    }
    if (!existed) {
      results.push({ path, existed: false, bytesBefore: 0, removedBytes: 0 });
      continue;
    }
    const bytesBefore = await measureDirectoryBytes(path, signal);
    totalBytesBefore += bytesBefore;
    try {
      await rm(path, { recursive: true, force: true });
      totalRemovedBytes += bytesBefore;
      results.push({ path, existed: true, bytesBefore, removedBytes: bytesBefore });
    } catch (error) {
      results.push({
        path,
        existed: true,
        bytesBefore,
        removedBytes: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { results, totalBytesBefore, totalRemovedBytes };
}

/**
 * The per-layer cache folders a render owns and cleans: the
 * HyperFrames extract cache the render itself pointed into the
 * spool (`--frames-cache-dir`), and the project artifacts folder
 * `hyperframes check` writes beside the composition. The shared
 * machine extract cache is deliberately absent: deleting it
 * could remove another worker's live cache mid-render.
 *
 * @param options - Spool and project folders of the render.
 * @returns Cache folders to remove after the layer.
 */
export function renderCacheDirs(options: { spoolDir: string; projectDir: string }): string[] {
  return [join(options.spoolDir, 'hf-extract-cache'), join(options.projectDir, '.hyperframes')];
}

/**
 * One file held by a {@link BoundedSpool}.
 */
export interface SpoolEntry {
  /** Spool-relative POSIX name of the held file. */
  name: string;
  /** Absolute path on disk. */
  path: string;
  /** File size in bytes. */
  bytes: number;
}

/**
 * A bounded on-disk spool for rendered frames (task P5.09 part
 * c): frames are pushed as files under one folder, and a push
 * that would pass the byte cap (`SPOOL_MAX_BYTES` by default)
 * refuses with `CR-E6203` instead of growing the pile —
 * back-pressure the compositor answers by releasing consumed
 * frames. The peak held bytes are tracked so a run can report
 * its spool high-water mark.
 */
export class BoundedSpool {
  /**
   * Absolute spool folder every held file lives under.
   */
  readonly dir: string;
  /**
   * Byte cap refusing pushes past it.
   */
  readonly maxBytes: number;
  /**
   * Held files by spool-relative POSIX name.
   */
  #entries = new Map<string, SpoolEntry>();
  /**
   * Highest held-byte total reached so far.
   */
  #peakBytes = 0;

  /**
   * Creates a spool over one folder.
   *
   * @param dir - Folder held files are written under.
   * @param maxBytes - Byte cap; defaults to {@link SPOOL_MAX_BYTES}.
   * @throws {CutwrightError} `CR-E6204` for a non-positive cap.
   */
  constructor(dir: string, maxBytes: number = SPOOL_MAX_BYTES) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw renderFailure(
        INVALID_ARGUMENT_CODE,
        `Spool byte cap must be a positive whole number; got ${String(maxBytes)}.`,
        { maxBytes },
      );
    }
    this.dir = resolve(dir);
    this.maxBytes = maxBytes;
  }

  /**
   * Bytes currently held by the spool.
   *
   * @returns Held byte total.
   */
  get bytes(): number {
    let total = 0;
    for (const entry of this.#entries.values()) {
      total += entry.bytes;
    }
    return total;
  }

  /**
   * Highest held-byte total reached since construction.
   *
   * @returns Peak held bytes.
   */
  get peakBytes(): number {
    return this.#peakBytes;
  }

  /**
   * Resolves one spool-relative name to its disk path, refusing
   * absolute names and names escaping the spool folder: a spool
   * file must never land outside the folder its cap protects.
   *
   * @param name - Spool-relative POSIX name, such as `frames/a.png`.
   * @returns The absolute disk path.
   * @throws {CutwrightError} `CR-E6204` for an escaping name.
   */
  #resolveName(name: string): string {
    if (name === '' || name.startsWith('/') || name.split('/').includes('..')) {
      throw renderFailure(
        INVALID_ARGUMENT_CODE,
        `Spool entry name '${name}' must stay inside the spool folder.`,
        { name, spoolDir: this.dir },
      );
    }
    const diskPath = join(this.dir, ...name.split('/'));
    if (diskPath !== this.dir && !diskPath.startsWith(`${this.dir}${sep}`)) {
      throw renderFailure(
        INVALID_ARGUMENT_CODE,
        `Spool entry name '${name}' escapes the spool folder.`,
        { name, spoolDir: this.dir },
      );
    }
    return diskPath;
  }

  /**
   * Writes one frame into the spool and accounts its bytes,
   * refusing when the write would pass the cap (back-pressure:
   * release consumed frames first). Writes are atomic per file:
   * bytes land in a unique sibling and rename into place, so a
   * reader never sees a half-written frame.
   *
   * @param name - Spool-relative POSIX name for the frame file.
   * @param data - Frame bytes to hold.
   * @throws {CutwrightError} `CR-E6203` past the cap; `CR-E6204`
   *   for a duplicate or escaping name.
   */
  async push(name: string, data: Buffer): Promise<SpoolEntry> {
    const diskPath = this.#resolveName(name);
    if (this.#entries.has(name)) {
      throw renderFailure(
        INVALID_ARGUMENT_CODE,
        `Spool entry '${name}' is already held; release it before pushing again.`,
        { name, spoolDir: this.dir },
      );
    }
    const projected = this.bytes + data.byteLength;
    if (projected > this.maxBytes) {
      throw renderFailure(
        SPOOL_LIMIT_CODE,
        `Render spool limit exceeded: holding ${String(projected)} bytes over the ${String(this.maxBytes)} byte cap.`,
        {
          name,
          spoolDir: this.dir,
          bytes: this.bytes,
          attemptedBytes: data.byteLength,
          maxBytes: this.maxBytes,
        },
      );
    }
    await mkdir(dirname(diskPath), { recursive: true });
    const tempPath = `${diskPath}.tmp-${randomUUID()}`;
    await writeFile(tempPath, data);
    await rename(tempPath, diskPath);
    const entry: SpoolEntry = { name, path: diskPath, bytes: data.byteLength };
    this.#entries.set(name, entry);
    if (projected > this.#peakBytes) {
      this.#peakBytes = projected;
    }
    return entry;
  }

  /**
   * Frees one held frame: removes its file and its bytes from
   * the accounting, which is how the compositor answers
   * back-pressure once a frame is consumed.
   *
   * @param name - Spool-relative name to release.
   */
  async release(name: string): Promise<void> {
    const entry = this.#entries.get(name);
    if (entry === undefined) {
      return;
    }
    this.#entries.delete(name);
    await rm(entry.path, { force: true });
  }

  /**
   * Releases every held frame, leaving the spool folder empty.
   * The peak high-water mark stands for reporting.
   */
  async clear(): Promise<void> {
    const held = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.all(held.map((entry) => rm(entry.path, { force: true })));
  }

  /**
   * Lists held frames sorted by name: the order a streaming
   * consumer reads them in.
   *
   * @returns Held entries, name-sorted copies.
   */
  entries(): SpoolEntry[] {
    return [...this.#entries.values()]
      .map((entry) => ({ ...entry }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }
}
