import { describe, expect, it } from 'vitest';

import { ContentStore, cacheKey } from '../src/index.js';

/**
 * Number of blob and action writes each concurrent-writer child performs.
 * Enough iterations to interleave the two children many times over the
 * shared store, while keeping each child run to a couple of seconds.
 */
const WRITES_PER_CHILD = 25;

/**
 * Shared store root passed by the parent test through the environment.
 * Absent in a normal suite run, where this file is skipped entirely.
 */
const childRootDirectory = process.env.CUTWRIGHT_CACHE_CHILD_ROOT;

/** Per-child tag passed by the parent test, so children write distinct keys. */
const childTag = process.env.CUTWRIGHT_CACHE_CHILD_TAG ?? 'child';

/**
 * Whether this process is a writer child spawned by the concurrent-writer
 * test in `cache.test.ts` instead of the normal suite.
 */
const isWriterChild = childRootDirectory !== undefined && childRootDirectory !== '';

describe.skipIf(!isWriterChild)('content store concurrent writer child', () => {
  // The timeout is generous because every action commit takes the
  // workspace cache flock (R5b P1 major 3) and two children contend
  // for it while also paying vitest startup under suite load.
  it('writes blobs and actions into the shared store', { timeout: 60_000 }, async () => {
    const rootDirectory = childRootDirectory ?? '';
    if (rootDirectory === '') {
      throw new Error('writer child requires CUTWRIGHT_CACHE_CHILD_ROOT');
    }
    const store = new ContentStore(rootDirectory);
    for (let iteration = 0; iteration < WRITES_PER_CHILD; iteration += 1) {
      const sharedBlob = await store.putBlob(`shared-blob-${String(iteration % 3)}`);
      const ownBlob = await store.putBlob(`child-${childTag}-blob-${String(iteration)}`);
      const key = cacheKey({
        kind: 'concurrent-writer-child',
        kindVersion: '1',
        params: { child: childTag, iteration },
        inputs: [{ portName: 'data', sha256: sharedBlob.sha256 }],
        tools: { writer: 'cache-child-test' },
      });
      await store.putAction(key, { data: ownBlob.sha256, shared: sharedBlob.sha256 });
      const entry = await store.getAction(key);
      expect(entry?.outputs.data).toBe(ownBlob.sha256);
    }
  });
});
