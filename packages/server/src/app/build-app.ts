import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import Fastify from 'fastify';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

import { CutwrightError, finding, notImplemented } from '@cutwright/core';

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
import { LOCAL_SESSION_TOKEN, localOwnerSession } from '../auth/local.js';
import { InMemoryAccountStore } from '../auth/store.js';
import {
  BoundedEventLog,
  EVENT_POLL_INTERVAL_MS,
  EventHub,
  attachEventStream,
  parseLastEventId,
} from '../events/index.js';
import { collectHealthReport, shareProbe } from '../health.js';
import type { HealthProbes } from '../health.js';
import {
  InMemoryMediaStore,
  LocalDiskMediaStore,
  isSha256Hex,
  parseRangeHeader,
  systemDiskSpace,
} from '../media/index.js';
import type { MediaStore } from '../media/index.js';
import { InMemoryNotificationStore, NotificationService } from '../notifications/index.js';
import { InboxService } from '../inbox/index.js';
import { ProjectService } from '../projects/index.js';
import { accountMeetsMinimum } from '../roles/roles.js';
import { buildOpenApiDocument } from '../routes/openapi.js';
import { InMemoryStationStore, StationService } from '../stations/index.js';
import { VersionService } from '../versions/index.js';
import { ROUTES } from '../routes/route-table.js';
import type { RouteDefinition } from '../routes/route-table.js';
import { FileUploadStore, InMemoryUploadStore, UploadService } from '../uploads/index.js';
import type { UploadStore } from '../uploads/index.js';
import { InMemorySyncEventStore } from '../sync/index.js';
import { MetricsService } from '@cutwright/learn';
import { InMemoryIntakeStore, IntakeService, IntakeUploadStore } from '../intake/index.js';
import type { IntakeStore } from '../intake/index.js';
import type { ServerApp, ServerAppOptions } from './types.js';
import {
  bearerToken,
  cookieValue,
  invalidRequestMessage,
  requestIsSecure,
  sendEnvelope,
  sessionCookieHeader,
} from './http.js';
import type { LoginBody } from './http.js';
import {
  DefaultIntakeUploadStore,
  handleFeedbackEventCreate,
  handleIssueEventCreate,
} from './sync-events.js';
import type { FeedbackEventBody, IssueEventBody } from './sync-events.js';
import { sendMediaError } from './route-helpers.js';
import { SMALL_BODY_LIMIT_BYTES, TUS_CHUNK_CONTENT_TYPE, createTusHandlers } from './tus.js';
import { handleStationRoutes } from './routes-stations.js';
import { handleVersionRoutes } from './routes-versions.js';
import { handleProjectRoutes } from './routes-projects.js';

export type { ServerApp, ServerAppOptions } from './types.js';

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
  const localMode = options.localMode === true;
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
      ...(options.projectStore !== undefined ? { store: options.projectStore } : {}),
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
      : join(tmpdir(), `cutwright-upload-staging-${String(process.pid)}`));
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
  const { serveTus, handleTusMethod } = createTusHandlers({
    uploadService,
    editIdByMediaSha256,
    service,
  });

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
    if (error instanceof CutwrightError) {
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
    if (localMode) {
      const owner = localOwnerSession();
      return sendEnvelope(
        reply,
        200,
        route.id,
        {
          user: owner.user,
          csrfToken: LOCAL_SESSION_TOKEN,
          expiresAt: owner.expiresAt.toISOString(),
        },
        [],
        startedAtMs,
      );
    }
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
      if (error instanceof CutwrightError) {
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
    // Local mode auto-authenticates every request as the fixed single
    // operator; the cookie stays unused so no CSRF gate applies there.
    const cookieSessionToken = localMode ? undefined : cookieValue(request, SESSION_COOKIE_NAME);
    // A Bearer token is the explicit credential `cutwright sync` sends from
    // CUTWRIGHT_TOKEN; the cookie stays the ambient browser credential.
    // When both arrive the cookie decides, so a stray header can never
    // drop the CSRF gate the browser session needs.
    const bearerSessionToken = cookieSessionToken === undefined ? bearerToken(request) : undefined;
    const token = localMode ? LOCAL_SESSION_TOKEN : (cookieSessionToken ?? bearerSessionToken);
    let session = localMode ? localOwnerSession() : undefined;
    if (!localMode) {
      session = token === undefined ? undefined : await service.authenticate(token);
    }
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
        if (error instanceof CutwrightError) {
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
      if (!localMode) {
        await service.logout(token);
      }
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
          throw new CutwrightError(
            finding('CR-E9612', {
              message:
                'Invalid media request: the address must be a 64 character SHA-256 hex digest.',
              data: { sha256 },
            }),
          );
        }
        const record = await mediaStore.get(sha256);
        if (record === undefined) {
          throw new CutwrightError(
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
              throw new CutwrightError(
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
        if (error instanceof CutwrightError && error.finding.code === 'CR-E9611') {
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
      return handleStationRoutes(
        route,
        request,
        reply,
        startedAtMs,
        stationService,
        session.user.id,
      );
    }
    if (
      route.id === 'edits.versions.list' ||
      route.id === 'versions.undo' ||
      route.id === 'formats.list' ||
      route.id === 'formats.create' ||
      route.id === 'formats.versions.list' ||
      route.id === 'formats.versions.create'
    ) {
      return handleVersionRoutes(
        route,
        request,
        reply,
        startedAtMs,
        versionService,
        session.user.id,
      );
    }
    if (
      route.id === 'me.inbox' ||
      route.id.startsWith('projects.') ||
      route.id === 'edits.list' ||
      route.id === 'edits.create' ||
      route.id === 'edits.get'
    ) {
      return handleProjectRoutes(
        route,
        request,
        reply,
        startedAtMs,
        projectService,
        inboxService,
        session.user.id,
        session.user.isAdmin,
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
    const token = localMode ? undefined : cookieValue(request, SESSION_COOKIE_NAME);
    const session = localMode
      ? localOwnerSession()
      : token === undefined
        ? undefined
        : await service.authenticate(token);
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
