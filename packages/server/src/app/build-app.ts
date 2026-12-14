import { performance } from 'node:perf_hooks';

import Fastify from 'fastify';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { CutroomError, envelope, finding, notImplemented } from '@cutroom/core';
import type { Finding } from '@cutroom/core';

import {
  CSRF_FAILED_CODE,
  CSRF_HEADER_NAME,
  FORBIDDEN_CODE,
  INVALID_REQUEST_CODE,
  LOGIN_FAILED_CODE,
  LOGIN_RATE_LIMITED_CODE,
  ROUTE_NOT_FOUND_CODE,
  SESSION_COOKIE_NAME,
  UNAUTHENTICATED_CODE,
  AuthService,
} from '../auth/service.js';
import { InMemoryAccountStore } from '../auth/store.js';
import type { AccountStore } from '../auth/store.js';
import { accountMeetsMinimum } from '../roles/roles.js';
import { buildOpenApiDocument } from '../routes/openapi.js';
import { ROUTES } from '../routes/route-table.js';
import type { RouteDefinition } from '../routes/route-table.js';
import { InMemorySyncEventStore } from '../sync/index.js';
import type { SyncEventStore } from '../sync/index.js';

/**
 * Options for {@link createServerApp}; every field has a safe default,
 * so tests and `cutroom serve --dev` pass only what they pin.
 */
export interface ServerAppOptions {
  /** Account and session persistence; in-memory when unset. */
  store?: AccountStore;
  /** Always mark the session cookie Secure, even behind plain HTTP. */
  secureCookies?: boolean;
  /** Session lifetime in seconds (see `SESSION_TTL_SECONDS`). */
  sessionTtlSeconds?: number;
  /** Failed sign-ins allowed per client key per window. Default 5. */
  loginMaxAttempts?: number;
  /** Sign-in failure window in seconds. Default 900. */
  loginWindowSeconds?: number;
  /** Clock, injectable so expiry tests stay fast. */
  now?: () => Date;
  /**
   * Where the sync handlers keep accepted events; in-memory when unset.
   * The database store replaces it when P13 wires the event queries.
   */
  syncEventStore?: SyncEventStore;
}

/**
 * The built app: a Fastify instance carrying its {@link AuthService},
 * so `cutroom user` plumbing and tests reach the same accounts the
 * routes sign in to.
 */
export type ServerApp = FastifyInstance & {
  serverService: AuthService;
  /** Accepted sync events, for tests and the P13 database-store seam. */
  syncStore: SyncEventStore;
};

/**
 * Reads one cookie value from a request header by hand (no cookie
 * plugin: the one cookie this server sets needs three lines).
 *
 * @param request - The incoming request.
 * @param name - Cookie name to read.
 * @returns The cookie value, or undefined when absent.
 */
