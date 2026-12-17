import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';

import type { ResolvedBenchFixture } from '@cutwright/core';
import { run as runCappedCommand } from '@cutwright/media';
import type { BenchFixture, BenchFixturesFile } from '@cutwright/schema';

import { loadManifestFixtureFiles, resolveFixturesRoot } from './fixtures-file.js';
import type { ManifestFixtureFiles } from './fixtures-file.js';

import {
  benchMediaCachePath,
  expectedSliceDuration,
  sliceIsUsable,
  syntheticBenchCacheDir,
} from './cache.js';
import { sliceReferenceTranscript } from './slice-reference.js';

/**
 * Bench fixture materialization (task P8.02): resolves the fixtures
 * root, slices manifest media into the bench cache, and builds the
 * synthetic media. Cache files are keyed and validated in
 * `cache.ts`; reference transcript slicing lives in
 * `slice-reference.ts`.
 */

/**
 * Options for {@link resolveBenchFixtures}.
 */
export interface ResolveFixturesOptions {
  /** Environment read by name (fixtures root, slicing subprocess). */
  env: Readonly<Record<string, string | undefined>>;
  /** Explicit fixtures root, when the caller named one. */
  fixturesRoot?: string | undefined;
  /** Bench media cache folder; the Cutwright cache by default. */
  cacheDir?: string | undefined;
  /** Cancellation signal forwarded to slicing subprocesses. */
  signal?: AbortSignal | undefined;
}

/**
 * Builds the synthetic media into its keyed cache folder through
 * a temp folder renamed over the final name, so an interrupted
 * build never leaves a truncated clip under the final name.
 *
 * @param repoRoot - Repo root (for the synthetic media script).
 * @param syntheticDir - Keyed final cache folder.
 * @param options - Environment and signal for the build subprocess.
 * @returns Resolves once the clip stands complete; throws on failure.
 */
