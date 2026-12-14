import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { listBlockPackManifests, loadExtensions, validateTheme } from '@cutroom/core';
import type { StorageBackend } from '@cutroom/core';

import {
  AuthService,
  InMemoryAccountStore,
  InMemoryMediaStore,
  LocalDiskMediaStore,
  LocalDiskStorageBackend,
  S3StorageBackend,
  createLocalAuthExtension,
  createS3StorageExtension,
  localAuthProvider,
  s3StorageFromConfig,
  storageMirror,
} from '../src/index.js';

/**
 * Extension point contract tests for P14.09b to P14.09d: the storage
 * backends (local disk and a local S3-compatible server), the media
 * store mirroring originals through them, the local auth adapter, and
 * every sample extension loaded from its own package through the core
 * loader.
 */

const payload = new TextEncoder().encode('hello cutroom extensions');
const payloadSha256 = createHash('sha256').update(payload).digest('hex');

/**
 * Drains one byte stream into a single buffer.
 *
 * @param source - The byte stream to drain.
 * @returns Every byte it produced.
 */
async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of source) {
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

/**
 * Streams one buffer as a single chunk.
 *
 * @param bytes - The bytes to stream.
 * @returns An async iterable of one chunk.
 */
async function* streamOf(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  await Promise.resolve();
  yield bytes;
}

/**
 * Narrows an optional test value, failing the test with a readable
 * message when the value is absent instead of asserting past it.
 *
 * @param value - The optional value.
 * @returns The value, defined.
 */
function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error('expected a defined value');
  }
  return value;
}

/**
 * Runs the section 19 storage contract against one backend: round trip,
 * missing object, range read, listing, partial upload refusal, delete.
 *
 * @param backend - The backend under contract.
 */
async function expectStorageContract(backend: StorageBackend): Promise<void> {
  expect(await backend.get(payloadSha256)).toBeUndefined();
  expect(await backend.has(payloadSha256)).toBe(false);

  await backend.put(payloadSha256, streamOf(payload), { bytes: payload.length });
  expect(await backend.has(payloadSha256)).toBe(true);
  const roundTrip = await backend.get(payloadSha256);
  expect(roundTrip).toBeDefined();
  expect(await collect(defined(roundTrip))).toEqual(Buffer.from(payload));

  const ranged = await backend.get(payloadSha256, { start: 6, end: 12 });
  expect(await collect(defined(ranged))).toEqual(Buffer.from(payload.subarray(6, 12)));

  const listed: { sha256: string; bytes: number }[] = [];
  for await (const info of backend.list()) {
    listed.push(info);
  }
  expect(listed).toContainEqual({ sha256: payloadSha256, bytes: payload.length });

  // A source that ends early against its promise is a partial upload:
  // it must reject and leave no object behind.
  const partialSha = createHash('sha256').update('promised').digest('hex');
  await expect(
    backend.put(partialSha, streamOf(new TextEncoder().encode('short')), { bytes: 99 }),
  ).rejects.toMatchObject({ finding: { code: 'CR-E9903' } });
  expect(await backend.has(partialSha)).toBe(false);

  // Bytes whose hash disagrees with the promised address are refused too:
  // the size matches the promise here, only the digest does not.
  await expect(
    backend.put(partialSha, streamOf(new TextEncoder().encode('promised!')), { bytes: 9 }),
  ).rejects.toMatchObject({ finding: { code: 'CR-E9903' } });
  expect(await backend.has(partialSha)).toBe(false);

  expect(await backend.delete(payloadSha256)).toBe(true);
  expect(await backend.delete(payloadSha256)).toBe(false);
  expect(await backend.get(payloadSha256)).toBeUndefined();
}

describe('local disk storage backend (P14.09b)', () => {
  it('passes the storage contract', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cutroom-local-storage-'));
    await expectStorageContract(new LocalDiskStorageBackend(root));
  });
});

/**
 * One in-memory object of the stub S3 server below.
 */
interface StubObject {
  bytes: Buffer;
  contentType: string;
}

/**
 * Starts a minimal local S3-compatible server (path style): PUT, GET
 * with Range, HEAD, DELETE and ListObjectsV2 over one bucket, in a Map.
 * It verifies that every request carries an AWS4 signature header, so
 * the test proves the client signs, without needing a real MinIO.
 *
 * @returns The listening server, its base URL and its signed-request count.
 */
