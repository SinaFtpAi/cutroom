import { performance } from 'node:perf_hooks';

import { CSRF_HEADER_NAME } from '../../packages/server/src/index.js';

import { SOAK_OPERATOR_PASSWORD } from './protocol.js';

/** One signed-in scripted operator session from real HTTP sign-in. */
export interface OperatorSession {
  cookie: string;
  csrfToken: string;
}

/** Result of one real HTTP request with its measured latency. */
export interface HttpResult {
  statusCode: number;
  bodyText: string;
  latencyMs: number;
}

/** Parsed envelope shape the API returns. */
export interface HttpEnvelope {
  ok: boolean;
  result?: Record<string, unknown>;
  findings?: { code: string; message: string }[];
}

/**
 * Parses one response body as the frozen API envelope.
 *
 * @param bodyText - Raw JSON text.
 * @returns The parsed envelope.
 */
export function parseHttpEnvelope(bodyText: string): HttpEnvelope {
  return JSON.parse(bodyText) as HttpEnvelope;
}

/**
 * Sends one real HTTP request to the child server and measures its wall
 * latency with `performance.now()`.
 *
 * @param baseUrl - Child server base URL.
 * @param method - HTTP method.
 * @param path - Route path including query.
 * @param options - Session, JSON payload and extra headers.
 * @returns Status, body text and latency in milliseconds.
 */
export async function httpRequest(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  options: {
    session?: OperatorSession;
    payload?: Record<string, unknown>;
    headers?: Record<string, string>;
  } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.session !== undefined) {
    headers.cookie = options.session.cookie;
    if (method === 'POST') {
      headers[CSRF_HEADER_NAME] = options.session.csrfToken;
    }
  }
  if (options.payload !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const startedAt = performance.now();
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.payload === undefined ? {} : { body: JSON.stringify(options.payload) }),
  });
  const bodyText = await response.text();
  const latencyMs = performance.now() - startedAt;
  return { statusCode: response.status, bodyText, latencyMs };
}

/**
 * Signs one scripted operator in through the real HTTP login route.
 *
 * @param baseUrl - Child server base URL.
 * @param name - Account name.
 * @param password - Password to submit; the local soak password by default.
 * @returns Session cookie and CSRF token.
 */
export async function loginOperator(
  baseUrl: string,
  name: string,
  password: string = SOAK_OPERATOR_PASSWORD,
): Promise<OperatorSession> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  const body = await response.text();
  if (response.status !== 200) {
    throw new Error(`operator login failed for ${name} (${String(response.status)}): ${body}`);
  }
  const envelope = parseHttpEnvelope(body);
  const csrfToken = envelope.result?.csrfToken;
  const setCookies = response.headers.getSetCookie();
  const cookieLine = setCookies[0] ?? response.headers.get('set-cookie') ?? '';
  if (typeof csrfToken !== 'string') {
    throw new Error(`operator login for ${name} returned no CSRF token`);
  }
  return {
    cookie: cookieLine.split(';')[0] ?? '',
    csrfToken,
  };
}

/**
 * Sends one mutating operator request and asserts a 200 envelope.
 *
 * @param baseUrl - Child server base URL.
 * @param session - Operator session.
 * @param path - Route path.
 * @param payload - JSON body.
 * @returns The response envelope and measured latency.
 */
export async function postAsOperator(
  baseUrl: string,
  session: OperatorSession,
  path: string,
  payload: Record<string, unknown>,
): Promise<{ envelope: HttpEnvelope; latencyMs: number }> {
  const response = await httpRequest(baseUrl, 'POST', path, { session, payload });
  if (response.statusCode !== 200) {
    throw new Error(
      `operator request ${path} failed (${String(response.statusCode)}): ${response.bodyText}`,
    );
  }
  return { envelope: parseHttpEnvelope(response.bodyText), latencyMs: response.latencyMs };
}
