import { createHash } from 'node:crypto';

import { CutwrightError, STORAGE_OPERATION_CODE, finding } from '@cutwright/core';
import type {
  CutwrightExtension,
  StorageBackend,
  StorageGetOptions,
  StorageObjectInfo,
  StoragePutOptions,
} from '@cutwright/core';

import { isSha256Hex } from '../media/store.js';
import { parseS3ListPage, sha256HexDigest, signS3Request } from './s3-sign.js';
import { assertGetRange, assertObjectHash, storageOperationFailed } from './storage-local.js';

/**
 * The generic S3-compatible storage backend (`plan/architecture.md`
 * section 19, D-43, P14.09b): content-addressed objects in any
 * S3-compatible bucket (AWS S3, MinIO, Garage, a hosted equivalent),
 * addressed path-style and signed with SigV4 (see `s3-sign.ts`).
 *
 * `put` buffers the object while hashing it, because SigV4 signs the
 * payload hash up front; a part-upload variant is a later widening.
 * Every failure surfaces as `CR-E9903` naming the operation and hash,
 * never the credentials.
 */

/**
 * Options for {@link S3StorageBackend}. Credentials arrive as values
 * because the host resolved them from the env names in config; the
 * backend never reads `process.env` itself.
 */
export interface S3StorageOptions {
  /** Base URL of the S3 endpoint, for example `https://s3.example.com`. */
  endpoint: string;
  /** Bucket holding the objects. */
  bucket: string;
  /** Region for the signature scope; `us-east-1` works on most stores. */
  region?: string;
  /** Access key id value (resolved by the host from its env name). */
  accessKeyId: string;
  /** Secret access key value (resolved by the host from its env name). */
  secretAccessKey: string;
  /** Fetch implementation; tests inject the global one against a stub. */
  fetchFn?: typeof fetch;
  /** Clock for signature timestamps; injectable for deterministic tests. */
  now?: () => Date;
}

/**
 * One S3-compatible object store backend.
 */
export class S3StorageBackend implements StorageBackend {
  /** Backend name for logs and the health page. */
  readonly name = 's3';

  /** Bucket holding the objects (public so hosts can report it). */
  readonly bucket: string;

