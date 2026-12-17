import { performance } from 'node:perf_hooks';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { CutwrightError, finding } from '@cutwright/core';

import {
  CSRF_FAILED_CODE,
  CSRF_HEADER_NAME,
  FORBIDDEN_CODE,
  INVALID_REQUEST_CODE,
  SESSION_COOKIE_NAME,
  UNAUTHENTICATED_CODE,
} from '../auth/service.js';
import type { AuthService, PublicUser } from '../auth/service.js';
import { accountMeetsMinimum } from '../roles/roles.js';
import type { ChunkChecksum, UploadService } from '../uploads/index.js';
import { cookieValue, sendEnvelope } from './http.js';
import { sendMediaError } from './route-helpers.js';

/** The tus protocol version this server speaks (tus 1.0.0). */
const TUS_RESUMABLE_VERSION = '1.0.0';

/** tus extensions offered: session creation, termination and per-chunk checksums. */
const TUS_EXTENSIONS = 'creation,termination,checksum';

/**
 * The content type a tus chunk arrives under (tus 1.0.0): raw bytes
 * streamed to the upload service, never collected whole in memory.
 */
export const TUS_CHUNK_CONTENT_TYPE = 'application/offset+octet-stream';

/**
 * Bodies of every other content type stay small (envelopes, sign-in
 * metadata), so Fastify buffers them under the 1 MiB default it applies
 * to its own parsers; only the tus content type streams.
 */
export const SMALL_BODY_LIMIT_BYTES = 1024 * 1024;

interface TusDeps {
  uploadService: UploadService;
  editIdByMediaSha256: Map<string, string>;
  service: AuthService;
}