async function buildSyntheticMedia(
  repoRoot: string,
  syntheticDir: string,
  options: ResolveFixturesOptions,
): Promise<void> {
  const tempDir = `${syntheticDir}.tmp-${String(process.pid)}`;
  try {
    await rm(tempDir, { recursive: true, force: true });
    await mkdir(tempDir, { recursive: true });
    await runCappedCommand(
      'bash',
      [join(repoRoot, 'tests', 'fixtures', 'media', 'make.sh'), tempDir],
      {
        env: { ...options.env },
        memoryMb: 2048,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    if (!existsSync(join(tempDir, 'talking-head.mp4'))) {
      throw new Error('synthetic media script produced no talking-head.mp4');
    }
    await rm(syntheticDir, { recursive: true, force: true });
    await rename(tempDir, syntheticDir);
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Resolves one synthetic fixture inside its keyed cache folder.
 *
 * @param repoRoot - Repo root (for the synthetic media script).
 * @param fixture - The synthetic fixture entry.
 * @param base - Resolved fixture fields shared by every outcome.
 * @param cacheDir - Bench media cache folder.
 * @param options - Environment and signal for subprocesses.
 * @returns The resolved fixture, unavailable with a reason on failure.
 */
async function resolveSyntheticFixture(
  repoRoot: string,
  fixture: BenchFixture,
  base: ResolvedBenchFixture,
  cacheDir: string,
  options: ResolveFixturesOptions,
): Promise<ResolvedBenchFixture> {
  const syntheticDir = await syntheticBenchCacheDir(cacheDir, repoRoot);
  const clipPath = join(syntheticDir, 'talking-head.mp4');
  if (!existsSync(clipPath)) {
    try {
      await buildSyntheticMedia(repoRoot, syntheticDir, options);
    } catch (error) {
      return {
        ...base,
        unavailableReason: `could not build synthetic media: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const mattePath =
    fixture.reference_matte === undefined ? undefined : join(syntheticDir, fixture.reference_matte);
  return {
    ...base,
    path: clipPath,
    ...(mattePath === undefined || !existsSync(mattePath) ? {} : { referenceMattePath: mattePath }),
  };
}

/**
 * Slices one manifest fixture into its keyed cache file: a cached
 * slice that fails its duration check is discarded and rebuilt,
 * and a fresh slice lands beside its final name first, renamed
 * over it only once complete. This stays one function past 50
 * lines on purpose: the expected duration, the temp path and the
 * ffmpeg arguments are derived together, and splitting them would
 * only move that wiring into a context bag.
 *
 * @param sourcePath - Manifest source media path.
 * @param fixture - The manifest fixture entry.
 * @param base - Resolved fixture fields shared by every outcome.
 * @param cacheDir - Bench media cache folder.
 * @param options - Environment and signal for subprocesses.
 * @returns The sliced cache path, or the unavailable reason text.
 */
async function sliceManifestFixture(
  sourcePath: string,
  fixture: BenchFixture,
  cacheDir: string,
  options: ResolveFixturesOptions,
): Promise<{ slicedPath: string } | { unavailableReason: string }> {
  const startSeconds = fixture.start_s ?? 0;
  const slicedPath = await benchMediaCachePath(
    cacheDir,
    fixture.id,
    sourcePath,
    startSeconds,
    fixture.duration_s,
  );
  const expectedSeconds = await expectedSliceDuration(
    sourcePath,
    startSeconds,
    fixture.duration_s,
    options,
  );
  if (existsSync(slicedPath) && !(await sliceIsUsable(slicedPath, expectedSeconds, options))) {
    await rm(slicedPath, { force: true });
  }
  if (!existsSync(slicedPath)) {
    // The temp name keeps the container extension: ffmpeg infers the
    // output format from it and refuses an unknown suffix outright.
    const tempPath = `${slicedPath.slice(0, slicedPath.length - extname(slicedPath).length)}.tmp-${String(process.pid)}${extname(slicedPath)}`;
    try {
      await mkdir(cacheDir, { recursive: true });
      await runCappedCommand(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-threads',
          '2',
          '-ss',
          String(startSeconds),
          '-i',
          sourcePath,
          '-t',
          String(fixture.duration_s),
          '-c',
          'copy',
          tempPath,
        ],
        {
          env: { ...options.env },
          memoryMb: 2048,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      if (!(await sliceIsUsable(tempPath, expectedSeconds, options))) {
        throw new Error('sliced fixture media failed its duration check');
      }
      await rename(tempPath, slicedPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      return {
        unavailableReason: `could not slice fixture with ffmpeg: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return { slicedPath };
}

/**
 * Finds the first manifest path whose file name equals the named
 * file. Manifest paths are written with forward slashes, so the
 * file name is the last slash-separated segment.
 *
 * @param relativePaths - Manifest paths under the fixtures root.
 * @param fileName - File name to find, such as source.mov.
 * @returns The matching relative path, or undefined when absent.
 */
function findManifestFile(relativePaths: readonly string[], fileName: string): string | undefined {
  return relativePaths.find((relativePath) => relativePath.split('/').pop() === fileName);
}

/**
 * Resolves the fixtures-root-relative media path of a manifest
 * fixture that names its media by manifest file name (task P14.08):
 * the named file is looked up among the footage paths the manifest
 * records for its fixture.
 *
 * @param fixture - The manifest fixture entry.
 * @param manifestFiles - Recorded files of its manifest fixture.
 * @returns The relative media path, or the unavailable reason text
 *   when the manifest entry or the named file is not recorded.
 */
function manifestFootagePath(
  fixture: BenchFixture,
  manifestFiles: ManifestFixtureFiles | undefined,
): string | { unavailableReason: string } {
  // The reason variant rides back through the same return so the
  // caller records one unavailable fixture instead of throwing.
  if (fixture.manifest_file === undefined) {
    return { unavailableReason: 'manifest fixture needs path or manifest_file' };
  }
  if (manifestFiles === undefined) {
    return {
      unavailableReason: `manifest fixture ${fixture.manifest_fixture ?? ''} not found in fixtures.manifest.yaml`,
    };
  }
  const relativePath = findManifestFile(manifestFiles.footage, fixture.manifest_file);
  if (relativePath === undefined) {
    return {
      unavailableReason: `manifest fixture ${fixture.manifest_fixture ?? ''} has no footage file ${fixture.manifest_file}`,
    };
  }
  return relativePath;
}

/**
 * Materializes one bench fixture; see {@link resolveBenchFixtures}.
 *
 * @param repoRoot - Repo root (for the synthetic media script).
 * @param fixture - One fixture entry of `bench/fixtures.yaml`.
 * @param fixturesRoot - Resolved fixtures root, when known.
 * @param cacheDir - Bench media cache folder.
 * @param options - Environment and signal for subprocesses.
 * @returns The resolved fixture, unavailable with a reason on failure.
 */
async function resolveOneFixture(
  repoRoot: string,
  fixture: BenchFixture,
  fixturesRoot: string | undefined,
  cacheDir: string,
  options: ResolveFixturesOptions,
): Promise<ResolvedBenchFixture> {
  const base: ResolvedBenchFixture = {
    id: fixture.id,
    durationSeconds: fixture.duration_s,
    ...(fixture.applicable_nodes === undefined
      ? {}
      : { applicableNodes: [...fixture.applicable_nodes] }),
  };
  if (fixture.kind === 'synthetic') {
    return resolveSyntheticFixture(repoRoot, fixture, base, cacheDir, options);
  }
  if (fixturesRoot === undefined) {
    return {
      ...base,
      unavailableReason:
        'fixtures root is not known (set CUTWRIGHT_FIXTURES or fixtures_root_default)',
    };
  }
  // A manifest fixture names its media by path, or by file name
  // looked up in fixtures.manifest.yaml (task P14.08), so the shipped
  // bench list carries no private fixture paths. The manifest entry
  // loads once here and serves both the media and transcript lookups.
  const manifestFiles =
    fixture.manifest_fixture === undefined
      ? undefined
      : await loadManifestFixtureFiles(repoRoot, options.env, fixture.manifest_fixture);
  const mediaPathOutcome = fixture.path ?? manifestFootagePath(fixture, manifestFiles);
  if (typeof mediaPathOutcome !== 'string') {
    return { ...base, unavailableReason: mediaPathOutcome.unavailableReason };
  }
  const sourcePath = join(fixturesRoot, mediaPathOutcome);
  if (!existsSync(sourcePath)) {
    return { ...base, unavailableReason: `source media missing at ${sourcePath}` };
  }
  const sliced = await sliceManifestFixture(sourcePath, fixture, cacheDir, options);
  if ('unavailableReason' in sliced) {
    return { ...base, unavailableReason: sliced.unavailableReason };
  }
  // An explicitly named manifest transcript must resolve: silently
  // dropping it to undefined would disable transcript/align scoring and
  // let a typo look like a clean bench run.
  const manifestTranscriptRelativePath =
    fixture.manifest_transcript_file === undefined
      ? undefined
      : findManifestFile(manifestFiles?.transcripts ?? [], fixture.manifest_transcript_file);
  if (
    fixture.manifest_transcript_file !== undefined &&
    manifestTranscriptRelativePath === undefined
  ) {
    return {
      ...base,
      unavailableReason: `manifest fixture ${fixture.manifest_fixture ?? ''} has no transcript file ${fixture.manifest_transcript_file}`,
    };
  }
  const referenceRelativePath = fixture.reference_transcript ?? manifestTranscriptRelativePath;
  const referenceTranscriptPath =
    referenceRelativePath === undefined
      ? undefined
      : await sliceReferenceTranscript(
          join(fixturesRoot, referenceRelativePath),
          fixture.start_s ?? 0,
          fixture.duration_s,
          cacheDir,
          fixture.id,
        );
  return {
    ...base,
    path: sliced.slicedPath,
    ...(referenceTranscriptPath === undefined ? {} : { referenceTranscriptPath }),
  };
}

/**
 * Materializes the fixtures of `bench/fixtures.yaml` into the bench
 * cache: manifest fixtures are sliced with ffmpeg stream copy
 * (`-threads 2`, the 4K decode rule) once and reused, synthetic
 * fixtures come from `tests/fixtures/media/make.sh`. A missing
 * source or a failed slice records an unavailable reason on the
 * fixture instead of failing the bench.
 *
 * @param repoRoot - Repo root holding `tests/fixtures/media/make.sh`.
 * @param fixturesFile - Parsed bench fixtures file.
 * @param options - Environment, roots and cache folder.
 * @returns Resolved fixtures in file order, media paths attached.
 */
export async function resolveBenchFixtures(
  repoRoot: string,
  fixturesFile: BenchFixturesFile,
  options: ResolveFixturesOptions,
): Promise<ResolvedBenchFixture[]> {
  const cacheDir = options.cacheDir ?? join(homedir(), '.cache', 'cutwright', 'bench');
  const fixturesRoot = await resolveFixturesRoot(repoRoot, options.env, options.fixturesRoot);
  const resolved: ResolvedBenchFixture[] = [];
  for (const fixture of fixturesFile.fixtures) {
    resolved.push(await resolveOneFixture(repoRoot, fixture, fixturesRoot, cacheDir, options));
  }
  return resolved;
}
