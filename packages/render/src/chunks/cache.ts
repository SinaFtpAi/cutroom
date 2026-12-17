import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { invalidCacheKeyError } from './errors.js';

/**
 * On-disk chunk cache (task P8.13, F-97; architecture section 8):
 * closed-GOP chunk files live under
 * `<cache>/chunks/<profile>/<chunk-key>.mp4`. A chunk is immutable
 * because its key hashes every input frame in its range and every
 * encode parameter, so a key that exists is always safe to reuse.
 *
 * Encoders write a uniquely named staging file in the target
 * directory, then rename it into place after ffmpeg succeeds, so a
 * killed encode never leaves a half-written chunk under a cache key
 * (constitution C4).
 */

/** Safe profile directory name: lowercase letters, digits, dash, underscore. */
const PROFILE_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Lowercase hex SHA-256 shape every chunk key must have. */
const CHUNK_KEY_PATTERN = /^[0-9a-f]{64}$/;

/**
 * File cache for render chunks, keyed by {@link chunkCacheKey}.
 */
export class ChunkCache {
  /** Directory holding every profile's chunk directories. */
  readonly chunksDirectory: string;

  /**
   * Opens the chunk cache owned by one workspace cache directory.
   *
   * @param cacheDirectory - The workspace's `.cutwright/cache` directory.
   */
  constructor(cacheDirectory: string) {
    this.chunksDirectory = join(cacheDirectory, 'chunks');
  }

  /**
   * Builds the final path of one chunk without touching disk.
   *
   * @param profile - Render profile id (`draft`, `final`).
   * @param key - Chunk cache key from {@link chunkCacheKey}.
   * @returns `<chunks>/<profile>/<key>.mp4`.
   * @throws {RangeError} When the profile or key is malformed.
   */
  pathFor(profile: string, key: string): string {
    assertProfile(profile);
    assertKey(key);
    return join(this.chunksDirectory, profile, `${key}.mp4`);
  }

  /**
   * Looks up one cached chunk.
   *
   * @param profile - Render profile id.
   * @param key - Chunk cache key.
   * @returns The chunk path when a regular file is cached, else null.
   * @throws {RangeError} When the profile or key is malformed.
   */
  async lookup(profile: string, key: string): Promise<string | null> {
    const chunkPath = this.pathFor(profile, key);
    try {
      const chunkInfo = await stat(chunkPath);
      return chunkInfo.isFile() ? chunkPath : null;
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  /**
   * Returns a unique staging path in the chunk's directory. Encoding
   * into the same directory keeps the final rename atomic.
   *
   * @param profile - Render profile id.
   * @param key - Chunk cache key the staging file will become.
   * @returns A `.tmp-<pid>-<uuid>.mp4` sibling of the final chunk.
   * @throws {RangeError} When the profile or key is malformed.
   */
  stagingPath(profile: string, key: string): string {
    // Validates both arguments and keeps the staging name a sibling of
    // the final chunk, so the commit rename stays on one filesystem.
    this.pathFor(profile, key);
    return join(this.chunksDirectory, profile, `.tmp-${String(process.pid)}-${randomUUID()}.mp4`);
  }

  /**
   * Ensures the chunk's profile directory exists before an encode.
   *
   * @param profile - Render profile id.
   * @throws {CutwrightError} CR-E4504 when the profile is malformed.
   */
  async prepare(profile: string): Promise<void> {
    assertProfile(profile);
    await mkdir(join(this.chunksDirectory, profile), { recursive: true });
  }

  /**
   * Publishes a completed staging file under its chunk key. A chunk
   * that already exists keeps the stored file and drops the staging
   * copy, because identical keys promise identical content.
   *
   * @param profile - Render profile id.
   * @param key - Chunk cache key.
   * @param stagingPath - Completed ffmpeg output in the profile directory.
   * @returns The final chunk path.
   * @throws {RangeError} When the profile or key is malformed.
   */
  async commit(profile: string, key: string, stagingPath: string): Promise<string> {
    const chunkPath = this.pathFor(profile, key);
    if ((await this.lookup(profile, key)) !== null) {
      await rm(stagingPath, { force: true });
      return chunkPath;
    }
    await rename(stagingPath, chunkPath);
    return chunkPath;
  }

  /**
   * Removes a failed encode's staging file, best effort.
   *
   * @param stagingPath - Staging file to remove.
   */
  async discard(stagingPath: string): Promise<void> {
    await rm(stagingPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Validates one profile directory name at the cache boundary.
 *
 * @param profile - Candidate profile id.
 * @throws {RangeError} When the id could escape the chunks directory.
 */
function assertProfile(profile: string): void {
  if (!PROFILE_PATTERN.test(profile)) {
    throw invalidCacheKeyError(
      `Chunk profile must be letters, digits, dash or underscore; got "${profile}".`,
      { profile },
    );
  }
}

/**
 * Validates one chunk key at the cache boundary.
 *
 * @param key - Candidate chunk key.
 * @throws {RangeError} When the key is not a lowercase hex SHA-256.
 */
function assertKey(key: string): void {
  if (!CHUNK_KEY_PATTERN.test(key)) {
    throw invalidCacheKeyError(
      `Chunk key must be a 64 character lowercase hex SHA-256; got "${key}".`,
      { key },
    );
  }
}