export function createTusHandlers(deps: TusDeps): {
  serveTus: (
    method: 'POST' | 'PATCH' | 'HEAD' | 'DELETE' | 'OPTIONS',
    request: FastifyRequest,
    reply: FastifyReply,
    startedAtMs: number,
    caller: PublicUser,
  ) => Promise<FastifyReply>;
  handleTusMethod: (
    method: 'PATCH' | 'HEAD' | 'DELETE' | 'OPTIONS',
    request: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<FastifyReply>;
} {
  const { uploadService, editIdByMediaSha256, service } = deps;

  /**
   * Parses the tus `Upload-Checksum` header (`sha1 <base64>`), or none
   * when the client sent none: a chunk without a checksum is trusted
   * to the offset bookkeeping, one with a broken header is refused.
   *
   * @param value - The header value, when present.
   * @returns The parsed checksum, or undefined.
   * @throws {CutwrightError} `CR-E9616` for an unparseable header.
   */
  function parseChecksumHeader(value: string | string[] | undefined): ChunkChecksum | undefined {
    const single = Array.isArray(value) ? value[0] : value;
    if (single === undefined) {
      return undefined;
    }
    const match = /^(sha1|sha256)\s+(\S+)$/.exec(single.trim());
    if (match === null) {
      throw new CutwrightError(
        finding('CR-E9616', {
          message:
            'The Upload-Checksum header must read sha1 or sha256 followed by its base64 digest.',
          hint: 'Send Upload-Checksum: sha1 <base64 digest of the chunk>, or resend the chunk without it.',
        }),
      );
    }
    return {
      algorithm: match[1] === 'sha256' ? 'sha256' : 'sha1',
      digestBase64: match[2] ?? '',
    };
  }

  /**
   * Reads a request body as tus chunk bytes: an already buffered body
   * from a buffering parser, the live payload stream from the tus chunk
   * parser, or undefined when no parser ran because the request had no
   * body.
   *
   * @param body - `request.body` as Fastify left it.
   * @returns Bytes or a byte stream, or undefined for a bodyless request.
   */
  function tusChunkBody(body: unknown): Uint8Array | AsyncIterable<Uint8Array> | undefined {
    if (body instanceof Uint8Array) {
      return body;
    }
    if (typeof body === 'object' && body !== null && Symbol.asyncIterator in body) {
      return body as AsyncIterable<Uint8Array>;
    }
    return undefined;
  }

  /**
   * Reads the tus session id out of a tus URL's wildcard segment.
   *
   * @param request - The incoming request.
   * @returns The session id (possibly empty on the collection URL).
   */
  function tusIdOf(request: FastifyRequest): string {
    const params = request.params as Record<string, string>;
    return params['*'] ?? '';
  }

  /**
   * Serves one tus method for an already-gated session (P9.06): the
   * route-table POST and the extra PATCH/HEAD/DELETE/OPTIONS
   * registrations all land here. tus answers with protocol headers, so
   * successes carry no envelope; refusals keep the envelope so the
   * finding code reaches the client (C4). Every method that addresses an
   * existing session first proves the caller declared it: a session id
   * must not let one operator read, extend or terminate another's upload.
   *
   * @param method - The tus method being served.
   * @param request - The incoming request.
   * @param reply - The reply to send through.
   * @param startedAtMs - Handler entry reading.
   * @param caller - The signed-in account, for the ownership check.
   * @returns The reply sent.
   */
  async function serveTus(
    method: 'POST' | 'PATCH' | 'HEAD' | 'DELETE' | 'OPTIONS',
    request: FastifyRequest,
    reply: FastifyReply,
    startedAtMs: number,
    caller: PublicUser,
  ): Promise<FastifyReply> {
    reply.header('tus-resumable', TUS_RESUMABLE_VERSION);
    if (method === 'OPTIONS') {
      reply.header('tus-version', TUS_RESUMABLE_VERSION);
      reply.header('tus-extension', TUS_EXTENSIONS);
      return reply.code(204).send();
    }
    const tusId = tusIdOf(request);
    try {
      if (method === 'HEAD') {
        const upload = await uploadService.getOwnedUpload(tusId, caller);
        reply.header('upload-offset', String(upload.bytesReceived));
        reply.header('upload-length', String(upload.bytesExpected));
        reply.header('cache-control', 'no-store');
        return await reply.code(200).send();
      }
      if (method === 'DELETE') {
        await uploadService.getOwnedUpload(tusId, caller);
        await uploadService.cancelUpload(tusId);
        return await reply.code(204).send();
      }
      // POST declares the session's arrival, PATCH carries the bytes;
      // a POST with a body and an offset is creation-with-upload. Both
      // need the session before any byte is appended.
      const body = tusChunkBody(request.body);
      const bodylessPost =
        method === 'POST' &&
        (body === undefined || (body instanceof Uint8Array && body.length === 0));
      if (bodylessPost) {
        await uploadService.getOwnedUpload(tusId, caller);
        reply.header('location', `/api/uploads/tus/${tusId}`);
        return await reply.code(201).send();
      }
      // Ownership is proven before a chunk byte lands or its headers are
      // judged, so no answer tells another operator that the session exists.
      await uploadService.getOwnedUpload(tusId, caller);
      const checksum = parseChecksumHeader(request.headers['upload-checksum']);
      const offsetHeader = request.headers['upload-offset'];
      const offset = offsetHeader === undefined ? Number.NaN : Number(offsetHeader);
      if (!Number.isInteger(offset) || offset < 0) {
        return await sendEnvelope(
          reply,
          400,
          'uploads.tus',
          undefined,
          [
            finding(INVALID_REQUEST_CODE, {
              message: 'Invalid request: a tus chunk needs an integer Upload-Offset header.',
            }),
          ],
          startedAtMs,
        );
      }
      const updated = await uploadService.appendChunk(
        tusId,
        offset,
        body ?? Buffer.alloc(0),
        checksum,
      );
      if (updated.state === 'complete' && updated.mediaSha256 !== null) {
        editIdByMediaSha256.set(updated.mediaSha256, updated.editId);
      }
      reply.header('upload-offset', String(updated.bytesReceived));
      if (method === 'POST') {
        reply.header('location', `/api/uploads/tus/${tusId}`);
        return await reply.code(201).send();
      }
      return await reply.code(204).send();
    } catch (error) {
      return sendMediaError(reply, 'uploads.tus', error, startedAtMs);
    }
  }

  /**
   * Gates one extra tus method (PATCH, HEAD, DELETE, OPTIONS sit
   * outside the route table's POST): the same session, operator role
   * and CSRF checks the table route runs, then {@link serveTus}.
   *
   * @param method - The tus method being served.
   * @param request - The incoming request.
   * @param reply - The reply to send through.
   * @returns The reply sent.
   */
  async function handleTusMethod(
    method: 'PATCH' | 'HEAD' | 'DELETE' | 'OPTIONS',
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    const startedAtMs = performance.now();
    const token = cookieValue(request, SESSION_COOKIE_NAME);
    const session = token === undefined ? undefined : await service.authenticate(token);
    if (session === undefined || token === undefined) {
      return sendEnvelope(
        reply,
        401,
        'uploads.tus',
        undefined,
        [finding(UNAUTHENTICATED_CODE)],
        startedAtMs,
      );
    }
    if (!accountMeetsMinimum(session.user, 'operator')) {
      return sendEnvelope(
        reply,
        403,
        'uploads.tus',
        undefined,
        [finding(FORBIDDEN_CODE, { data: { minimumRole: 'operator', role: session.user.role } })],
        startedAtMs,
      );
    }
    if (method === 'PATCH' || method === 'DELETE') {
      const offered = request.headers[CSRF_HEADER_NAME];
      const offeredCsrf = typeof offered === 'string' ? offered : '';
      if (!(await service.verifyCsrf(token, offeredCsrf))) {
        return sendEnvelope(
          reply,
          403,
          'uploads.tus',
          undefined,
          [finding(CSRF_FAILED_CODE)],
          startedAtMs,
        );
      }
    }
    return serveTus(method, request, reply, startedAtMs, session.user);
  }

  return { serveTus, handleTusMethod };
}
