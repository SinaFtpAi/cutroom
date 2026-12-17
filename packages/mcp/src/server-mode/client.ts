import { CutwrightError, EnvelopeSchema, finding } from '@cutwright/core';

import type { CommandEnvelope } from '../runner.js';

/** Environment variable carrying the server session token (never printed). */
export const CUTWRIGHT_TOKEN_ENV = 'CUTWRIGHT_TOKEN';

/** One HTTP request a server-mode tool may make, as data. */
export interface ServerModeRequest {
  /** HTTP method; only GET reads and the notes POST exist. */
  method: 'GET' | 'POST';
  /** Path (and optional query) on the factory server, for example `/api/me/inbox`. */
  path: string;
  /** JSON body for a POST; absent on reads. */
  body?: unknown;
}

/** Fetches one URL; the global `fetch` by default, a fake in tests. */
export type ServerModeFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Options for {@link createServerModeClient}. */
export interface ServerModeClientOptions {
  /** Base URL of the factory server, without a trailing slash. */
  baseUrl: string;
  /** Session token sent as a Bearer header when set; held in memory only. */
  token?: string;
  /** Fetch implementation; the global one by default. */
  fetchFn?: ServerModeFetch;
}

/**
 * The HTTP client every server-mode tool call goes through. It refuses
 * off-allowlist routes before any request is sent, so the tool surface
 * cannot widen by handing a tool a different path.
 */
export interface ServerModeClient {
  /**
   * Sends one allowlisted request and returns its envelope.
   *
   * @param request - Method, path and optional body.
   * @param signal - Abort signal for the call.
   * @returns The validated server envelope, findings included.
   */
  request(request: ServerModeRequest, signal?: AbortSignal): Promise<CommandEnvelope>;
  /**
   * Sends one allowlisted GET request.
   *
   * @param path - Route path, for example `/api/jobs?edit=edit-1`.
   * @param signal - Abort signal for the call.
   * @returns The validated server envelope.
   */
  get(path: string, signal?: AbortSignal): Promise<CommandEnvelope>;
  /**
   * Sends one allowlisted POST request with a JSON body.
   *
   * @param path - Route path, for example `/api/stations/station-1/notes`.
   * @param body - JSON body value.
   * @param signal - Abort signal for the call.
   * @returns The validated server envelope.
   */
  post(path: string, body: unknown, signal?: AbortSignal): Promise<CommandEnvelope>;
}

/**
 * Read routes a server-mode tool may call (architecture section 12): the
 * inbox, jobs, one edit and its stations, issues, metrics and one
 * station's notes. Station-changing routes (approve, redo, direct
 * change, hold, release, cancel) are absent on purpose.
 */
const READ_PATH_PATTERNS: readonly RegExp[] = [
  /^\/api\/me\/inbox$/u,
  /^\/api\/jobs$/u,
  /^\/api\/edits\/[^/]+$/u,
  /^\/api\/edits\/[^/]+\/stations$/u,
  /^\/api\/issues$/u,
  /^\/api\/metrics$/u,
  /^\/api\/stations\/[^/]+\/notes$/u,
];

/** The one POST route a server-mode tool may call: adding a station note. */
const NOTE_POST_PATTERN = /^\/api\/stations\/[^/]+\/notes$/u;

/**
 * Refuses any request outside the server-mode allowlist. The check is
 * defence in depth beside the tool table: even a tool that built a
 * different path could not reach a station-changing route.
 *
 * @param request - Method and path to check.
 * @throws CutwrightError with `CR-E8104` when the route is not allowed.
 */
export function assertServerModeRequestAllowed(request: ServerModeRequest): void {
  const pathWithoutQuery = request.path.split('?')[0] ?? request.path;
  const isRead =
    request.method === 'GET' &&
    READ_PATH_PATTERNS.some((pattern) => pattern.test(pathWithoutQuery));
  const isNotePost = request.method === 'POST' && NOTE_POST_PATTERN.test(pathWithoutQuery);
  if (isRead || isNotePost) {
    return;
  }
  throw new CutwrightError(
    finding('CR-E8104', {
      message: `Server-mode tools may not call ${request.method} ${pathWithoutQuery}: that route is not allowed.`,
      hint: 'Call a read or note tool instead; approving, redoing and direct changes stay in the app.',
      data: { method: request.method, path: pathWithoutQuery },
    }),
  );
}

/**
 * Builds the finding for a request that never produced an envelope: the
 * server was unreachable, answered without JSON, or answered with a
 * value that is not an envelope. The token never enters any of these
 * messages, so a printed failure cannot leak it.
 *
 * @param baseUrl - Server base URL the client called.
 * @param path - Route path that failed, for the message.
 * @param detail - What went wrong, in plain words.
 * @returns The failure finding.
 */
function serverRequestFinding(baseUrl: string, path: string, detail: string) {
  return finding('CR-E8104', {
    message: `${detail} (${baseUrl}${path}).`,
    hint: `Start the server with cutwright serve --dev, check the --server address, and set ${CUTWRIGHT_TOKEN_ENV} for the session token; then call the tool again.`,
    data: { path },
  });
}

/**
 * Creates the server-mode client bound to one factory server. Every
 * answer is parsed with the core envelope schema at this boundary; an
 * error envelope from the server passes through untouched so its
 * findings (for example a sign-in refusal) reach the caller as sent.
 *
 * @param options - Base URL, optional token and fetch override.
 * @returns The client every server-mode tool shares.
 */
export function createServerModeClient(options: ServerModeClientOptions): ServerModeClient {
  const baseUrl = options.baseUrl.replace(/\/+$/u, '');
  const token = options.token ?? '';
  const fetchFn: ServerModeFetch = options.fetchFn ?? ((url, init) => fetch(url, init));

  /**
   * Sends one allowlisted request; see {@link ServerModeClient.request}.
   *
   * @param request - Method, path and optional body.
   * @param signal - Abort signal for the call.
   * @returns The validated server envelope.
   */
  async function request(
    serverRequest: ServerModeRequest,
    signal?: AbortSignal,
  ): Promise<CommandEnvelope> {
    assertServerModeRequestAllowed(serverRequest);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token !== '') {
      headers.authorization = `Bearer ${token}`;
    }
    if (serverRequest.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${serverRequest.path}`, {
        method: serverRequest.method,
        headers,
        ...(serverRequest.body !== undefined ? { body: JSON.stringify(serverRequest.body) } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch {
      throw new CutwrightError(
        serverRequestFinding(baseUrl, serverRequest.path, 'Could not reach the Cutwright server'),
      );
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new CutwrightError(
        serverRequestFinding(
          baseUrl,
          serverRequest.path,
          `The server answered HTTP ${String(response.status)} without a JSON envelope`,
        ),
      );
    }
    const parsed = EnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CutwrightError(
        serverRequestFinding(
          baseUrl,
          serverRequest.path,
          `The server answered HTTP ${String(response.status)} with a value that is not an envelope`,
        ),
      );
    }
    return parsed.data;
  }

  return {
    request,
    get: (path, signal) => request({ method: 'GET', path }, signal),
    post: (path, body, signal) => request({ method: 'POST', path, body }, signal),
  };
}
