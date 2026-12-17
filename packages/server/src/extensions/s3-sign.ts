import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 signing for the generic S3-compatible
 * storage backend (`plan/architecture.md` section 19, P14.09b).
 *
 * Implemented directly on `node:crypto` so the backend needs no S3 SDK
 * dependency: every S3-compatible server (AWS S3, MinIO, Garage,
 * for example MinIO or Garage) speaks SigV4, and signing is a fixed
 * HMAC chain over the canonical request. Path-style addressing
 * (`<endpoint>/<bucket>/<key>`) is used because it works unchanged on
 * self-hosted servers that have no wildcard DNS.
 */

/**
 * One signed request, ready for `fetch`.
 */
export interface SignedS3Request {
  /** Full URL including the path-style bucket and key. */
  url: string;
  /** Headers to send, signature included. Secrets never appear here. */
  headers: Record<string, string>;
}

/**
 * Lowercase hex SHA-256 of one payload (empty body for HEAD/DELETE/LIST).
 *
 * @param bytes - The request payload.
 * @returns The hex digest.
 */
export function sha256HexDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * One HMAC-SHA256 step, returning the raw key for the next step.
 *
 * @param key - The current signing key.
 * @param data - The data to sign.
 * @returns The raw HMAC digest.
 */
function hmac(key: Uint8Array, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * Signs one S3 request with SigV4.
 *
 * @param input - Endpoint, method, object key, payload hash and the
 *   extra headers (for example a Range) the signature must cover.
 * @returns The URL and headers to send.
 */
export function signS3Request(input: {
  endpoint: string;
  bucket: string;
  key?: string;
  method: string;
  query?: string;
  payloadSha256: string;
  extraHeaders?: Record<string, string>;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  now: Date;
}): SignedS3Request {
  const endpoint = input.endpoint.replace(/\/+$/u, '');
  const url = new URL(
    `${endpoint}/${input.bucket}${input.key === undefined ? '' : `/${input.key}`}`,
  );
  if (input.query !== undefined && input.query !== '') {
    url.search = input.query;
  }
  // Strip the fractional seconds together with the trailing Z, then
  // re-add one Z: replacing only `.000` would leave the ISO Z behind
  // and produce a `...ZZ` timestamp no strict server accepts.
  const amzDate = input.now
    .toISOString()
    .replace(/[-:]/gu, '')
    .replace(/\.\d{3}Z$/u, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': input.payloadSha256,
    'x-amz-date': amzDate,
    ...(input.extraHeaders ?? {}),
  };
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headers[name] ?? ''}\n`)
    .join('');
  const canonicalUri = url.pathname.split('/').map(encodeURIComponent).join('/');
  // SigV4 canonical query: parameters sorted by name, each name and
  // value URI-encoded (URLSearchParams preserves insertion order,
  // which is not the sorted order a strict server recomputes).
  const queryPairs = [...url.searchParams.entries()].sort((left, right) =>
    left[0].localeCompare(right[0]),
  );
  const canonicalQuery = queryPairs
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&');
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaderNames.join(';'),
    input.payloadSha256,
  ].join('\n');
  const scope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256HexDigest(new TextEncoder().encode(canonicalRequest)),
  ].join('\n');
  const kDate = hmac(new TextEncoder().encode(`AWS4${input.secretAccessKey}`), dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaderNames.join(';')}, Signature=${signature}`;
  return { url: url.href, headers };
}

/**
 * Parses one ListObjectsV2 response body into object infos. The
 * response is small (one page of keys), so a tag scan is enough and
 * avoids an XML dependency; keys are the SHA-256 names we wrote.
 *
 * @param xml - The XML body.
 * @returns Keys with sizes, plus whether another page follows.
 */
export function parseS3ListPage(xml: string): {
  objects: { key: string; bytes: number }[];
  isTruncated: boolean;
  nextContinuationToken: string | undefined;
} {
  const objects: { key: string; bytes: number }[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)) {
    const body = match[1] ?? '';
    const key = /<Key>([^<]+)<\/Key>/u.exec(body)?.[1];
    const size = /<Size>(\d+)<\/Size>/u.exec(body)?.[1];
    if (key !== undefined && size !== undefined) {
      objects.push({ key, bytes: Number(size) });
    }
  }
  const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/u.exec(xml)?.[1];
  return {
    objects,
    isTruncated: xml.includes('<IsTruncated>true</IsTruncated>'),
    nextContinuationToken: token,
  };
}