async function startStubS3(): Promise<{
  server: Server;
  endpoint: string;
  signedRequests: () => number;
}> {
  const objects = new Map<string, StubObject>();
  let signed = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const authorization = request.headers.authorization ?? '';
    if (!authorization.startsWith('AWS4-HMAC-SHA256 ') || !authorization.includes('Credential=')) {
      response.writeHead(403).end('unsigned');
      return;
    }
    signed += 1;
    const url = new URL(request.url ?? '/', 'http://stub');
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//u, ''));
    if (request.method === 'PUT') {
      const parts: Buffer[] = [];
      request.on('data', (chunk: Buffer) => parts.push(chunk));
      request.on('end', () => {
        objects.set(key, {
          bytes: Buffer.concat(parts),
          contentType: request.headers['content-type'] ?? '',
        });
        response.writeHead(200).end();
      });
      return;
    }
    if (request.method === 'DELETE') {
      response.writeHead(objects.delete(key) ? 204 : 404).end();
      return;
    }
    if (request.method === 'GET' && url.searchParams.has('list-type')) {
      const contents = [...objects.entries()]
        .map(
          ([objectKey, object]) =>
            `<Contents><Key>${objectKey}</Key><Size>${String(object.bytes.length)}</Size></Contents>`,
        )
        .join('');
      response
        .writeHead(200, { 'content-type': 'application/xml' })
        .end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bucket</Name><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
        );
      return;
    }
    const object = objects.get(key);
    if (object === undefined) {
      response.writeHead(404).end();
      return;
    }
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'content-length': String(object.bytes.length) }).end();
      return;
    }
    const range = request.headers.range;
    if (range !== undefined) {
      const match = /^bytes=(\d+)-(\d*)$/u.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end =
        match?.[2] === '' || match?.[2] === undefined ? object.bytes.length - 1 : Number(match[2]);
      response
        .writeHead(206, {
          'content-length': String(end - start + 1),
          'content-range': `bytes ${String(start)}-${String(end)}/${String(object.bytes.length)}`,
        })
        .end(object.bytes.subarray(start, end + 1));
      return;
    }
    response.writeHead(200, { 'content-length': String(object.bytes.length) }).end(object.bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { server, endpoint: `http://127.0.0.1:${String(port)}`, signedRequests: () => signed };
}

describe('S3-compatible storage backend (P14.09b)', () => {
  it('passes the storage contract against a local S3 server and signs requests', async () => {
    const stub = await startStubS3();
    try {
      const backend = new S3StorageBackend({
        endpoint: stub.endpoint,
        bucket: 'bucket',
        region: 'us-east-1',
        accessKeyId: 'test-access-key',
        secretAccessKey: 'test-secret-key',
      });
      await expectStorageContract(backend);
      expect(stub.signedRequests()).toBeGreaterThan(3);
    } finally {
      stub.server.close();
    }
  });

  it('builds the backend from config env names without logging values', async () => {
    const stub = await startStubS3();
    try {
      const backend = s3StorageFromConfig(
        {
          bucket_env: 'TEST_BUCKET',
          endpoint: stub.endpoint,
          access_key_env: 'TEST_AK',
          secret_key_env: 'TEST_SK',
        },
        (name) => ({ TEST_BUCKET: 'bucket', TEST_AK: 'ak', TEST_SK: 'sk' })[name],
      );
      expect(backend.bucket).toBe('bucket');
      await backend.put(payloadSha256, streamOf(payload), { bytes: payload.length });
      expect(await backend.has(payloadSha256)).toBe(true);
    } finally {
      stub.server.close();
    }
  });

  it('registers through the extension shape', async () => {
    const stub = await startStubS3();
    try {
      const extension = createS3StorageExtension({
        endpoint: stub.endpoint,
        bucket: 'bucket',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      });
      expect(extension.name).toBe('@cutroom/storage-s3');
      expect(extension.points).toEqual(['storage']);
      const registry = await loadExtensions([{ package: '@cutroom/storage-s3' }], {
        loadModule: () => Promise.resolve({ extension }),
      });
      expect(registry.get('storage')?.implementation).toBeInstanceOf(S3StorageBackend);
    } finally {
      stub.server.close();
    }
  });
});