function cookieValue(request: FastifyRequest, name: string): string | undefined {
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
function sendEnvelope(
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
function sessionCookieHeader(token: string, expiresAt: Date, secure: boolean): string {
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
function requestIsSecure(request: FastifyRequest, forcedSecure: boolean): boolean {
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
function invalidRequestMessage(
  issues: readonly { path: PropertyKey[]; message: string }[],
): string {
  const details = issues
    .map((issue) => [...issue.path.map(String), issue.message].join(' '))
    .join('; ');
  return `Invalid request: ${details}`;
}

/** Parsed sign-in body after the login schema accepts it. */
interface LoginBody {
  name: string;
  password: string;
}

/**
 * Parsed issue-event body after the route schema accepts it (P9.12).
 * `edit`/`run` keep the frozen section 16 wire names here; the handler
 * maps them to the stored `editId`/`runId` column names.
 */
interface IssueEventBody {
  id?: string;
  source: 'run' | 'qa' | 'judge' | 'agent' | 'person' | 'sync';
  kind: string;
  text: string;
  fingerprint?: string;
  code?: string;
  nodeKind?: string;
  edit?: string;
  run?: string;
  frame?: number;
  data?: Record<string, unknown>;
  at?: string;
}

/**
 * Parsed feedback-event body after the route schema accepts it (P9.12).
 * Its `authorId`, when present, is the client's unverified claim; the
 * handler never stores it as the verified author.
 */
interface FeedbackEventBody {
  id?: string;
  kind: 'note' | 'direct-change' | 'redo' | 'approve';
  text: string;
  editId?: string;
  formatId?: string;
  station?: string;
  authorId?: string;
  range?: { start: number; end: number };
  topic?: string;
  responseDiff?: Record<string, unknown>;
  outcome?: 'approved-next' | 'changed-again' | 'pending';
  createdAt?: string;
}

/**
 * Reads the bearer token of an `Authorization: Bearer <token>` header:
 * the explicit credential `cutroom sync` sends from `CUTROOM_TOKEN`
 * (a session token, resolved by the same auth service as the cookie).
 * Non-bearer schemes are not ambient credentials and are ignored here.
 *
 * @param request - The incoming request.
 * @returns The bearer token, or undefined when the header carries none.
 */
function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string') {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token !== undefined && token !== '' ? token : undefined;
}

/**
 * Handles `POST /api/issue-events` (architecture section 16) for the
 * sync client and the app's flag button. The client owns the event id,
 * so a push that resends after a lost acknowledgement stores nothing
 * new; without an id the store mints one. Only the id goes back: the
 * client marks the line `pushedAt` from it.
 *
 * @param route - The route being served (for the envelope command).
 * @param body - The validated request body.
 * @param authorId - Session user id that pushed or flagged the event.
 * @param store - Accepted-event store to insert through.
 * @param reply - The reply to send through.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply sent.
 */
async function handleIssueEventCreate(
  route: RouteDefinition,
  body: IssueEventBody,
  authorId: string,
  store: SyncEventStore,
  reply: FastifyReply,
  startedAtMs: number,
): Promise<FastifyReply> {
  const { id: clientId, edit, run, ...fields } = body;
  const id = await store.insertIssueEvent({
    ...fields,
    // Section 16 wire names map to the stored column names here, after
    // the boundary, so a core-shaped push is accepted verbatim.
    ...(edit !== undefined ? { editId: edit } : {}),
    ...(run !== undefined ? { runId: run } : {}),
    authorId,
    ...(clientId !== undefined ? { id: clientId } : {}),
  });
  return sendEnvelope(reply, 200, route.id, { id }, [], startedAtMs);
}

/**
 * Handles `POST /api/feedback-events` (architecture section 11) with the
 * same client-owned id contract as {@link handleIssueEventCreate}: a
 * resent feedback line is stored once. The session user is always the
 * stored (verified) author: a body `authorId` is only the pushing
 * client's claim, so it is kept separately as an unverified claim and
 * can never attribute feedback to another account.
 *
 * @param route - The route being served (for the envelope command).
 * @param body - The validated request body.
 * @param sessionAuthorId - Session user id that ran the push.
 * @param store - Accepted-event store to insert through.
 * @param reply - The reply to send through.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply sent.
 */
async function handleFeedbackEventCreate(
  route: RouteDefinition,
  body: FeedbackEventBody,
  sessionAuthorId: string,
  store: SyncEventStore,
  reply: FastifyReply,
  startedAtMs: number,
): Promise<FastifyReply> {
  const { id: clientId, authorId: claimedAuthorId, ...fields } = body;
  const id = await store.insertFeedbackEvent({
    ...fields,
    sessionAuthorId,
    ...(claimedAuthorId !== undefined ? { claimedAuthorId } : {}),
    ...(clientId !== undefined ? { id: clientId } : {}),
  });
  return sendEnvelope(reply, 200, route.id, { id }, [], startedAtMs);
}

/**
 * Builds the Fastify app with every section 12 route registered from
 * the route table (P9.03): sign-in and health are built here; every
 * other handler answers `CR-E0001` until its own task lands, after the
 * same authentication, role, CSRF and zod gates the real handler will
 * run. `GET /api/openapi.json` (signed-in) serves the generated
 * document.
 *
 * @param options - Store, cookie, session and lockout knobs.
 * @returns The app, carrying its auth service for tests and the CLI.
 */
export function createServerApp(options: ServerAppOptions = {}): ServerApp {
  const service = new AuthService(options.store ?? new InMemoryAccountStore(), {
    ...(options.sessionTtlSeconds !== undefined
      ? { sessionTtlSeconds: options.sessionTtlSeconds }
      : {}),
    ...(options.loginMaxAttempts !== undefined
      ? { loginMaxAttempts: options.loginMaxAttempts }
      : {}),
    ...(options.loginWindowSeconds !== undefined
      ? { loginWindowSeconds: options.loginWindowSeconds }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const app = Fastify({ logger: false }) as unknown as ServerApp;
  app.serverService = service;
  // One store per app: the tests read accepted events back through
  // `app.syncStore`, and P13 swaps the in-memory default for the
  // database-backed store without touching the handlers.
  const syncStore = options.syncEventStore ?? new InMemorySyncEventStore(options.now);
  app.syncStore = syncStore;

  app.setNotFoundHandler((request, reply) => {
    sendEnvelope(
      reply,
      404,
      'http.not-found',
      undefined,
      [
        finding(ROUTE_NOT_FOUND_CODE, {
          message: `No route matches ${request.method} ${request.url}.`,
        }),
      ],
      performance.now(),
    );
  });

  app.setErrorHandler((error: FastifyError, _request, reply) => {
    // Fastify raises its own validation and JSON syntax errors before a
    // handler runs; both are client mistakes, reported as findings.
    const isClientError = error.statusCode === 400;
    if (error instanceof CutroomError) {
      sendEnvelope(reply, 500, 'server', undefined, [error.finding], performance.now());
      return;
    }
    if (isClientError) {
      sendEnvelope(
        reply,
        400,
        'server',
        undefined,
        [
          finding(INVALID_REQUEST_CODE, {
            message: 'Invalid request: the JSON body could not be read.',
          }),
        ],
        performance.now(),
      );
      return;
    }
    sendEnvelope(
      reply,
      500,
      'server',
      undefined,
      [finding('CR-E0003', { message: 'Unexpected internal error.' })],
      performance.now(),
    );
  });

  /**
   * Handles sign-in: parse, verify through the service, set the
   * cookie. Lockout answers 429; every other failure the shared 401.
   *
   * @param route - The login route definition.
   * @param request - The incoming request.
   * @param reply - The reply to send through.
   * @param startedAtMs - Handler entry reading.
   * @returns The reply sent.
   */
  async function handleLogin(
    route: RouteDefinition,
    request: FastifyRequest,
    reply: FastifyReply,
    startedAtMs: number,
  ): Promise<FastifyReply> {
    const parsed = route.bodySchema?.safeParse(request.body);
    if (parsed?.success !== true) {
      const issues = parsed?.success === false ? parsed.error.issues : [];
      return sendEnvelope(
        reply,
        400,
        route.id,
        undefined,
        [finding(INVALID_REQUEST_CODE, { message: invalidRequestMessage(issues) })],
        startedAtMs,
      );
    }
    const body = parsed.data as LoginBody;
    let result: Awaited<ReturnType<AuthService['login']>>;
    try {
      result = await service.login(body.name, body.password, request.ip);
    } catch (error) {
      if (error instanceof CutroomError) {
        // Only a refused sign-in is a 401. Any other finding (for
        // example an unreadable accounts file) keeps its own code
        // and message at 500 instead of masquerading as a bad password.
        if (error.finding.code === LOGIN_FAILED_CODE) {
          return sendEnvelope(reply, 401, route.id, undefined, [error.finding], startedAtMs);
        }
        if (error.finding.code === LOGIN_RATE_LIMITED_CODE) {
          return sendEnvelope(reply, 429, route.id, undefined, [error.finding], startedAtMs);
        }
      }
      throw error;
    }
    reply.header(
      'set-cookie',
      sessionCookieHeader(
        result.token,
        result.expiresAt,
        requestIsSecure(request, options.secureCookies === true),
      ),
    );
    return sendEnvelope(
      reply,
      200,
      route.id,
      {
        user: result.user,
        csrfToken: result.csrfToken,
        expiresAt: result.expiresAt.toISOString(),
      },
      [],
      startedAtMs,
    );
  }

  /**
   * Handles one route-table entry: health and login directly, then the
   * signed-in pipeline (session, role, zod body, and CSRF for a cookie
   * session) for the rest. The two sync event handlers are wired here;
   * every other route still ends at the not-implemented stub until its
   * own task builds the handler behind the same gates.
   *
   * @param route - The route being served.
   * @param request - The incoming request.
   * @param reply - The reply to send through.
   * @returns The reply sent, or a promise of it.
   */
  async function handleRoute(
    route: RouteDefinition,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    const startedAtMs = performance.now();
    if (route.id === 'health') {
      return sendEnvelope(reply, 200, route.id, { status: 'ok' }, [], startedAtMs);
    }
    if (route.id === 'auth.login') {
      return await handleLogin(route, request, reply, startedAtMs);
    }
    const cookieSessionToken = cookieValue(request, SESSION_COOKIE_NAME);
    // A Bearer token is the explicit credential `cutroom sync` sends from
    // CUTROOM_TOKEN; the cookie stays the ambient browser credential.
    // When both arrive the cookie decides, so a stray header can never
    // drop the CSRF gate the browser session needs.
    const bearerSessionToken = cookieSessionToken === undefined ? bearerToken(request) : undefined;
    const token = cookieSessionToken ?? bearerSessionToken;
    const session = token === undefined ? undefined : await service.authenticate(token);
    if (session === undefined || token === undefined) {
      return sendEnvelope(
        reply,
        401,
        route.id,
        undefined,
        [finding(UNAUTHENTICATED_CODE)],
        startedAtMs,
      );
    }
    if (!accountMeetsMinimum(session.user, route.minimumRole)) {
      return sendEnvelope(
        reply,
        403,
        route.id,
        undefined,
        [
          finding(FORBIDDEN_CODE, {
            data: { minimumRole: route.minimumRole, role: session.user.role },
          }),
        ],
        startedAtMs,
      );
    }
    // CSRF guards the ambient cookie credential only: a Bearer token is
    // sent deliberately by the sync client and cannot be replayed by a
    // cross-site page that never learns it.
    if (route.method === 'POST' && cookieSessionToken !== undefined) {
      const offered = request.headers[CSRF_HEADER_NAME];
      const offeredCsrf = typeof offered === 'string' ? offered : '';
      if (!(await service.verifyCsrf(token, offeredCsrf))) {
        return sendEnvelope(
          reply,
          403,
          route.id,
          undefined,
          [finding(CSRF_FAILED_CODE)],
          startedAtMs,
        );
      }
    }
    // Handlers read the parsed body, so defaults (the feedback text)
    // and unknown-key stripping apply once, at the boundary.
    let validatedBody: unknown = request.body;
    if (route.bodySchema !== undefined && route.method === 'POST') {
      const parsed = route.bodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return sendEnvelope(
          reply,
          400,
          route.id,
          undefined,
          [finding(INVALID_REQUEST_CODE, { message: invalidRequestMessage(parsed.error.issues) })],
          startedAtMs,
        );
      }
      validatedBody = parsed.data;
    }
    if (route.querySchema !== undefined) {
      const parsed = route.querySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        return sendEnvelope(
          reply,
          400,
          route.id,
          undefined,
          [finding(INVALID_REQUEST_CODE, { message: invalidRequestMessage(parsed.error.issues) })],
          startedAtMs,
        );
      }
    }
    if (route.id === 'auth.logout') {
      await service.logout(token);
      reply.header(
        'set-cookie',
        sessionCookieHeader(
          '',
          new Date(0),
          requestIsSecure(request, options.secureCookies === true),
        ),
      );
      return sendEnvelope(reply, 200, route.id, { signedOut: true }, [], startedAtMs);
    }
    if (route.id === 'issues.events.create') {
      return await handleIssueEventCreate(
        route,
        validatedBody as IssueEventBody,
        session.user.id,
        syncStore,
        reply,
        startedAtMs,
      );
    }
    if (route.id === 'feedback-events.create') {
      return await handleFeedbackEventCreate(
        route,
        validatedBody as FeedbackEventBody,
        session.user.id,
        syncStore,
        reply,
        startedAtMs,
      );
    }
    return sendEnvelope(reply, 501, route.id, undefined, [notImplemented(route.id)], startedAtMs);
  }

  for (const route of ROUTES) {
    app.route({
      method: route.method,
      url: route.path,
      handler: (request, reply) => handleRoute(route, request, reply),
    });
  }

  app.get('/api/openapi.json', async (request, reply) => {
    const startedAtMs = performance.now();
    const token = cookieValue(request, SESSION_COOKIE_NAME);
    const session = token === undefined ? undefined : await service.authenticate(token);
    if (session === undefined) {
      return sendEnvelope(
        reply,
        401,
        'openapi',
        undefined,
        [finding(UNAUTHENTICATED_CODE)],
        startedAtMs,
      );
    }
    return reply.code(200).send(buildOpenApiDocument(ROUTES));
  });

  return app;
}
