import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ChunkCache } from '../../src/chunks/cache.js';

/**
 * On-disk chunk cache behaviour (task P8.13, F-97): chunks live under
 * `<cache>/chunks/<profile>/<key>.mp4`, staging files publish by rename,
 * a duplicate commit keeps the stored file, and malformed names never
 * escape the cache directory.
 */

/** Scratch cache directory for this suite. */
let cacheDirectory = '';
/** A well-formed 64 character chunk key. */
const key = createHash('sha256').update('chunk').digest('hex');

beforeAll(() => {
  cacheDirectory = mkdtempSync(join(tmpdir(), 'cutwright-chunk-cache-'));
});

afterAll(() => {
  rmSync(cacheDirectory, { recursive: true, force: true });
});

describe('ChunkCache', () => {
  it('misses before the first encode and hits after a commit', async () => {
    const cache = new ChunkCache(cacheDirectory);
    await cache.prepare('final');
    expect(await cache.lookup('final', key)).toBeNull();

    const stagingPath = cache.stagingPath('final', key);
    writeFileSync(stagingPath, 'chunk bytes');
    const chunkPath = await cache.commit('final', key, stagingPath);
    expect(chunkPath).toBe(cache.pathFor('final', key));
    expect(await cache.lookup('final', key)).toBe(chunkPath);
  });

  it('keeps the stored chunk when a racing encode commits the same key', async () => {
    const cache = new ChunkCache(cacheDirectory);
    await cache.prepare('final');
    const duplicateStaging = cache.stagingPath('final', key);
    writeFileSync(duplicateStaging, 'different bytes, same key');
    expect(await cache.commit('final', key, duplicateStaging)).toBe(cache.pathFor('final', key));
    expect(await cache.lookup('final', key)).not.toBeNull();
  });

  it('treats a directory at the chunk path as a miss', async () => {
    const cache = new ChunkCache(cacheDirectory);
    const directoryKey = createHash('sha256').update('directory').digest('hex');
    mkdirSync(cache.pathFor('final', directoryKey), { recursive: true });
    expect(await cache.lookup('final', directoryKey)).toBeNull();
  });

  it('discards a staging file and tolerates one that is gone', async () => {
    const cache = new ChunkCache(cacheDirectory);
    const stagingPath = cache.stagingPath('final', key);
    await cache.prepare('final');
    writeFileSync(stagingPath, 'failed encode');
    await cache.discard(stagingPath);
    expect(existsSync(stagingPath)).toBe(false);
    await cache.discard(stagingPath);
  });

  it('rejects a profile or key that could escape the cache', () => {
    const cache = new ChunkCache(cacheDirectory);
    expect(() => cache.pathFor('../evil', key)).toThrow(CutwrightError);
    expect(() => cache.pathFor('final', '../evil')).toThrow(CutwrightError);
    expect(() => cache.stagingPath('final', 'short')).toThrow(CutwrightError);
    try {
      cache.pathFor('final', 'short');
    } catch (error) {
      expect((error as CutwrightError).finding.code).toBe('CR-E4504');
    }
  });
});