describe('media store mirroring through a storage backend (P14.09b)', () => {
  it('mirrors originals into S3 as the media store accepts them', async () => {
    const stub = await startStubS3();
    try {
      const backend = new S3StorageBackend({
        endpoint: stub.endpoint,
        bucket: 'bucket',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      });
      const store = new InMemoryMediaStore({ mirrors: [storageMirror(backend)] });
      const record = await store.putBytes(payload, 'application/octet-stream');
      expect(record.sha256).toBe(payloadSha256);
      const mirrored = await backend.get(payloadSha256);
      expect(await collect(defined(mirrored))).toEqual(Buffer.from(payload));
    } finally {
      stub.server.close();
    }
  });

  it('mirrors originals onto local disk storage from the disk media store', async () => {
    const mediaRoot = await mkdtemp(join(tmpdir(), 'cutroom-media-mirror-'));
    const storageRoot = await mkdtemp(join(tmpdir(), 'cutroom-storage-mirror-'));
    const backend = new LocalDiskStorageBackend(storageRoot);
    const store = new LocalDiskMediaStore(mediaRoot, { mirrors: [storageMirror(backend)] });
    await store.putBytes(payload, 'application/octet-stream');
    expect(await backend.has(payloadSha256)).toBe(true);
  });

  it('surfaces a mirror failure and keeps the primary copy retryable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cutroom-mirror-fail-'));
    const failing = new LocalDiskStorageBackend(join(root, 'no', 'file', 'root'));
    // A backend whose put always rejects stands in for a dead endpoint;
    // every other method delegates to a real local backend.
    const dead: StorageBackend = {
      name: failing.name,
      put: () => Promise.reject(new Error('endpoint down')),
      get: (sha256, options) => failing.get(sha256, options),
      has: (sha256) => failing.has(sha256),
      list: (options) => failing.list(options),
      delete: (sha256) => failing.delete(sha256),
    };
    const store = new InMemoryMediaStore({ mirrors: [storageMirror(dead)] });
    await expect(store.putBytes(payload, 'application/octet-stream')).rejects.toMatchObject({
      finding: { code: 'CR-E9618' },
    });
    expect(await store.get(payloadSha256)).toBeUndefined();
  });
});

describe('local accounts as an auth provider (P14.09c)', () => {
  it('signs in, refuses disabled users and maps roles', async () => {
    const service = new AuthService(new InMemoryAccountStore());
    const ada = await service.createUser({
      name: 'ada',
      displayName: 'Ada',
      password: 'ada-secret-password',
      role: 'approver',
      isAdmin: false,
    });
    const bob = await service.createUser({
      name: 'bob',
      displayName: 'Bob',
      password: 'bob-secret-password',
      role: 'operator',
      isAdmin: false,
    });
    await service.setUserDisabled(bob.id, true);
    const provider = localAuthProvider(service);

    const signedIn = await provider.verify({ name: 'ada', secret: 'ada-secret-password' });
    expect(signedIn).toEqual({
      ok: true,
      identity: {
        externalId: ada.id,
        name: 'ada',
        displayName: 'Ada',
        isAdmin: false,
        disabled: false,
      },
    });
    expect(await provider.verify({ name: 'ada', secret: 'wrong' })).toEqual({
      ok: false,
      reason: 'wrong-secret',
    });
    expect(await provider.verify({ name: 'nobody', secret: 'x' })).toEqual({
      ok: false,
      reason: 'unknown-user',
    });
    expect(await provider.verify({ name: 'bob', secret: 'bob-secret-password' })).toEqual({
      ok: false,
      reason: 'disabled',
    });
    const users = await provider.listUsers();
    expect(users.map((user) => user.name)).toEqual(['ada', 'bob']);
    expect(users.find((user) => user.name === 'bob')?.disabled).toBe(true);
    if (!signedIn.ok) {
      throw new Error('expected sign-in to succeed');
    }
    expect(await provider.rolesFor(signedIn.identity)).toEqual([
      { project: '*', role: 'approver' },
    ]);
  });

  it('registers through the extension shape', () => {
    const service = new AuthService(new InMemoryAccountStore());
    const extension = createLocalAuthExtension(service);
    expect(extension.points).toEqual(['auth']);
    expect(extension.name).toBe('@cutroom/auth-local');
  });
});

/**
 * Loads one sample extension package through the core loader, importing
 * its TypeScript source by file URL. The specifier is computed so the
 * sample stays its own package with only `@cutroom/extension-api` as a
 * dependency; Vitest transforms the source on import.
 *
 * @param segment - The sample folder under `extensions/samples/`.
 * @param config - The extension config block.
 * @param env - Environment reader for secret names.
 * @returns The loaded registry.
 */
