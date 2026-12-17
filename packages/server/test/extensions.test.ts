import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { listBlockPackManifests, loadExtensions, validateTheme } from '@cutwright/core';
import type { AgentJob, StorageBackend } from '@cutwright/core';

import { discoverBlocks, lintBlock } from '../../graphics/src/index.js';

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
  signS3Request,
  storageMirror,
} from '../src/index.js';

/**
 * Extension point contract tests for P14.09b to P14.09d: the storage
 * backends (local disk and a local S3-compatible server), the media
 * store mirroring originals through them, the local auth adapter, and
 * every sample extension loaded from its own package through the core
 * loader.
 */

const payload = new TextEncoder().encode('hello cutwright extensions');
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

  // An explicit empty range is an empty stream, never an invalid
  // Range request: real S3 refuses `bytes=5-4` and `bytes=0--1` with
  // 416, so a backend must answer locally. The empty object pins the
  // second shape (start 0, end 0 on a zero-byte object).
  const emptyRange = await backend.get(payloadSha256, { start: 5, end: 5 });
  expect(await collect(defined(emptyRange))).toEqual(Buffer.alloc(0));

  const emptyBytes = new Uint8Array();
  const emptySha256 = createHash('sha256').update(emptyBytes).digest('hex');
  await backend.put(emptySha256, streamOf(emptyBytes), { bytes: 0 });
  expect(await backend.has(emptySha256)).toBe(true);
  expect(await collect(defined(await backend.get(emptySha256)))).toEqual(Buffer.alloc(0));
  expect(await collect(defined(await backend.get(emptySha256, { start: 0, end: 0 })))).toEqual(
    Buffer.alloc(0),
  );
  expect(await backend.delete(emptySha256)).toBe(true);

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
    const root = await mkdtemp(join(tmpdir(), 'cutwright-local-storage-'));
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
 * Recomputes the expected SigV4 signature of one received request with
 * code written from the AWS signing specification, independent of
 * `s3-sign.ts`, and compares it with the signature the client sent.
 * A wrong canonical request (header sorting, query encoding, scope)
 * fails here even though it is self-consistent in the client.
 *
 * @param request - The received HTTP request, headers included.
 * @param url - The parsed request URL.
 * @param body - The request body bytes (empty for bodyless methods).
 * @param secretAccessKey - The stub's secret for this bucket.
 * @returns True when the recomputed signature matches the sent one.
 */
function stubSignatureValid(
  request: IncomingMessage,
  url: URL,
  body: Buffer,
  secretAccessKey: string,
): boolean {
  const authorization = request.headers.authorization ?? '';
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/u.exec(
      authorization,
    );
  if (match === null) {
    return false;
  }
  const [, credential = '', signedHeaderList = '', sentSignature = ''] = match;
  const [accessKeyId, dateStamp, region, service] = credential.split('/');
  if (
    accessKeyId === undefined ||
    accessKeyId === '' ||
    dateStamp === undefined ||
    region === undefined ||
    service !== 's3'
  ) {
    return false;
  }
  const signedHeaderNames = signedHeaderList.split(';');
  const canonicalHeaderLines: string[] = [];
  for (const name of signedHeaderNames) {
    const raw = request.headers[name];
    if (raw === undefined) {
      return false;
    }
    const value = Array.isArray(raw) ? raw.join(', ') : raw;
    canonicalHeaderLines.push(`${name}:${value.trim()}\n`);
  }
  const canonicalHeaders = canonicalHeaderLines.join('');
  const payloadSha256 = request.headers['x-amz-content-sha256'] ?? '';
  // The signed payload digest must also match the bytes that arrived:
  // a client signing a stale digest over a fresh body is refused.
  if (createHash('sha256').update(body).digest('hex') !== payloadSha256) {
    return false;
  }
  const canonicalUri = url.pathname
    .split('/')
    .map((segment) => encodeURIComponent(decodeURIComponent(segment)))
    .join('/');
  const canonicalQuery = [...url.searchParams.entries()]
    .sort(([leftName, leftValue], [rightName, rightValue]) =>
      leftName === rightName
        ? leftValue.localeCompare(rightValue)
        : leftName.localeCompare(rightName),
    )
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&');
  const canonicalRequest = [
    request.method ?? '',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaderNames.join(';'),
    payloadSha256,
  ].join('\n');
  const amzDate = request.headers['x-amz-date'] ?? '';
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const hmac = (key: Uint8Array | string, data: string): Buffer =>
    createHmac('sha256', key).update(data).digest();
  const kSigning = hmac(
    hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), 's3'),
    'aws4_request',
  );
  const expected = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  const sentBytes = Buffer.from(sentSignature, 'hex');
  return expectedBytes.length === sentBytes.length && timingSafeEqual(expectedBytes, sentBytes);
}

