import { performance } from 'node:perf_hooks';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { envelope } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { SESSION_COOKIE_NAME } from '../auth/service.js';

/**
 * Reads one cookie value from a request header by hand (no cookie
 * plugin: the one cookie this server sets needs three lines).
 *
 * @param request - The incoming request.
 * @param name - Cookie name to read.
 * @returns The cookie value, or undefined when absent.
 */
export function cookieValue(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (header === undefined) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      return rest.join('=');
    }
  }
  return undefined;
}

/**
 * Sends one envelope reply: every API response is a section 4 envelope
 * whose findings carry the error (C4), never a bare stack trace.
 *
 * @param reply - The reply to send through.
 * @param status - HTTP status code.
 * @param command - Envelope command name (the route id).
 * @param result - Result value, absent on errors.
 * @param findings - Findings to carry.
 * @param startedAtMs - `performance.now()` reading at handler entry.
 * @returns The reply, for chaining.
 */
export function sendEnvelope(
  reply: FastifyReply,
  status: number,
  command: string,
  result: unknown,
  findings: readonly Finding[],
  startedAtMs: number,
): FastifyReply {
  const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
  return reply.code(status).send(envelope(command, result, findings, durationMs));
}

/**
 * Builds the `Set-Cookie` value for the session cookie: HttpOnly and
 * SameSite=Lax always (P9.03), Secure behind HTTPS.
 *
 * @param token - Plaintext session token (or empty to clear).
 * @param expiresAt - Cookie expiry stamp.
 * @param secure - Whether to add the Secure attribute.
 * @returns The header value.
 */
export function sessionCookieHeader(token: string, expiresAt: Date, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Expires=${expiresAt.toUTCString()}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/**
 * Whether this request arrived over HTTPS, directly or through the
 * documented `x-forwarded-proto` header a reverse proxy sets.
 *
 * @param request - The incoming request.
 * @param forcedSecure - The app option forcing Secure cookies.
 * @returns True when the session cookie must carry Secure.
 */
export function requestIsSecure(request: FastifyRequest, forcedSecure: boolean): boolean {
  return (
    forcedSecure || request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https'
  );
}

/**
 * Formats zod validation issues into one message naming every bad
 * field, so the 400 finding points at the exact fix (C4).
 *
 * @param issues - The zod issues of the failed parse.
 * @returns One human sentence for the finding message.
 */
export function invalidRequestMessage(
  issues: readonly { path: PropertyKey[]; message: string }[],
): string {
  const details = issues
    .map((issue) => [...issue.path.map(String), issue.message].join(' '))
    .join('; ');
  return `Invalid request: ${details}`;
}

/** Parsed sign-in body after the login schema accepts it. */
export interface LoginBody {
  name: string;
  password: string;
}

/**
 * Reads the bearer token of an `Authorization: Bearer <token>` header:
 * the explicit credential `cutwright sync` sends from `CUTWRIGHT_TOKEN`
 * (a session token, resolved by the same auth service as the cookie).
 * Non-bearer schemes are not ambient credentials and are ignored here.
 *
 * @param request - The incoming request.
 * @returns The bearer token, or undefined when the header carries none.
 */
export function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string') {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token !== undefined && token !== '' ? token : undefined;
}