async function loadSample(
  segment: string,
  config: Record<string, unknown> = {},
  env: (name: string) => string | undefined = () => undefined,
) {
  return loadExtensions([{ package: segment, config }], {
    env,
    loadModule: (specifier) =>
      import(
        new URL(`../../../extensions/samples/${specifier}/src/index.ts`, import.meta.url).href
      ) as Promise<unknown>,
  });
}

describe('sample extensions load from separate packages (P14.09d)', () => {
  it('sample storage passes the storage contract', async () => {
    const registry = await loadSample('storage-memory');
    const backend = defined(registry.get('storage')?.implementation);
    expect(backend.name).toBe('memory-sample');
    await expectStorageContract(backend);
  });

  it('sample auth signs in, refuses disabled users and maps roles', async () => {
    const registry = await loadSample(
      'auth-static',
      {
        users: [
          {
            name: 'ada',
            displayName: 'Ada',
            secretEnv: 'ADA_SECRET',
            isAdmin: false,
            disabled: false,
            roles: [{ project: 'demo', role: 'approver' }],
          },
          {
            name: 'bob',
            displayName: 'Bob',
            secretEnv: 'BOB_SECRET',
            isAdmin: false,
            disabled: true,
            roles: [],
          },
        ],
      },
      (name) => ({ ADA_SECRET: 'ada-secret', BOB_SECRET: 'bob-secret' })[name],
    );
    const provider = registry.get('auth')?.implementation as {
      verify(credentials: { name: string; secret: string }): Promise<unknown>;
      rolesFor(identity: { externalId: string }): Promise<unknown>;
    };
    const signedIn = (await provider.verify({ name: 'ada', secret: 'ada-secret' })) as {
      ok: boolean;
      identity?: { externalId: string };
    };
    expect(signedIn.ok).toBe(true);
    expect(await provider.verify({ name: 'ada', secret: 'no' })).toEqual({
      ok: false,
      reason: 'wrong-secret',
    });
    expect(await provider.verify({ name: 'bob', secret: 'bob-secret' })).toEqual({
      ok: false,
      reason: 'disabled',
    });
    expect(await provider.rolesFor(signedIn.identity as { externalId: string })).toEqual([
      { project: 'demo', role: 'approver' },
    ]);
  });

  it('sample importer dry run equals the write and a second write is a no-op', async () => {
    const source = await mkdtemp(join(tmpdir(), 'cutroom-import-'));
    await writeFile(join(source, 'reel.format.yaml'), 'name: reel\n');
    await writeFile(join(source, 'story.format.yaml'), 'name: story\n');
    await writeFile(join(source, 'notes.txt'), 'ignored\n');
    const registry = await loadSample('importer-files');
    const importer = defined(registry.get('importer')?.implementation);
    const applied: string[] = [];
    const writer = {
      apply: (action: string, input: unknown) => {
        applied.push(`${action}:${JSON.stringify(input)}`);
        return Promise.resolve({ versionId: `v-${String(applied.length)}` });
      },
    };
    const plan = await importer.scan(source);
    // Keys are the file stems without the .format.yaml suffix.
    expect(plan.rows.map((row) => [row.key, row.action])).toEqual([
      ['reel', 'create'],
      ['story', 'create'],
    ]);
    const first = await importer.write(plan, writer);
    expect(first).toMatchObject({ written: 2, unchanged: 0 });
    expect(applied).toHaveLength(2);

    const secondPlan = await importer.scan(source);
    expect(secondPlan.rows.map((row) => row.action)).toEqual(['unchanged', 'unchanged']);
    const second = await importer.write(secondPlan, writer);
    expect(second).toMatchObject({ written: 0, unchanged: 2 });
    expect(applied).toHaveLength(2);
  });

  it('sample theme passes theme validation', async () => {
    const registry = await loadSample('theme-sample');
    const theme = defined(registry.get('theme')?.implementation);
    expect(validateTheme(theme)).toEqual([]);
  });

  it('sample block pack lists its manifests with compositions', async () => {
    const registry = await loadSample('blocks-sample');
    const pack = registry.get('blocks')?.implementation as { root: string };
    expect(pack.root).toContain('blocks-sample');
    const manifests = await listBlockPackManifests(pack.root);
    expect(manifests.length).toBeGreaterThanOrEqual(1);
    for (const manifest of manifests) {
      expect(manifest.endsWith('block.yaml')).toBe(true);
    }
  });
});