/**
 * Starts a minimal local S3-compatible server (path style): PUT, GET
 * with Range, HEAD, DELETE and ListObjectsV2 over one bucket, in a Map.
 * Every request's SigV4 signature is recomputed and verified (see
 * {@link stubSignatureValid}); DELETE mirrors real S3 by answering 204
 * for missing keys too, and an invalid Range answers 416.
 *
 * @param secretAccessKey - The bucket secret the stub verifies against.
 * @returns The listening server, its base URL and its verified-request count.
 */
async function startStubS3(secretAccessKey: string): Promise<{
  server: Server;
  endpoint: string;
  signedRequests: () => number;
}> {
  const objects = new Map<string, StubObject>();
  let signed = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const parts: Buffer[] = [];
    request.on('data', (chunk: Buffer) => parts.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(parts);
      const url = new URL(request.url ?? '/', 'http://stub');
      if (!stubSignatureValid(request, url, body, secretAccessKey)) {
        response.writeHead(403).end('bad signature');
        return;
      }
      signed += 1;
      handleStubRequest(request, response, url, body, objects);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { server, endpoint: `http://127.0.0.1:${String(port)}`, signedRequests: () => signed };
}

/**
 * Handles one signature-verified stub request.
 *
 * @param request - The received HTTP request.
 * @param response - The response to write.
 * @param url - The parsed request URL.
 * @param body - The request body bytes.
 * @param objects - The stub bucket's objects by key.
 */
function handleStubRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  body: Buffer,
  objects: Map<string, StubObject>,
): void {
  const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//u, ''));
  if (request.method === 'PUT') {
    objects.set(key, {
      bytes: body,
      contentType: request.headers['content-type'] ?? '',
    });
    response.writeHead(200).end();
    return;
  }
  if (request.method === 'DELETE') {
    // Real S3 answers 204 whether or not the key existed; the
    // client must HEAD first to learn existence (contract `false`).
    objects.delete(key);
    response.writeHead(204).end();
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
    if (match === null || end < start) {
      // Real S3 refuses an unsatisfiable Range (`bytes=5-4`,
      // `bytes=0--1`) with 416 instead of inventing empty bytes.
      response.writeHead(416).end();
      return;
    }
    response
      .writeHead(206, {
        'content-length': String(end - start + 1),
        'content-range': `bytes ${String(start)}-${String(end)}/${String(object.bytes.length)}`,
      })
      .end(object.bytes.subarray(start, end + 1));
    return;
  }
  response.writeHead(200, { 'content-length': String(object.bytes.length) }).end(object.bytes);
}

describe('S3 SigV4 signing known answer (P14.09b regression)', () => {
  it('matches a signature computed independently from the AWS specification', () => {
    // Fixed time and credentials from the AWS documentation examples.
    // The expected signature was computed by a separate SigV4
    // implementation written from the canonical-request rules, so a
    // wrong canonical request in `s3-sign.ts` fails here even when it
    // is self-consistent.
    const signed = signS3Request({
      endpoint: 'http://127.0.0.1:9000',
      bucket: 'bucket',
      key: 'abc',
      method: 'GET',
      payloadSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      extraHeaders: { range: 'bytes=2-5' },
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      now: new Date('2015-08-30T12:36:00Z'),
    });
    expect(signed.url).toBe('http://127.0.0.1:9000/bucket/abc');
    expect(signed.headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=8a7f7fdd0c2f50f6c6ba485370aad40b068fe61f8abc1204d4233c71960925f1',
    );
  });
});

