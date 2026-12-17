import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readStaticFile, resolveStaticRequest, staticContentType } from '../src/static.js';

/**
 * Static serving for the built app (task P10.01): the server sends the
 * app bundle, falls back to `index.html` for client routes, and never
 * serves a file outside the app folder.
 */
describe('staticContentType', () => {
  it('names the common bundle types and defaults to octet-stream', () => {
    expect(staticContentType('/a/b/index.html')).toBe('text/html; charset=utf-8');
    expect(staticContentType('app.js')).toBe('text/javascript; charset=utf-8');
    expect(staticContentType('app.css')).toBe('text/css; charset=utf-8');
    expect(staticContentType('app.svg')).toBe('image/svg+xml');
    expect(staticContentType('data.bin')).toBe('application/octet-stream');
  });
});

describe('resolveStaticRequest and readStaticFile', () => {
  let rootDir = '';

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'cutwright-static-'));
    await writeFile(join(rootDir, 'index.html'), '<h1>Cutwright</h1>');
    await writeFile(join(rootDir, 'app.js'), 'console.log(1)');
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('serves the root and real assets', async () => {
    await expect(resolveStaticRequest(rootDir, '/')).resolves.toMatchObject({
      status: 200,
      contentType: 'text/html; charset=utf-8',
    });
    const served = await readStaticFile(rootDir, '/app.js');
    expect(served.status).toBe(200);
    expect(served.body?.toString('utf8')).toBe('console.log(1)');
  });

  it('falls back to index.html for a client route and 404s a missing asset', async () => {
    await expect(resolveStaticRequest(rootDir, '/inbox')).resolves.toMatchObject({
      status: 200,
    });
    await expect(resolveStaticRequest(rootDir, '/missing.js')).resolves.toEqual({
      status: 404,
    });
  });

  it('rejects traversal outside the app folder', async () => {
    await expect(resolveStaticRequest(rootDir, '/../secret.txt')).resolves.toEqual({
      status: 400,
    });
    await expect(resolveStaticRequest(rootDir, '/%2e%2e/secret.txt')).resolves.toEqual({
      status: 400,
    });
  });

  it('404s when even index.html is missing', async () => {
    const emptyRoot = await mkdtemp(join(tmpdir(), 'cutwright-static-empty-'));
    try {
      await expect(resolveStaticRequest(emptyRoot, '/')).resolves.toEqual({ status: 404 });
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });
});
