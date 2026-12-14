import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import type { PublicUser } from '../auth/service.js';
import { InMemoryAccountStore } from '../auth/store.js';
import type { AccountStore } from '../auth/store.js';
import {
  BoundedEventLog,
  EVENT_POLL_INTERVAL_MS,
  EventHub,
  attachEventStream,
  parseLastEventId,
} from '../events/index.js';
import type { ListenClient, ProjectMembershipProvider } from '../events/index.js';
import {
  InMemoryMediaStore,
  LocalDiskMediaStore,
  isSha256Hex,
  parseRangeHeader,
} from '../media/index.js';
import type { DiskSpaceProvider, MediaStore } from '../media/index.js';
import { InMemoryNotificationStore, NotificationService } from '../notifications/index.js';
import type { NotificationStore } from '../notifications/index.js';
import type { NoteInput, ProjectRole } from '@cutroom/schema';

import type { DirectChange } from '../contracts/stations.js';
import { InboxService } from '../inbox/index.js';
import { ProjectService } from '../projects/index.js';
import type { ProjectEditRecord, ProjectRecord } from '../projects/index.js';
import { accountMeetsMinimum } from '../roles/roles.js';
import { buildOpenApiDocument } from '../routes/openapi.js';
import { InMemoryStationStore, StationService } from '../stations/index.js';
import type { StationRecord, StationStore } from '../stations/index.js';
import { ROUTES } from '../routes/route-table.js';
import type { RouteDefinition } from '../routes/route-table.js';
import { InMemoryUploadStore, UploadService } from '../uploads/index.js';
import type { ChunkChecksum } from '../uploads/index.js';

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
  /** Shared bounded event log; app instances in one OS process share the object (not across processes). */
  eventLog?: BoundedEventLog;
  /** Project memberships filtering the event stream; empty when unset. */
  memberships?: ProjectMembershipProvider;
  /** Notification persistence; in-memory when unset. */
  notificationStore?: NotificationStore;
  /** Pre-built event hub; takes precedence over the log/membership knobs. */
  eventHub?: EventHub;
  /** Direct-connection client for LISTEN/NOTIFY fanout (see `EventHub.connectFanout`). */
  listenClient?: ListenClient;
  /** Polling fallback interval in ms; 0 disables. Default {@link EVENT_POLL_INTERVAL_MS}. */
  pollIntervalMs?: number;
  /**
   * Media root for the content-addressed store (P9.06). Unset keeps
   * objects in memory (dev and tests); production passes the
   * `media_root` of factory.yaml.
   */
  mediaRoot?: string;
  /** Staging directory for live uploads. Default: a per-process temp dir. */
  uploadStagingDir?: string;
  /** Bytes that must always stay free (`disk_reserve_gb`). Default 0. */
  diskReserveBytes?: number;
  /** Free-space reader for upload admission; tests inject theirs. */
  diskSpaceProvider?: DiskSpaceProvider;
  /** Declared output bytes of queued jobs, from the scheduler (P9.04). */
  queuedOutputBytes?: () => Promise<number>;
  /** Pre-built station service (P9.09); in-memory over the event hub when unset. */
  stationService?: StationService;
  /** Station persistence shared by the station, project and inbox services. */
  stationStore?: StationStore;
  /** Pre-built project service (P9.11); in-memory when unset. */
  projectService?: ProjectService;
  /** Pre-built inbox service (P9.11); wired over the other services when unset. */
  inboxService?: InboxService;
}

/**
 * The built app: a Fastify instance carrying its {@link AuthService},
 * so `cutroom user` plumbing and tests reach the same accounts the
 * routes sign in to.
 */
