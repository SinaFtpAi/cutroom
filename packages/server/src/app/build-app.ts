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
import { collectHealthReport, shareProbe } from '../health.js';
import type { HealthBackupMode, HealthProbes } from '../health.js';
import {
  InMemoryMediaStore,
  LocalDiskMediaStore,
  isSha256Hex,
  parseRangeHeader,
  systemDiskSpace,
} from '../media/index.js';
import type { DiskSpaceProvider, MediaStore } from '../media/index.js';
import { InMemoryNotificationStore, NotificationService } from '../notifications/index.js';
import type { NotificationStore } from '../notifications/index.js';
import type { Actor, NoteInput, Preset, ProjectRole } from '@cutroom/schema';

import type { DirectChange } from '../contracts/stations.js';
import { InboxService } from '../inbox/index.js';
import { ProjectService } from '../projects/index.js';
import type { ProjectEditRecord, ProjectRecord } from '../projects/index.js';
import { accountMeetsMinimum } from '../roles/roles.js';
import { buildOpenApiDocument } from '../routes/openapi.js';
import { InMemoryStationStore, StationService } from '../stations/index.js';
import type { StationRecord, StationStore, StationVersionRecord } from '../stations/index.js';
import { VersionService } from '../versions/index.js';
import type { FormatRecord, FormatVersionRecord } from '../versions/index.js';
import { ROUTES } from '../routes/route-table.js';
import type { RouteDefinition } from '../routes/route-table.js';
import { FileUploadStore, InMemoryUploadStore, UploadService } from '../uploads/index.js';
import type { ChunkChecksum, UploadRecord, UploadStore } from '../uploads/index.js';
import { InMemorySyncEventStore } from '../sync/index.js';
import type { SyncEventStore } from '../sync/index.js';
import { SYNC_EVENT_CONFLICT_CODE } from '../sync/store.js';
import { MetricsService } from '../../../learn/src/metrics/index.js';
import {
  INTAKE_REFUSED_CODE,
  InMemoryIntakeStore,
  IntakeService,
  IntakeUploadStore,
} from '../intake/index.js';
import type { IntakeStore } from '../intake/index.js';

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
  /**
   * Where the sync handlers keep accepted events; in-memory when unset.
   * The database store replaces it when P13 wires the event queries.
   */
  syncEventStore?: SyncEventStore;
  /** Pre-built station service (P9.09); in-memory over the event hub when unset. */
  stationService?: StationService;
  /** Station persistence shared by the station, project, version and inbox services. */
  stationStore?: StationStore;
  /** Pre-built project service (P9.11); in-memory when unset. */
  projectService?: ProjectService;
  /** Pre-built inbox service (P9.11); wired over the other services when unset. */
  inboxService?: InboxService;
  /**
   * Intake service a completed upload runs through; built from
   * `intakeStore` when unset. Takes precedence over `intakeStore`.
   */
  intake?: IntakeService;
  /**
   * Intake persistence (plans, jobs, stations); in-memory when unset.
   * Seed it with `InMemoryIntakeStore.seedEdit` in tests and dev.
   */
  intakeStore?: IntakeStore;
  /**
   * Trust `X-Forwarded-For` for the client address (Fastify
   * `trustProxy`). Default false: enable only behind a reverse proxy
   * that sets the header, so sign-in lockout keys on the real client
   * address instead of collapsing every proxied user into the proxy
   * address (audit m3).
   */
  trustProxy?: boolean;
  /**
   * Health probes for `GET /api/health` (P9.10). Unset sections read
   * honestly as not-configured or unknown; a disk probe is built from
   * `diskSpaceProvider` and `diskReserveBytes` when those are set, and
   * an explicit provider here always wins over that default.
   */
  healthProvider?: HealthProbes;
  /**
   * Who produces the database backup (`backup.mode`). `external`
   * marks the health backup section `unverified` instead of missing
   * or stale; production passes the factory.yaml value.
   */
  backupMode?: HealthBackupMode;
  /** Pre-built version service (P9.13); shares the station store when unset. */
  versionService?: VersionService;
  /** Pre-built factory metrics service (P13.07); an empty report when unset. */
  metricsService?: MetricsService;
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
  /** Accepted sync events, for tests and the P13 database-store seam. */
  syncStore: SyncEventStore;
  /** Stations, holds, notes and direct changes (P9.09). */
  stationService: StationService;
  /** Projects, members, roles, daily limits and assignment (P9.11). */
  projectService: ProjectService;
  /** The per-person inbox and deadline risks (P9.11). */
  inboxService: InboxService;
  /** Intake service a completed upload runs through (audit M1). */
  intakeService: IntakeService;
  /**
   * Intake persistence behind `intakeService`, when the app built it
   * from `intakeStore` (or the in-memory default). Undefined when a
   * pre-built `intake` service was injected without its store.
   */
  intakeStore: IntakeStore | undefined;
  /** Edit and format versions, diffs and undo (P9.13). */
  versionService: VersionService;
  /** Factory metrics report service (P13.07). */
  metricsService: MetricsService;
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
  const { id: clientId, edit, run, data, ...fields } = body;
  // Audit B2: a non-UUID edit/run (an edit folder path from
  // `cutroom report --edit <dir>`) is preserved in `data` and omitted
  // from the id columns, so one such line cannot fail the push.
  const preservedData: Record<string, unknown> = { ...(data ?? {}) };
  let editId: string | undefined;
  let runId: string | undefined;
  if (edit !== undefined) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(edit)) {
      editId = edit;
    } else {
      preservedData.editPath ??= edit;
    }
  }
  if (run !== undefined) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(run)) {
      runId = run;
    } else {
      preservedData.runRef ??= run;
    }
  }
  let id: string;
  try {
    id = await store.insertIssueEvent({
      ...fields,
      ...(Object.keys(preservedData).length > 0 ? { data: preservedData } : {}),
      // Section 16 wire names map to the stored column names here, after
      // the boundary, so a core-shaped push is accepted verbatim.
      ...(editId !== undefined ? { editId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      authorId,
      ...(clientId !== undefined ? { id: clientId } : {}),
    });
  } catch (error) {
    if (error instanceof CutroomError && error.finding.code === SYNC_EVENT_CONFLICT_CODE) {
      return sendEnvelope(reply, 409, route.id, undefined, [error.finding], startedAtMs);
    }
    throw error;
  }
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
  let id: string;
  try {
    id = await store.insertFeedbackEvent({
      ...fields,
      sessionAuthorId,
      ...(claimedAuthorId !== undefined ? { claimedAuthorId } : {}),
      ...(clientId !== undefined ? { id: clientId } : {}),
    });
  } catch (error) {
    if (error instanceof CutroomError && error.finding.code === SYNC_EVENT_CONFLICT_CODE) {
      return sendEnvelope(reply, 409, route.id, undefined, [error.finding], startedAtMs);
    }
    throw error;
  }
  return sendEnvelope(reply, 200, route.id, { id }, [], startedAtMs);
}

/**
 * The upload store of a dev app with no intake configuration: a
 * completed upload whose edit has no intake plan (`CR-E9505`) stays
 * complete instead of failing the tus finalize, because the dev
 * server has no plan source to queue from. Any other intake failure
 * (a failed station write) still propagates, and an explicitly
 * injected intake service or store is never wrapped this way.
 */
class DefaultIntakeUploadStore extends IntakeUploadStore {
  /**
   * Applies one patch, running intake on completion unless the edit
   * simply has no plan in the default store.
   *
   * @param tusId - The session id the patch belongs to.
   * @param patch - Bytes, hash or state to apply.
   * @returns The updated record.
   */
  override async update(
    tusId: string,
    patch: Partial<Pick<UploadRecord, 'bytesReceived' | 'mediaSha256' | 'state'>>,
  ): Promise<UploadRecord | undefined> {
    try {
      return await super.update(tusId, patch);
    } catch (error) {
      if (error instanceof CutroomError && error.finding.code === INTAKE_REFUSED_CODE) {
        return this.getByTusId(tusId);
      }
      throw error;
    }
  }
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
  const app = Fastify({
    logger: false,
    trustProxy: options.trustProxy ?? false,
  }) as unknown as ServerApp;
  app.serverService = service;
  // P9.11: one station store backs the station line, versions, project
  // assignment and the inbox, so an assignment or a new station is visible
  // to all of them at once. The project service also answers the event
  // hub's membership reads (P9.08), replacing the static test provider.
  const sharedStationStore = options.stationStore ?? new InMemoryStationStore();
  const projectService =
    options.projectService ??
    new ProjectService({
      stationStore: sharedStationStore,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  app.projectService = projectService;
  const memberships = options.memberships ?? projectService;
  const eventHub =
    options.eventHub ??
    new EventHub({
      log: options.eventLog ?? new BoundedEventLog(),
      memberships,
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
  // Live SSE closers, ended at preClose so SIGTERM shutdown does not
  // wait on open streams (fix round): Fastify awaits open responses
  // before onClose, and a stream that never ends hangs close().
  const activeEventStreams = new Set<() => void>();
  let shuttingDown = false;
  app.addHook('preClose', () => {
    shuttingDown = true;
    for (const closeStream of [...activeEventStreams]) {
      closeStream();
    }
    activeEventStreams.clear();
  });

  // P9.06: the media store and upload service every deployment carries,
  // disk-backed when a media root is configured, in-memory otherwise.
  const mediaStore: MediaStore =
    options.mediaRoot === undefined
      ? new InMemoryMediaStore()
      : new LocalDiskMediaStore(options.mediaRoot);
  // A disk media root gets durable upload sessions too (fix round):
  // records persist beside the staging files under the media root, so
  // a restart resumes in-flight tus uploads instead of stranding
  // staged bytes. The per-process temp staging default remains for
  // the in-memory dev store only.
  const uploadStagingDir =
    options.uploadStagingDir ??
    (options.mediaRoot !== undefined
      ? join(options.mediaRoot, '.staging')
      : join(tmpdir(), `cutroom-upload-staging-${String(process.pid)}`));
  const baseUploadStore: UploadStore =
    options.mediaRoot === undefined
      ? new InMemoryUploadStore()
      : new FileUploadStore(join(options.mediaRoot, '.uploads', 'uploads.json'), {
          stagingDir: uploadStagingDir,
        });
  // Audit M1: a completed upload runs intake through the wrapped
  // store, so finishing a tus upload queues the edit's intake jobs
  // with no second call. An injected intake service or store is used
  // strictly (a missing plan fails the finalize); the bare default
  // keeps dev uploads working when no plan source is configured.
  const intakeStore: IntakeStore | undefined =
    options.intakeStore ?? (options.intake === undefined ? new InMemoryIntakeStore() : undefined);
  const intakeService =
    options.intake ?? new IntakeService(intakeStore ?? new InMemoryIntakeStore());
  const uploadStore: UploadStore =
    options.intake === undefined && options.intakeStore === undefined
      ? new DefaultIntakeUploadStore(baseUploadStore, intakeService)
      : new IntakeUploadStore(baseUploadStore, intakeService);
  app.intakeService = intakeService;
  app.intakeStore = intakeStore;
  // Edit each completed upload's media belongs to, by content hash:
  // the media record itself carries no ownership, so `media.get`
  // resolves the project through the upload that stored the bytes
  // (audit m1). Objects stored outside an upload have no entry and
  // stay readable by any signed-in viewer, as before.
  const editIdByMediaSha256 = new Map<string, string>();
  const uploadService = new UploadService(mediaStore, uploadStore, {
    stagingDir: uploadStagingDir,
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
      store: sharedStationStore,
      eventHub,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  app.stationService = stationService;
  // P9.13: versions share the station store's edit chain so direct
  // changes, revisions and pushes all land in one version history.
  const versionService =
    options.versionService ??
    new VersionService({
      editStore: sharedStationStore,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  app.versionService = versionService;
  // P13.07: the dashboard reads the F-135 report; an unwired dev server
  // answers honest zeroes from an empty in-memory source.
  const metricsService =
    options.metricsService ??
    new MetricsService({
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  app.metricsService = metricsService;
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
      case 'CR-E9640':
      case 'CR-E9643':
        return 404;
      case 'CR-E9642':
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

  // P9.10 health: the disk section reuses the admission reader every
  // deployment already carries (a configured media root reads its own
  // filesystem); every other section comes from the caller's probes.
  // An explicit caller probe wins over the disk default.
  const defaultDiskSpaceProvider =
    options.diskSpaceProvider ??
    (options.mediaRoot === undefined ? undefined : systemDiskSpace(options.mediaRoot));
  const healthProbes: HealthProbes = {
    ...(defaultDiskSpaceProvider !== undefined
      ? {
          disk: async () => ({
            freeBytes: await defaultDiskSpaceProvider.freeBytes(),
            reserveBytes: options.diskReserveBytes ?? 0,
          }),
        }
      : {}),
    ...options.healthProvider,
    // One shared database probe for every health request: during an
    // outage each request used to queue fresh pool work that neither
    // the probe timeout nor the finished HTTP response could cancel,
    // so a burst built an unbounded queue (fix round). Sharing bounds
    // in-flight database work to one probe plus its cached answer.
    ...(options.healthProvider?.database !== undefined
      ? { database: shareProbe(options.healthProvider.database) }
      : {}),
  };
  const healthNow = options.now ?? ((): Date => new Date());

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
      case FORBIDDEN_CODE:
        return 403;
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
   * Projects one edit version onto the route result shape.
   *
   * @param version - Edit version record.
   * @returns The route result object.
   */
  function editVersionView(version: StationVersionRecord): Record<string, unknown> {
    return {
      id: version.id,
      editId: version.editId,
      parentId: version.parentId,
      specSha256: version.specSha256,
      author: version.author,
      reason: version.reason,
      createdAt: version.createdAt,
    };
  }

  /**
   * Projects one format onto the route result shape.
   *
   * @param format - Format record.
   * @returns The route result object.
   */
  function formatView(format: FormatRecord): Record<string, unknown> {
    return {
      id: format.id,
      workspaceId: format.workspaceId,
      creatorId: format.creatorId,
      kind: format.kind,
      currentVersionId: format.currentVersionId,
    };
  }

  /**
   * Projects one format version onto the route result shape.
   *
   * @param version - Format version record.
   * @returns The route result object.
   */
  function formatVersionView(version: FormatVersionRecord): Record<string, unknown> {
    return {
      id: version.id,
      formatId: version.formatId,
      preset: version.preset,
      reason: version.reason,
      createdAt: version.createdAt,
    };
  }

  /**
   * Maps a version or format finding to its HTTP status.
   *
   * @param code - Finding code.
   * @returns The HTTP status.
   */
  function versionErrorStatus(code: string): number {
    switch (code) {
      case 'CR-E9624':
      case 'CR-E9630':
      case 'CR-E9633':
        return 404;
      case 'CR-E9631':
        return 409;
      default:
        return 400;
    }
  }

  /**
   * Sends one thrown version finding as an envelope error.
   *
   * @param reply - Reply to send through.
   * @param command - Envelope command name.
   * @param error - Caught error; rethrown when not a finding.
   * @param startedAtMs - Handler entry reading.
   * @returns The reply, for chaining.
   */
  function sendVersionError(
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
      versionErrorStatus(error.finding.code),
      command,
      undefined,
      [error.finding],
      startedAtMs,
    );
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

  /**
   * Handles one route-table entry: health and login directly, then the
   * signed-in pipeline (session, role, zod body, and CSRF for a cookie
   * session) for the rest. The upload, media and sync event handlers are
   * wired here; every other route still ends at the not-implemented stub
   * until its own task builds the handler behind the same gates.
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
      // Collecting never throws (health.ts), so a down database still
      // answers here with its section marked down instead of a 500.
      const healthReport = await collectHealthReport(healthProbes, healthNow(), {
        ...(options.backupMode !== undefined ? { backupMode: options.backupMode } : {}),
      });
      return sendEnvelope(reply, 200, route.id, healthReport, [], startedAtMs);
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
      const closeStream = await attachEventStream(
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
      // attachEventStream awaits the membership read, so preClose may
      // have drained the set before this handler resumes. When shutdown
      // has already begun, close the stream at once instead of
      // registering it after the drain and keeping Fastify open.
      if (shuttingDown) {
        closeStream();
        return reply;
      }
      // Tracked until the client disconnects (the closer runs then,
      // via the raw response hook inside attachEventStream) or
      // preClose ends it at shutdown; the wrapped closer removes
      // itself either way, so the set cannot grow without bound.
      const trackedClose = (): void => {
        activeEventStreams.delete(trackedClose);
        closeStream();
      };
      activeEventStreams.add(trackedClose);
      reply.raw.on('close', trackedClose);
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
      const body = validatedBody as { editId: string; bytesExpected: number };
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
        // Audit m1: when the upload that stored this object recorded
        // project ownership (an intake plan for its edit), only
        // members of that project, or an instance admin, may read it.
        // Media with no recorded ownership keeps the signed-in viewer
        // rule, so objects stored outside an upload stay readable.
        const ownerEditId = editIdByMediaSha256.get(sha256);
        if (ownerEditId !== undefined && intakeStore !== undefined && !session.user.isAdmin) {
          const plan = await intakeStore.loadPlan(ownerEditId);
          if (plan !== undefined) {
            const viewerProjects = await memberships.projectsOf(session.user.id);
            if (!viewerProjects.has(plan.projectId)) {
              throw new CutroomError(
                finding(FORBIDDEN_CODE, {
                  message: `Media ${sha256} belongs to a project this account cannot read.`,
                  data: { sha256, editId: ownerEditId, projectId: plan.projectId },
                }),
              );
            }
          }
        }
        const rangeHeader = request.headers.range;
        const range =
          rangeHeader === undefined
            ? { start: 0, endExclusive: record.bytes }
            : parseRangeHeader(rangeHeader, record.bytes);
        const stream = await mediaStore.openRange(sha256, range.start, range.endExclusive);
        reply.header('accept-ranges', 'bytes');
        // Sniffing a stored object as HTML or script would let an
        // upload execute in the app origin (audit m1).
        reply.header('x-content-type-options', 'nosniff');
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
    if (route.id === 'metrics') {
      const report = await metricsService.report();
      return await sendEnvelope(reply, 200, route.id, report, [], startedAtMs);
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
      route.id === 'edits.versions.list' ||
      route.id === 'versions.undo' ||
      route.id === 'formats.list' ||
      route.id === 'formats.create' ||
      route.id === 'formats.versions.list' ||
      route.id === 'formats.versions.create'
    ) {
      const params = request.params as Record<string, string>;
      const id = params.id ?? '';
      const actor = `user:${session.user.id}` as Actor;
      try {
        if (route.id === 'edits.versions.list') {
          const versions = await versionService.listEditVersions(id);
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { versions: versions.map((version) => editVersionView(version)) },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'versions.undo') {
          const version = await versionService.undoEditVersion(id, actor);
          return await sendEnvelope(
            reply,
            200,
            route.id,
            editVersionView(version),
            [],
            startedAtMs,
          );
        }
        if (route.id === 'formats.list') {
          const formats = await versionService.listFormats();
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { formats: formats.map((format) => formatView(format)) },
            [],
            startedAtMs,
          );
        }
        if (route.id === 'formats.create') {
          const body = request.body as {
            workspaceId: string;
            creatorId: string;
            kind: FormatRecord['kind'];
          };
          const format = await versionService.createFormat({
            workspaceId: body.workspaceId,
            creatorId: body.creatorId,
            kind: body.kind,
          });
          return await sendEnvelope(reply, 200, route.id, formatView(format), [], startedAtMs);
        }
        if (route.id === 'formats.versions.list') {
          const versions = await versionService.listFormatVersions(id);
          return await sendEnvelope(
            reply,
            200,
            route.id,
            { versions: versions.map((version) => formatVersionView(version)) },
            [],
            startedAtMs,
          );
        }
        const body = request.body as { preset: Preset; reason: string };
        const version = await versionService.publishFormatVersion(id, {
          preset: body.preset,
          reason: body.reason,
          actor,
        });
        return await sendEnvelope(
          reply,
          200,
          route.id,
          formatVersionView(version),
          [],
          startedAtMs,
        );
      } catch (error) {
        return sendVersionError(reply, route.id, error, startedAtMs);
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
