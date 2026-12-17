import type { FastifyInstance } from 'fastify';

import type {
  BoundedEventLog,
  EventHub,
  ListenClient,
  ProjectMembershipProvider,
} from '../events/index.js';
import type { HealthBackupMode, HealthProbes } from '../health.js';
import type { DiskSpaceProvider, MediaStore } from '../media/index.js';
import type { NotificationService, NotificationStore } from '../notifications/index.js';
import type { SyncEventStore } from '../sync/index.js';
import type { StationService, StationStore } from '../stations/index.js';
import type { ProjectService, ProjectStore } from '../projects/index.js';
import type { InboxService } from '../inbox/index.js';
import type { IntakeService, IntakeStore } from '../intake/index.js';
import type { UploadService } from '../uploads/index.js';
import type { VersionService } from '../versions/index.js';
import type { AuthService } from '../auth/service.js';
import type { AccountStore } from '../auth/store.js';
import type { MetricsService } from '@cutwright/learn';

/**
 * Options for {@link createServerApp}; every field has a safe default,
 * so tests and `cutwright serve --dev` pass only what they pin.
 */
export interface ServerAppOptions {
  /**
   * Local mode (D-53): one trusted operator, no login or CSRF gate; each
   * request runs as the fixed local owner session behind the same route
   * gates, and callers supply file-backed stores.
   */
  localMode?: boolean;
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
  /** Project persistence; in-memory when unset. */
  projectStore?: ProjectStore;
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
 * so `cutwright user` plumbing and tests reach the same accounts the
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