  /** The constructor options, credentials included (never logged). */
  readonly #options: Required<Omit<S3StorageOptions, 'fetchFn'>> & {
    fetchFn: typeof fetch;
  };

  /**
   * @param options - Endpoint, bucket, region and credentials.
   */
  constructor(options: S3StorageOptions) {
    this.bucket = options.bucket;
    this.#options = {
      endpoint: options.endpoint,
      bucket: options.bucket,
      region: options.region ?? 'us-east-1',
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      fetchFn: options.fetchFn ?? fetch,
      now: options.now ?? ((): Date => new Date()),
    };
  }

  /**
   * Sends one signed request and maps transport failures to `CR-E9903`.
   *
   * @param operation - The storage operation, for errors.
   * @param sha256 - The object hash, when the operation has one.
   * @param request - The signed URL, method, headers and body.
   * @returns The fetch response.
   * @throws {CutwrightError} `CR-E9903` when the request cannot be sent.
   */
  async #send(
    operation: string,
    sha256: string | undefined,
    request: { url: string; headers: Record<string, string>; method: string; body?: Uint8Array },
  ): Promise<Response> {
    try {
      return await this.#options.fetchFn(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
      });
    } catch (error) {
      throw storageOperationFailed(operation, sha256, error);
    }
  }

  /**
   * Signs one request for this backend's bucket.
   *
   * @param method - The HTTP method.
   * @param key - The object key, when the operation has one.
   * @param payloadSha256 - Digest of the request payload.
   * @param extra - Query string and extra headers to sign.
   * @returns The signed URL and headers.
   */
  #sign(
    method: string,
    key: string | undefined,
    payloadSha256: string,
    extra: { query?: string; headers?: Record<string, string> } = {},
  ): { url: string; headers: Record<string, string> } {
    return signS3Request({
      endpoint: this.#options.endpoint,
      bucket: this.#options.bucket,
      ...(key === undefined ? {} : { key }),
      method,
      ...(extra.query === undefined ? {} : { query: extra.query }),
      payloadSha256,
      ...(extra.headers === undefined ? {} : { extraHeaders: extra.headers }),
      accessKeyId: this.#options.accessKeyId,
      secretAccessKey: this.#options.secretAccessKey,
      region: this.#options.region,
      now: this.#options.now(),
    });
  }

  /**
   * Fails when a response status is not one of the accepted ones.
   *
   * @param operation - The storage operation, for errors.
   * @param sha256 - The object hash, when there is one.
   * @param response - The fetch response.
   * @param accepted - Accepted HTTP statuses.
   * @throws {CutwrightError} `CR-E9903` naming the status.
   */
  #assertStatus(
    operation: string,
    sha256: string | undefined,
    response: Response,
    accepted: readonly number[],
  ): void {
    if (!accepted.includes(response.status)) {
      throw new CutwrightError(
        finding(STORAGE_OPERATION_CODE, {
          message: `Storage ${operation} was refused with HTTP ${String(response.status)}${sha256 === undefined ? '' : ` for object ${sha256}`}.`,
          hint: 'Check the bucket, endpoint and credentials in the S3 config, then retry.',
          data: { operation, status: response.status, ...(sha256 === undefined ? {} : { sha256 }) },
        }),
      );
    }
  }

  /**
   * Stores one object after verifying size and digest; skips the
   * upload when the object is already there with the right size.
   *
   * @param sha256 - The object's SHA-256 hex digest (its only name).
   * @param source - The object bytes as a stream.
   * @param options - Exact byte count and abort signal.
   * @throws {CutwrightError} `CR-E9903` on mismatch, abort or HTTP failure.
   */
  async put(
    sha256: string,
    source: AsyncIterable<Uint8Array>,
    options: StoragePutOptions,
  ): Promise<void> {
    assertObjectHash(sha256, 'put');
    // The source is always drained and verified first (below), so a
    // wrong-bytes caller cannot silently pass against a stored object.
    const hash = createHash('sha256');
    const parts: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of source) {
        if (options.signal?.aborted === true) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error('storage put aborted');
        }
        const buffer = Buffer.from(chunk);
        hash.update(buffer);
        parts.push(buffer);
        bytes += buffer.length;
      }
    } catch (error) {
      throw storageOperationFailed('put', sha256, error);
    }
    if (bytes !== options.bytes || hash.digest('hex') !== sha256) {
      throw new CutwrightError(
        finding(STORAGE_OPERATION_CODE, {
          message: `Storage put for ${sha256} got ${String(bytes)} bytes with a different digest than promised.`,
          hint: 'Send the exact object bytes whose SHA-256 is the object name, with their exact byte count.',
          data: { sha256, promisedBytes: options.bytes, actualBytes: bytes },
        }),
      );
    }
    if (await this.has(sha256).catch(() => false)) {
      return;
    }
    const body = Buffer.concat(parts);
    const signed = this.#sign('PUT', sha256, sha256HexDigest(body), {
      headers: { 'content-type': 'application/octet-stream' },
    });
    const response = await this.#send('put', sha256, {
      ...signed,
      method: 'PUT',
      body,
    });
    this.#assertStatus('put', sha256, response, [200, 204]);
  }

  /**
   * Reads one object, or one half-open range of it through the
   * store's Range support.
   *
   * @param sha256 - The object hash.
   * @param options - Optional range and abort signal.
   * @returns The byte stream, or undefined when the object is absent.
   * @throws {CutwrightError} `CR-E9903` for a bad range or HTTP failure.
   */
  async get(
    sha256: string,
    options: StorageGetOptions = {},
  ): Promise<AsyncIterable<Uint8Array> | undefined> {
    assertObjectHash(sha256, 'get');
    const head = this.#sign('HEAD', sha256, sha256HexDigest(new Uint8Array()));
    const headResponse = await this.#send('get', sha256, { ...head, method: 'HEAD' });
    if (headResponse.status === 404) {
      return undefined;
    }
    this.#assertStatus('get', sha256, headResponse, [200]);
    const bytes = Number(headResponse.headers.get('content-length') ?? '0');
    const start = options.start ?? 0;
    const endExclusive = options.end ?? bytes;
    assertGetRange(start, endExclusive, bytes, sha256);
    if (endExclusive === start) {
      // An empty range needs no request: `bytes=5-4` (or `bytes=0--1`
      // on an empty object) is an invalid Range header real servers
      // refuse with 416, while the local backend answers an empty
      // stream. Match it without issuing a GET.
      const empty = async function* emptyBytes(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
      };
      return empty();
    }
    const extraHeaders: Record<string, string> = {};
    if (options.start !== undefined || options.end !== undefined) {
      extraHeaders.range = `bytes=${String(start)}-${String(endExclusive - 1)}`;
    }
    const signed = this.#sign('GET', sha256, sha256HexDigest(new Uint8Array()), {
      headers: extraHeaders,
    });
    const response = await this.#send('get', sha256, { ...signed, method: 'GET' });
    this.#assertStatus('get', sha256, response, [200, 206]);
    const body = response.body;
    if (body === null) {
      const empty = async function* emptyBytes(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
      };
      return empty();
    }
    return body;
  }

  /**
   * Whether one object is stored.
   *
   * @param sha256 - The object hash.
   * @returns True when the store answers the object.
   * @throws {CutwrightError} `CR-E9903` for a malformed hash or HTTP failure.
   */
  async has(sha256: string): Promise<boolean> {
    assertObjectHash(sha256, 'has');
    const signed = this.#sign('HEAD', sha256, sha256HexDigest(new Uint8Array()));
    const response = await this.#send('has', sha256, { ...signed, method: 'HEAD' });
    if (response.status === 200) {
      return true;
    }
    if (response.status === 404) {
      return false;
    }
    this.#assertStatus('has', sha256, response, []);
    return false;
  }

  /**
   * Lists every object in the bucket whose key is a SHA-256 digest,
   * following ListObjectsV2 continuation pages.
   *
   * @param options - Abort signal.
   * @returns The objects as an async iterable.
   * @throws {CutwrightError} `CR-E9903` on HTTP failure.
   */
  async *list(options?: { signal?: AbortSignal }): AsyncGenerator<StorageObjectInfo> {
    let continuationToken: string | undefined;
    do {
      if (options?.signal?.aborted === true) {
        return;
      }
      const query =
        continuationToken === undefined
          ? 'list-type=2'
          : `list-type=2&continuation-token=${encodeURIComponent(continuationToken)}`;
      const signed = this.#sign('GET', undefined, sha256HexDigest(new Uint8Array()), { query });
      const response = await this.#send('list', undefined, { ...signed, method: 'GET' });
      this.#assertStatus('list', undefined, response, [200]);
      const page = parseS3ListPage(await response.text());
      for (const object of page.objects) {
        if (isSha256Hex(object.key)) {
          yield { sha256: object.key, bytes: object.bytes };
          await Promise.resolve();
        }
      }
      continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (continuationToken !== undefined);
  }

  /**
   * Removes one object.
   *
   * @param sha256 - The object hash.
   * @returns True when an object existed and was removed; false when
   *   no object had that hash (a bare DELETE status cannot say this,
   *   because S3 answers 204 for missing keys too).
   * @throws {CutwrightError} `CR-E9903` for a malformed hash or HTTP failure.
   */
  async delete(sha256: string): Promise<boolean> {
    assertObjectHash(sha256, 'delete');
    // Real S3 answers DeleteObject with 204 even for a missing key, so
    // the status alone cannot say whether anything was removed (the
    // contract resolves `false` when the object did not exist). HEAD
    // first: only an object known to exist counts as deleted.
    if (!(await this.has(sha256))) {
      return false;
    }
    const signed = this.#sign('DELETE', sha256, sha256HexDigest(new Uint8Array()));
    const response = await this.#send('delete', sha256, { ...signed, method: 'DELETE' });
    if (response.status === 404) {
      // Deleted between the HEAD and the DELETE; nothing was removed now.
      return false;
    }
    this.#assertStatus('delete', sha256, response, [200, 204]);
    return true;
  }
}

/**
 * Builds the extension that registers the S3-compatible backend from
 * its config block when the host loads it.
 *
 * @param options - Backend options when built in code instead of config.
 * @returns The `@cutwright/storage-s3` extension shape.
 */
export function createS3StorageExtension(options: S3StorageOptions): CutwrightExtension {
  return {
    name: '@cutwright/storage-s3',
    points: ['storage'],
    register(api) {
      api.register('storage', new S3StorageBackend(options));
    },
  };
}