export type ServerApp = FastifyInstance & {
  serverService: AuthService;
  /** The event hub behind `GET /api/events` (P9.08); stations and jobs publish here. */
  eventHub: EventHub;
  /** Notification service streaming to recipients (P9.08). */
  notifications: NotificationService;
  /**
   * Resolves when `LISTEN/NOTIFY` is connected (at once without a
   * listen client). `ready` and `listen` await it, so a failed LISTEN
   * refuses to serve rather than running with dead inbound fanout.
   */
  fanoutReady: Promise<void>;
  /** The media store uploads promote into and playback reads (P9.06). */
  mediaStore: MediaStore;
  /** Declared uploads and their tus sessions (P9.06). */
  uploadService: UploadService;
  /** Stations, holds, notes and direct changes (P9.09). */
  stationService: StationService;
  /** Projects, members, roles, daily limits and assignment (P9.11). */
  projectService: ProjectService;
  /** The per-person inbox and deadline risks (P9.11). */
  inboxService: InboxService;
};

/** The tus protocol version this server speaks (tus 1.0.0). */
const TUS_RESUMABLE_VERSION = '1.0.0';

/** tus extensions offered: session creation, termination and per-chunk checksums. */
const TUS_EXTENSIONS = 'creation,termination,checksum';

/**
 * The content type a tus chunk arrives under (tus 1.0.0): raw bytes
 * streamed to the upload service, never collected whole in memory.
 */
const TUS_CHUNK_CONTENT_TYPE = 'application/offset+octet-stream';

/**
 * Bodies of every other content type stay small (envelopes, sign-in
 * metadata), so Fastify buffers them under the 1 MiB default it applies
 * to its own parsers; only the tus content type streams.
 */
