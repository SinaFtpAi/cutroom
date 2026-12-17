import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CutwrightError } from '../../core/src/index.js';
import {
  BoundedSpool,
  SPOOL_MAX_BYTES,
  cleanupDirectories,
  measureDirectoryBytes,
  renderCacheDirs,
} from '../src/cleanup.js';

/**
 * Temp-cache cleanup and spool limits (task P5.09 part c): after
 * each layer the HyperFrames extract cache and project artifacts
 * are removed, and rendered frames stream through a spool bounded
 * at 2 GB with back-pressure. These tests pin the byte accounting,
 * the cleanup report, and the spool refusing work past its cap.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-cleanup-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('measureDirectoryBytes and cleanupDirectories', () => {
  it('measures nested files and reports zero for a missing folder', async () => {
    const root = scratchDir();
    mkdirSync(join(root, 'a', 'b'), { recursive: true });
    writeFileSync(join(root, 'a', 'one.txt'), '12345', 'utf8');
    writeFileSync(join(root, 'a', 'b', 'two.txt'), '123', 'utf8');
    await expect(measureDirectoryBytes(join(root, 'a'))).resolves.toBe(8);
    await expect(measureDirectoryBytes(join(root, 'missing'))).resolves.toBe(0);
  });

  it('removes each existing cache folder and reports the freed bytes', async () => {
    const root = scratchDir();
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'frame.png'), '1234567', 'utf8');
    const report = await cleanupDirectories([cacheDir, join(root, 'missing')]);
    expect(report.results).toEqual([
      { path: cacheDir, existed: true, bytesBefore: 7, removedBytes: 7 },
      { path: join(root, 'missing'), existed: false, bytesBefore: 0, removedBytes: 0 },
    ]);
    expect(report.totalRemovedBytes).toBe(7);
    expect(existsSync(cacheDir)).toBe(false);
    // The spool extract cache and the project artifacts are the two
    // per-layer cache homes the render cleans (never a shared folder).
    expect(renderCacheDirs({ spoolDir: root, projectDir: join(root, 'project') })).toEqual([
      join(root, 'hf-extract-cache'),
      join(root, 'project', '.hyperframes'),
    ]);
  });
});

describe('BoundedSpool', () => {
  it('bounds held bytes at the cap and frees budget on release', async () => {
    const root = scratchDir();
    const spool = new BoundedSpool(join(root, 'spool'), 10);
    await spool.push('frames/a.png', Buffer.from('123456'));
    expect(spool.bytes).toBe(6);
    expect(spool.peakBytes).toBe(6);
    // Back-pressure: the next frame would pass the cap, so the push
    // refuses instead of growing the spool pile past its bound.
    await expect(spool.push('frames/b.png', Buffer.from('12345'))).rejects.toBeInstanceOf(
      CutwrightError,
    );
    await spool.release('frames/a.png');
    expect(spool.bytes).toBe(0);
    expect(spool.peakBytes).toBe(6);
    await spool.push('frames/b.png', Buffer.from('12345'));
    expect(spool.entries().map((entry) => entry.name)).toEqual(['frames/b.png']);
    await spool.clear();
    expect(spool.bytes).toBe(0);
    expect(spool.entries()).toEqual([]);
  });

  it('defaults to the 2 GB spool bound from the task', () => {
    expect(SPOOL_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024);
    const spool = new BoundedSpool(scratchDir());
    expect(spool.maxBytes).toBe(SPOOL_MAX_BYTES);
  });

  it('refuses duplicate names and names escaping the spool folder', async () => {
    const spool = new BoundedSpool(scratchDir(), 100);
    await spool.push('a.png', Buffer.from('x'));
    await expect(spool.push('a.png', Buffer.from('y'))).rejects.toBeInstanceOf(CutwrightError);
    await expect(spool.push('../escape.png', Buffer.from('y'))).rejects.toBeInstanceOf(
      CutwrightError,
    );
    await expect(spool.push('/absolute.png', Buffer.from('y'))).rejects.toBeInstanceOf(
      CutwrightError,
    );
  });
});