describe('S3-compatible storage backend (P14.09b)', () => {
  it('passes the storage contract against a local S3 server and signs requests', async () => {
    const stub = await startStubS3('test-secret-key');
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
    const stub = await startStubS3('sk');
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
    const stub = await startStubS3('sk');
    try {
      const extension = createS3StorageExtension({
        endpoint: stub.endpoint,
        bucket: 'bucket',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
      });
      expect(extension.name).toBe('@cutwright/storage-s3');
      expect(extension.points).toEqual(['storage']);
      const registry = await loadExtensions([{ package: '@cutwright/storage-s3' }], {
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
    const stub = await startStubS3('sk');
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
    const mediaRoot = await mkdtemp(join(tmpdir(), 'cutwright-media-mirror-'));
    const storageRoot = await mkdtemp(join(tmpdir(), 'cutwright-storage-mirror-'));
    const backend = new LocalDiskStorageBackend(storageRoot);
    const store = new LocalDiskMediaStore(mediaRoot, { mirrors: [storageMirror(backend)] });
    await store.putBytes(payload, 'application/octet-stream');
    expect(await backend.has(payloadSha256)).toBe(true);
  });

  it('surfaces a mirror failure and keeps the primary copy retryable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cutwright-mirror-fail-'));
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
    expect(extension.name).toBe('@cutwright/auth-local');
  });
});

/**
 * Loads one sample extension package through the core loader by its
 * folder path, so the real resolution (`resolveExtensionSpecifier`)
 * reads the sample's `package.json` `exports` entry and imports
 * through it: a broken package entry fails these tests instead of
 * being bypassed by a direct source import. Vitest transforms the
 * TypeScript source on import and aliases `@cutwright/extension-api`
 * (see `vitest.config.ts`), so the sample stays its own package with
 * only that one dependency.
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
  const folder = fileURLToPath(new URL(`../../../extensions/samples/${segment}`, import.meta.url));
  return loadExtensions([{ package: folder, config }], { env });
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
    const source = await mkdtemp(join(tmpdir(), 'cutwright-import-'));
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

  it('sample block pack lints clean block by block through the graphics registry', async () => {
    const registry = await loadSample('blocks-sample');
    const pack = registry.get('blocks')?.implementation as { root: string };
    expect(pack.root).toContain('blocks-sample');
    const manifests = await listBlockPackManifests(pack.root);
    expect(manifests.length).toBeGreaterThanOrEqual(1);
    for (const manifest of manifests) {
      expect(manifest.endsWith('block.yaml')).toBe(true);
    }
    // The section 19 blocks contract beyond listing: discover the pack
    // through the graphics registry loader and lint every block, so a
    // broken manifest or composition fails here. Golden stills are
    // deferred by the ruling recorded in `docs/extensions.md` (the
    // render pipeline owns them, P5.11); lint is the sample contract.
    const discovered = discoverBlocks({ workspaceBlocksDir: pack.root }, {});
    expect(discovered.findings).toEqual([]);
    expect(discovered.blocks.map((block) => block.name).sort()).toEqual([
      'sample/goodbye-card',
      'sample/hello-card',
    ]);
    for (const block of discovered.blocks) {
      expect(await lintBlock(block)).toEqual([]);
    }
  });

  it('sample agent fake passes the section 14 contract', async () => {
    const registry = await loadSample('agent-fake', {
      script: {
        outcome: 'changed',
        summary: 'Trimmed the opening.',
        changedFiles: ['edit.yaml'],
        tokensIn: 120,
        tokensOut: 40,
        reportEvents: [{ kind: 'slow', text: 'Export was slow.' }],
      },
    });
    const adapter = defined(registry.get('agent')?.implementation);
    expect(adapter.name).toBe('fake');
    expect(await adapter.available()).toEqual({ ok: true });
    expect(await adapter.usage('main')).toEqual([]);

    const job: AgentJob = {
      id: 'job-1',
      role: 'station',
      station: 'rough-cut',
      sandboxDir: '/tmp/cutwright-agent-fake-sandbox',
      bundle: {
        skill: 'skill.md',
        playbook: 'playbook.md',
        preset: 'preset.yaml',
        examples: [],
        notes: [],
        stills: [],
        findings: [],
      },
      mcp: { command: 'cutwright', args: ['mcp', '--scope', 'rough-cut'] },
      model: 'fake/model',
      account: 'main',
      maxSeconds: 120,
    };
    const result = await adapter.run(job, new AbortController().signal);
    expect(result).toEqual({
      outcome: 'changed',
      changedFiles: ['edit.yaml'],
      summary: 'Trimmed the opening.',
      tokensIn: 120,
      tokensOut: 40,
      reportEvents: [{ kind: 'slow', text: 'Export was slow.' }],
    });

    // A job whose signal already aborted refuses to run.
    const aborted = new AbortController();
    aborted.abort(new Error('job timed out'));
    await expect(adapter.run(job, aborted.signal)).rejects.toThrow('job timed out');
  });
});