const SMALL_BODY_LIMIT_BYTES = 1024 * 1024;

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
 * Builds the Fastify app with every section 12 route registered from
 * the route table (P9.03): sign-in, health and the event stream
 * (P9.08) are built here; every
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
  // P9.11: one station store backs the station line, project assignment
  // and the inbox, so an assignment or a new station is visible to all
  // three at once. The project service also answers the event hub's
  // membership reads (P9.08), replacing the static test provider.
  const stationStore = options.stationStore ?? new InMemoryStationStore();
  const projectService =
    options.projectService ??
    new ProjectService({
      stationStore,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  app.projectService = projectService;
  const eventHub =
    options.eventHub ??
    new EventHub({
      log: options.eventLog ?? new BoundedEventLog(),
      memberships: options.memberships ?? projectService,
      pollIntervalMs: options.pollIntervalMs ?? EVENT_POLL_INTERVAL_MS,
      ...(options.listenClient !== undefined ? { listenClient: options.listenClient } : {}),
    });
  const notifications = new NotificationService(
    options.notificationStore ?? new InMemoryNotificationStore(),
    eventHub,
  );
  app.eventHub = eventHub;
  app.notifications = notifications;
  // Start the one direct connection at app startup. The ready hook
  // awaits the same promise, so a failed LISTEN rejects listen()/ready()
  // instead of serving with an open publisher and no inbound fanout.
  const fanoutReady = eventHub.connectFanout();
  // Nothing may await this before listen(); keep a rejection from
  // becoming an unhandled one before the ready hook observes it.
  void fanoutReady.catch(() => undefined);
  app.fanoutReady = fanoutReady;
  app.addHook('onReady', async () => {
    await fanoutReady;
  });
  // Filled once the station service exists below; the close hook stops
  // its hold-expiry sweep next to the hub.
  const stationHoldSweep: { stop?: (() => void) | undefined } = {};
  app.addHook('onClose', () => {
    stationHoldSweep.stop?.();
    eventHub.close();
  });

  // P9.06: the media store and upload service every deployment carries,
  // disk-backed when a media root is configured, in-memory otherwise.
  const mediaStore: MediaStore =
    options.mediaRoot === undefined
      ? new InMemoryMediaStore()
      : new LocalDiskMediaStore(options.mediaRoot);
  const uploadService = new UploadService(mediaStore, new InMemoryUploadStore(), {
    stagingDir:
      options.uploadStagingDir ?? join(tmpdir(), `cutroom-upload-staging-${String(process.pid)}`),
    ...(options.mediaRoot !== undefined ? { mediaRoot: options.mediaRoot } : {}),
    ...(options.diskSpaceProvider !== undefined ? { diskSpace: options.diskSpaceProvider } : {}),
    ...(options.diskReserveBytes !== undefined
      ? { diskReserveBytes: options.diskReserveBytes }
      : {}),
    ...(options.queuedOutputBytes !== undefined
      ? { queuedOutputBytes: options.queuedOutputBytes }
      : {}),
  });
  app.mediaStore = mediaStore;
  app.uploadService = uploadService;

  // P9.09: the station line every deployment carries, publishing its
  // state, hold and note events to the same hub jobs and notifications
  // use. Intake (P9.07) and the app (P10) drive it from here.
  const stationService =
    options.stationService ??
    new StationService({
      store: stationStore,
      eventHub,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  app.stationService = stationService;
  // P9.11: the inbox reads the same stations and projects, and its
  // deadline risks notify through the same notification service.
  const inboxService =
    options.inboxService ??
    new InboxService({
      projects: projectService,
      stations: stationService,
      notifications,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  app.inboxService = inboxService;
  // Idle holds expire on their own (10 idle minutes), not only when the
  // next acquire or release happens to look; the sweep stops on close.
  stationHoldSweep.stop = stationService.startHoldSweep();

  // tus chunks arrive as raw bytes under `application/offset+octet-stream`:
  // hand that payload stream to `appendChunk` so the service's per-piece
  // check refuses a chunk past the declared length while the bytes still
  // stream. Buffering here would let any client make the server hold a body
  // of any size, because Fastify applies bodyLimit only to buffering parsers.
  app.addContentTypeParser(TUS_CHUNK_CONTENT_TYPE, (request, payload, done) => {
    const declaredLength = Number(request.headers['content-length'] ?? 0);
    const hasBody = declaredLength > 0 || request.headers['transfer-encoding'] !== undefined;
    if (!hasBody) {
      // A bodyless POST creates the declared session: drain the empty
      // payload and answer it as an empty chunk.
      payload.resume();
      done(null, Buffer.alloc(0));
      return;
    }
    done(null, payload);
  });
  // Every other content type carries small metadata only, so Fastify buffers
  // it under its bodyLimit instead of this parser growing without a bound.
  app.addContentTypeParser(
    '*',
    { parseAs: 'buffer', bodyLimit: SMALL_BODY_LIMIT_BYTES },
    (_request, body, done) => {
      done(null, body);
    },
  );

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
    // Fastify raises its own validation, JSON syntax and body-limit errors
    // before a handler runs; each is a client mistake, reported as a finding
    // at the status Fastify chose, never as a server fault.
    const clientStatus = error.statusCode ?? 500;
    if (error instanceof CutroomError) {
      sendEnvelope(reply, 500, 'server', undefined, [error.finding], performance.now());
      return;
    }
    if (clientStatus >= 400 && clientStatus < 500) {
      const message =
        clientStatus === 413
          ? 'Invalid request: the body is larger than this route accepts.'
          : 'Invalid request: the JSON body could not be read.';
      sendEnvelope(
        reply,
        clientStatus,
        'server',
        undefined,
        [finding(INVALID_REQUEST_CODE, { message })],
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
   * Maps a media or upload finding code to its HTTP status: admission
   * is 507, a stale offset or finished upload is a 409 the client
   * repairs by re-reading its offset, everything else keeps the plain
   * 400/404/416 its code already says.
   *
   * @param code - The finding code to map.
   * @returns The HTTP status.
   */
  function mediaErrorStatus(code: string): number {
    switch (code) {
      case 'CR-E9610':
      case 'CR-E9614':
        return 404;
      case 'CR-E9611':
        return 416;
      case 'CR-E9613':
        return 507;
      case 'CR-E9615':
      case 'CR-E9619':
        return 409;
      case 'CR-E9618':
        return 500;
      default:
        return 400;
    }
  }

  /**
   * Sends one thrown media or upload finding as an envelope error at
   * its mapped status, keeping the code the client must act on.
   *
   * @param reply - The reply to send through.
   * @param command - Envelope command name (the route id).
   * @param error - The caught error; rethrown when it is no finding.
   * @param startedAtMs - Handler entry reading.
   * @returns The reply, for chaining.
   */
  function sendMediaError(
    reply: FastifyReply,
    command: string,
    error: unknown,
    startedAtMs: number,
  ): FastifyReply {
    if (!(error instanceof CutroomError)) {
      throw error;
    }
    return sendEnvelope(
      reply,
      mediaErrorStatus(error.finding.code),
      command,
      undefined,
      [error.finding],
      startedAtMs,
    );
  }

  /**
   * Maps a station finding code to its HTTP status: unknown stations
   * and edits are 404, a refused transition, hold or direct-change
   * conflict is a 409 the client resolves from the finding, and every
   * other station refusal is a plain 400.
   *
   * @param code - The finding code to map.
   * @returns The HTTP status.
   */
  function stationErrorStatus(code: string): number {
    switch (code) {
      case 'CR-E9620':
      case 'CR-E9624':
        return 404;
      case 'CR-E9621':
      case 'CR-E9622':
      case 'CR-E9623':
        return 409;
      default:
        return 400;
    }
  }

  /**
   * Sends one thrown station finding as an envelope error at its mapped
   * status, keeping the code the client must act on.
   *
   * @param reply - The reply to send through.
   * @param command - Envelope command name (the route id).
   * @param error - The caught error; rethrown when it is no finding.
   * @param startedAtMs - Handler entry reading.
   * @returns The reply, for chaining.
   */
  function sendStationError(
    reply: FastifyReply,
    command: string,
    error: unknown,
    startedAtMs: number,
  ): FastifyReply {
    if (!(error instanceof CutroomError)) {
      throw error;
    }
    return sendEnvelope(
      reply,
      stationErrorStatus(error.finding.code),
      command,
      undefined,
      [error.finding],
      startedAtMs,
    );
  }

  /**
   * Projects one station record onto the frozen station result shape of
   * the route table (section 11 fields the API exposes).
   *
   * @param station - The station record to project.
   * @returns The route result object.
   */
  function stationView(station: StationRecord): Record<string, unknown> {
    return {
      id: station.id,
      editId: station.editId,
      name: station.name,
      state: station.state,
      assigneeId: station.assigneeId,
      rounds: station.rounds,
    };
  }

  /**
   * Maps a project finding code to its HTTP status: unknown projects and
   * edits are 404, a role the project does not grant is 403, and every
   * other project refusal is a plain 400 (P9.11).
   *
   * @param code - The finding code to map.
   * @returns The HTTP status.
   */
  function projectErrorStatus(code: string): number {
    switch (code) {
      case 'CR-E9630':
      case 'CR-E9633':
        return 404;
      case 'CR-E9632':
        return 403;
      default:
        return 400;
    }
  }

  /**
   * Sends one thrown project finding as an envelope error at its mapped
   * status, keeping the code the client must act on.
   *
   * @param reply - The reply to send through.
   * @param command - Envelope command name (the route id).
   * @param error - The caught error; rethrown when it is no finding.
   * @param startedAtMs - Handler entry reading.
   * @returns The reply, for chaining.
   */
  function sendProjectError(
    reply: FastifyReply,
    command: string,
    error: unknown,
    startedAtMs: number,
  ): FastifyReply {
    if (!(error instanceof CutroomError)) {
      throw error;
    }
    return sendEnvelope(
      reply,
      projectErrorStatus(error.finding.code),
      command,
      undefined,
      [error.finding],
      startedAtMs,
    );
  }

  /**
   * Projects one project record onto the frozen project result shape.
   *
   * @param project - The project record to project.
   * @returns The route result object.
   */
  function projectView(project: ProjectRecord): Record<string, unknown> {
    return {
      id: project.id,
      workspaceId: project.workspaceId,
      name: project.name,
      priority: project.priority,
      dailySlotSeconds: project.dailySlotSeconds,
      archivedAt: project.archivedAt,
    };
  }

  /**
   * Projects one project edit onto the frozen edit result shape.
   *
   * @param edit - The edit record to project.
   * @returns The route result object.
   */
  function editView(edit: ProjectEditRecord): Record<string, unknown> {
    return {
      id: edit.id,
      projectId: edit.projectId,
      formatId: edit.formatId,
      title: edit.title,
      state: edit.state,
      deadline: edit.deadline,
      createdBy: edit.createdBy,
    };
  }

  /**
   * Projects one inbox item onto the frozen inbox result shape (the
   * waiting-time seconds stay service-side; clients derive them from
   * `waitingSince` against their own clock reading).
   *
   * @param item - The inbox item to project.
   * @returns The route result object.
   */
  function inboxView(item: {
    id: string;
    editId: string;
    projectId: string;
    name: string;
    state: string;
    assigneeId: string | null;
    rounds: number;
    priority: string;
    deadline: string | null;
    waitingSince: string;
    estimatedReviewSeconds: number;
  }): Record<string, unknown> {
    return {
      id: item.id,
      editId: item.editId,
      projectId: item.projectId,
      name: item.name,
      state: item.state,
      assigneeId: item.assigneeId,
      rounds: item.rounds,
      priority: item.priority,
      deadline: item.deadline,
      waitingSince: item.waitingSince,
      estimatedReviewSeconds: item.estimatedReviewSeconds,
    };
  }

  /**
   * Parses the tus `Upload-Checksum` header (`sha1 <base64>`), or none
   * when the client sent none: a chunk without a checksum is trusted
   * to the offset bookkeeping, one with a broken header is refused.
   *
   * @param value - The header value, when present.
   * @returns The parsed checksum, or undefined.
   * @throws {CutroomError} `CR-E9616` for an unparseable header.
   */
  function parseChecksumHeader(value: string | string[] | undefined): ChunkChecksum | undefined {
    const single = Array.isArray(value) ? value[0] : value;
    if (single === undefined) {
      return undefined;
    }
    const match = /^(sha1|sha256)\s+(\S+)$/.exec(single.trim());
    if (match === null) {
      throw new CutroomError(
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

  /**
   * Handles one route-table entry: health and login directly, the
   * signed-in pipeline (session, role, CSRF, zod body) for the rest,
   * ending at the not-implemented stub until a later task builds the
   * handler behind the same gates.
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
    const token = cookieValue(request, SESSION_COOKIE_NAME);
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
    if (route.method === 'POST') {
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
    if (route.id === 'events') {
      // The one streaming route (P9.08): same session and viewer
      // gates as every JSON route, then the response is hijacked for
      // SSE frames instead of an envelope. A bad resume cursor is a
      // 400 finding, answered before the hijack.
      let afterSeq: number | undefined;
      try {
        afterSeq = parseLastEventId(request.headers['last-event-id']);
      } catch (error) {
        if (error instanceof CutroomError) {
          return sendEnvelope(reply, 400, route.id, undefined, [error.finding], startedAtMs);
        }
        throw error;
      }
      await attachEventStream(
        reply.raw,
        eventHub,
        { userId: session.user.id, isAdmin: session.user.isAdmin },
        afterSeq,
        {
          // Hijack only after the subscription is live; a membership
          // failure before that still gets the JSON error envelope.
          onReady: (): void => {
            reply.hijack();
          },
        },
      );
      return reply;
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
    if (route.id === 'uploads.create') {
      const body = request.body as { editId: string; bytesExpected: number };
      try {
        const upload = await uploadService.createUpload({
          editId: body.editId,
          userId: session.user.id,
          bytesExpected: body.bytesExpected,
        });
        return await sendEnvelope(
          reply,
          200,
          route.id,
          { id: upload.id, tusId: upload.tusId },
          [],
          startedAtMs,
        );
      } catch (error) {
        return sendMediaError(reply, route.id, error, startedAtMs);
      }
    }
    if (route.id === 'uploads.tus') {
      return serveTus('POST', request, reply, startedAtMs, session.user);
    }
    if (route.id === 'media.get') {
      const params = request.params as Record<string, string>;
      const sha256 = params.sha256 ?? '';
      try {
        if (!isSha256Hex(sha256)) {
          throw new CutroomError(
            finding('CR-E9612', {
              message:
                'Invalid media request: the address must be a 64 character SHA-256 hex digest.',
              data: { sha256 },
            }),
          );
        }
        const record = await mediaStore.get(sha256);
        if (record === undefined) {
          throw new CutroomError(
            finding('CR-E9610', {
              message: `No media object is stored at ${sha256}.`,
              data: { sha256 },
            }),
          );
        }
        const rangeHeader = request.headers.range;
        const range =
          rangeHeader === undefined
            ? { start: 0, endExclusive: record.bytes }
            : parseRangeHeader(rangeHeader, record.bytes);
        const stream = await mediaStore.openRange(sha256, range.start, range.endExclusive);
        reply.header('accept-ranges', 'bytes');
        reply.header('content-type', record.mime);
        reply.header('content-length', String(range.endExclusive - range.start));
        if (rangeHeader !== undefined) {
          reply.header(
            'content-range',
            `bytes ${String(range.start)}-${String(range.endExclusive - 1)}/${String(record.bytes)}`,
          );
          return await reply.code(206).send(stream);
        }
        return await reply.code(200).send(stream);
      } catch (error) {
        // A 416 must carry the real size, like RFC 9110 asks, so the
        // player can repair its range without another round trip.
        if (error instanceof CutroomError && error.finding.code === 'CR-E9611') {
          const codeData = error.finding.data;
          const bytes = typeof codeData?.bytes === 'number' ? codeData.bytes : undefined;
          if (bytes !== undefined) {
            reply.header('content-range', `bytes */${String(bytes)}`);
          }
        }
        return sendMediaError(reply, route.id, error, startedAtMs);
      }
    }
    if (route.id === 'edits.stations.list' || route.id.startsWith('stations.')) {
      const params = request.params as Record<string, string>;
      const stationId = params.id ?? '';
      const userId = session.user.id;
      try {
        if (route.id === 'edits.stations.list') {
          const stations = await stationService.listStationsForEdit(stationId);
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { stations: stations.map((station) => stationView(station)) },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'stations.hold') {
          const hold = await stationService.acquireHold(stationId, userId);
          return await sendEnvelope(reply, 200, route.id, { ...hold }, [], startedAtMs);
        }
        if (route.id === 'stations.release') {
          const station = await stationService.releaseHold(stationId, userId);
          return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
        }
        if (route.id === 'stations.approve') {
          const body = request.body as { reason?: string };
          const station = await stationService.approveStation(stationId, userId, body.reason);
          return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
        }
        if (route.id === 'stations.request-changes') {
          const body = request.body as { reason?: string };
          const station = await stationService.requestChangesStation(
            stationId,
            userId,
            body.reason,
          );
          return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
        }
        if (route.id === 'stations.redo') {
          const body = request.body as { reason?: string };
          const station = await stationService.redoStation(stationId, userId, body.reason ?? '');
          return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
        }
        if (route.id === 'stations.direct-change') {
          const body = request.body as { change: DirectChange; confirm?: boolean };
          const outcome = await stationService.applyDirectChange(stationId, userId, body.change, {
            confirm: body.confirm === true,
          });
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { station: stationView(outcome.station), versionId: outcome.versionId },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'stations.notes.create') {
          const note = await stationService.addNote(stationId, userId, request.body as NoteInput);
          return await sendEnvelope(reply, 200, route.id, { ...note }, [], startedAtMs);
        }
        const notes = await stationService.listNotes(stationId);
        return await sendEnvelope(
          reply,
          200,
          route.id,
          { notes: notes.map((note) => ({ ...note })) },
          [],
          startedAtMs,
        );
      } catch (error) {
        return sendStationError(reply, route.id, error, startedAtMs);
      }
    }
    if (
      route.id === 'me.inbox' ||
      route.id.startsWith('projects.') ||
      route.id === 'edits.list' ||
      route.id === 'edits.create' ||
      route.id === 'edits.get'
    ) {
      const params = request.params as Record<string, string>;
      const userId = session.user.id;
      const isAdmin = session.user.isAdmin;
      try {
        if (route.id === 'me.inbox') {
          const items = await inboxService.inboxForUser(userId, { isAdmin });
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { stations: items.map((item) => inboxView(item)) },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'projects.list') {
          const projects = await projectService.listProjectsForUser(userId, isAdmin);
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { projects: projects.map((project) => projectView(project)) },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'projects.create') {
          const body = request.body as {
            name: string;
            workspaceId?: string;
            priority?: 'urgent' | 'high' | 'normal' | 'low';
            dailySlotSeconds?: number | null;
          };
          const project = await projectService.createProject({
            name: body.name,
            ...(body.workspaceId !== undefined ? { workspaceId: body.workspaceId } : {}),
            ...(body.priority !== undefined ? { priority: body.priority } : {}),
            ...(body.dailySlotSeconds !== undefined
              ? { dailySlotSeconds: body.dailySlotSeconds }
              : {}),
            createdBy: userId,
          });
          return await sendEnvelope(reply, 200, route.id, projectView(project), [], startedAtMs);
        }
        if (route.id === 'projects.members.list') {
          const projectId = params.id ?? '';
          await projectService.requireProjectRole(projectId, userId, 'viewer', isAdmin);
          const members = await projectService.listMembers(projectId);
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { members: members.map((member) => ({ userId: member.userId, role: member.role })) },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'projects.members.add') {
          const body = request.body as { userId: string; role: ProjectRole };
          const member = await projectService.addMember(
            params.id ?? '',
            userId,
            isAdmin,
            body.userId,
            body.role,
          );
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { userId: member.userId, role: member.role },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'edits.list') {
          const edits = await projectService.listEditsForUser(userId, isAdmin);
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { edits: edits.map((edit) => editView(edit)) },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'edits.create') {
          const body = request.body as {
            projectId: string;
            title: string;
            formatId?: string;
            deadline?: string;
          };
          await projectService.requireProjectRole(body.projectId, userId, 'operator', isAdmin);
          const edit = await projectService.createEdit({
            projectId: body.projectId,
            title: body.title,
            ...(body.formatId !== undefined ? { formatId: body.formatId } : {}),
            ...(body.deadline !== undefined ? { deadline: body.deadline } : {}),
            createdBy: userId,
          });
          return await sendEnvelope(reply, 200, route.id, editView(edit), [], startedAtMs);
        }
        const edit = await projectService.requireEdit(params.id ?? '');
        await projectService.requireProjectRole(edit.projectId, userId, 'viewer', isAdmin);
        return await sendEnvelope(reply, 200, route.id, editView(edit), [], startedAtMs);
      } catch (error) {
        return sendProjectError(reply, route.id, error, startedAtMs);
      }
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

  // tus speaks four more methods on its session URLs than the route
  // table's POST carries (P9.06): chunk, offset probe, termination and
  // discovery. They share the tus route's operator gate.
  for (const method of ['PATCH', 'HEAD', 'DELETE'] as const) {
    app.route({
      method,
      url: '/api/uploads/tus/*',
      handler: (request, reply) => handleTusMethod(method, request, reply),
    });
  }
  app.route({
    method: 'OPTIONS',
    url: '/api/uploads/tus/*',
    handler: (request, reply) => handleTusMethod('OPTIONS', request, reply),
  });
  app.route({
    method: 'OPTIONS',
    url: '/api/uploads/tus',
    handler: (request, reply) => handleTusMethod('OPTIONS', request, reply),
  });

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
