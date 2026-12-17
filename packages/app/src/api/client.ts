import { STATION_NAMES, STATION_STATES } from '@cutwright/schema';
import type { ProjectPriority, ProjectRole, StationName, StationState } from '@cutwright/schema';
import { z } from 'zod';

import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { parseThemeOverrides } from '../theme/theme.js';
import type { ThemeOverrides } from '../theme/theme.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from './findings.js';
import type { ApiFinding, ClientFailureKind } from './findings.js';

/**
 * The typed client for the server API (task P10.01).
 *
 * The route families are the frozen ones of `plan/architecture.md`
 * section 12. P9.03 (OpenAPI document and routes) is not built yet,
 * so this client is written against those frozen routes and parses
 * every envelope at the boundary with zod; generating it from the
 * OpenAPI document replaces this hand-written table when P9.03 lands
 * (see the open question in the task report). Every failure is an
 * {@link ApiError} carrying findings, whose message is the first
 * finding's message: no stack trace reaches the caller.
 */

/**
 * Finding code for a failure this client synthesises itself. Defined
 * once in `./findings.js` (the P10 app-side range `CR-E97xx`, not the
 * P9 server-API range) and re-exported here so every consumer shares
 * the one value.
 */
export { CLIENT_FAILURE_CODE };

/**
 * A minimal response shape, so tests can fake fetch without a DOM.
 */
export interface ApiResponseLike {
  ok: boolean;
  status: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
  /** Streaming body, present on event-stream replies. */
  body?: unknown;
}

/**
 * The fetch signature the client needs, structural so the browser
 * `fetch` and test fakes both fit.
 */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<ApiResponseLike>;

/**
 * Builds the client-side finding for a failure with no server finding.
 * The message and hint come from the catalogues for the failure kind
 * (never hardcoded English), and the kind rides in `data` so the
 * display layer can re-localise the finding in the language the user
 * is using when it is shown.
 *
 * @param kind - Which local failure happened.
 * @param language - The language to write the text in.
 * @returns One error finding with {@link CLIENT_FAILURE_CODE}.
 */
function clientFinding(kind: ClientFailureKind, language: AppLanguage): ApiFinding {
  const keys = CLIENT_FAILURE_KEYS[kind];
  return {
    code: CLIENT_FAILURE_CODE,
    severity: 'error',
    message: translate(language, keys.message),
    hint: translate(language, keys.hint),
    data: { failureKind: kind },
  };
}

/**
 * The one error type API calls throw: always carries findings, so the
 * UI renders message and hint and never a stack trace.
 */
export class ApiError extends Error {
  /**
   * Wraps the findings of a failed call. The error message is the
   * first finding's message, or a plain fallback when there are none.
   *
   * @param findings - Every finding the failure carries.
   */
  constructor(readonly findings: readonly ApiFinding[]) {
    super(findings[0]?.message ?? translate('en', CLIENT_FAILURE_KEYS.requestFailed.message));
    this.name = 'ApiError';
  }
}

/**
 * Boundary schema for the envelope every API reply uses
 * (`plan/architecture.md` sections 4 and 12), generic over its
 * `result`. Unknown top-level keys are rejected.
 *
 * @param resultSchema - Schema for the `result` value.
 * @returns A strict envelope schema for that result type.
 */
function envelopeSchema<T>(resultSchema: z.ZodType<T>) {
  return z.strictObject({
    ok: z.boolean(),
    command: z.string().min(1),
    version: z.string().min(1),
    durationMs: z.number().nonnegative(),
    result: resultSchema.optional(),
    findings: z.array(ApiFindingSchema),
  });
}

/**
 * One signed-in user, as sign-in returns it.
 */
export interface SessionUserResult {
  id: string;
  name: string;
  language?: AppLanguage;
}

/**
 * Schema for the sign-in result.
 */
const SessionUserResultSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  language: z.unknown().optional(),
});

/**
 * One inbox row: a station waiting for this user (task P10.02). The
 * ordering fields follow `plan/factory.md` section 4a: the server
 * sends the project priority, the edit deadline, when the station
 * started waiting, and an estimate of the review time from past
 * holds. An older server that sends only `id` and `title` still
 * parses: the missing fields become null (priority `normal`), so the
 * row stays visible instead of failing the whole inbox.
 */
export interface InboxItem {
  id: string;
  title: string;
  editId: string;
  projectId: string | null;
  projectName: string | null;
  stationId: string;
  stationName: StationName | null;
  priority: ProjectPriority;
  /** ISO 8601 deadline of the edit, or null when it has none. */
  deadline: string | null;
  /** ISO 8601 time the station began waiting, or null. */
  waitingSince: string | null;
  /** Estimated review seconds from past holds, or null. */
  reviewEstimateSeconds: number | null;
}

/**
 * Schema for one raw inbox row, before defaults fill the fields an
 * older server does not send.
 */
const InboxItemSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  editId: z.string().min(1).optional(),
  projectId: z.string().min(1).nullable().optional(),
  projectName: z.string().min(1).nullable().optional(),
  stationId: z.string().min(1).optional(),
  stationName: z.enum(STATION_NAMES).optional(),
  priority: z.enum(['urgent', 'high', 'normal', 'low']).optional(),
  // Deadlines are checked as ISO 8601 here, at the boundary: a value
  // that does not parse becomes a malformed-reply ApiError instead
  // of reaching `formatDate` in the pages, where it would throw.
  deadline: z.iso.datetime({ offset: true }).nullable().optional(),
  waitingSince: z.iso.datetime({ offset: true }).nullable().optional(),
  reviewEstimateSeconds: z.number().nonnegative().nullable().optional(),
});

/** Inferred raw inbox row. */
type RawInboxItem = z.infer<typeof InboxItemSchema>;

/**
 * Fills the defaults of one raw inbox row.
 *
 * @param raw - The row as the server sent it.
 * @returns The row the pages render.
 */
function toInboxItem(raw: RawInboxItem): InboxItem {
  return {
    id: raw.id,
    title: raw.title,
    editId: raw.editId ?? raw.id,
    projectId: raw.projectId ?? null,
    projectName: raw.projectName ?? null,
    stationId: raw.stationId ?? raw.id,
    stationName: raw.stationName ?? null,
    priority: raw.priority ?? 'normal',
    deadline: raw.deadline ?? null,
    waitingSince: raw.waitingSince ?? null,
    reviewEstimateSeconds: raw.reviewEstimateSeconds ?? null,
  };
}

/**
 * Schema for the inbox result.
 */
const InboxResultSchema = z.strictObject({ items: z.array(InboxItemSchema) });

/**
 * One project as the list and the detail page show it (task P10.02):
 * its priority, the signed-in user's role in it, and how many members
 * it has. The role defaults to `viewer`, the least power, when a
 * server does not send it, so edit controls stay hidden.
 */
export interface ProjectSummary {
  id: string;
  name: string;
  priority: ProjectPriority;
  role: ProjectRole;
  memberCount: number;
}

/**
 * Schema for one raw project summary.
 */
const ProjectSummarySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  priority: z.enum(['urgent', 'high', 'normal', 'low']),
  role: z.enum(['owner', 'approver', 'operator', 'viewer']).optional(),
  memberCount: z.number().int().nonnegative().optional(),
});

/** Inferred raw project summary. */
type RawProjectSummary = z.infer<typeof ProjectSummarySchema>;

/**
 * Fills the defaults of one raw project summary.
 *
 * @param raw - The summary as the server sent it.
 * @returns The summary the pages render.
 */
function toProjectSummary(raw: RawProjectSummary): ProjectSummary {
  return {
    id: raw.id,
    name: raw.name,
    priority: raw.priority,
    role: raw.role ?? 'viewer',
    memberCount: raw.memberCount ?? 0,
  };
}

/**
 * The project a PATCH reply describes: the fields the server always
 * returns, plus `role` and `memberCount` only when the reply carries
 * them. Unlike {@link ProjectSummary} no defaults are filled in, so a
 * page merging the reply into the project it already shows keeps the
 * viewer's real role and member count instead of overwriting them
 * with `viewer` and `0`.
 */
export interface ProjectUpdateResult {
  id: string;
  name: string;
  priority: ProjectPriority;
  role?: ProjectRole;
  memberCount?: number;
}

/**
 * One member of a project, with their role in it.
 */
export interface ProjectMember {
  userId: string;
  name: string;
  role: ProjectRole;
}

/**
 * Schema for one project member.
 */
const ProjectMemberSchema = z.strictObject({
  userId: z.string().min(1),
  name: z.string().min(1),
  role: z.enum(['owner', 'approver', 'operator', 'viewer']),
});

/**
 * The state of one edit (`edits.state` in `plan/architecture.md`
 * section 11).
 */
export type EditState = 'intake' | 'in-line' | 'done' | 'archived';

/**
 * One edit in a project, with its deadline.
 */
export interface EditSummary {
  id: string;
  projectId: string;
  formatId: string;
  title: string;
  /** ISO 8601 deadline, or null when the edit has none. */
  deadline: string | null;
  state: EditState;
}

/**
 * Schema for one raw edit summary.
 */
const EditSummarySchema = z.strictObject({
  id: z.string().min(1),
  projectId: z.string().min(1),
  formatId: z.string().min(1),
  title: z.string().min(1),
  // Same boundary rule as the inbox deadline: only readable ISO 8601
  // reaches the pages that format it.
  deadline: z.iso.datetime({ offset: true }).nullable().optional(),
  state: z.enum(['intake', 'in-line', 'done', 'archived']),
});

/** Inferred raw edit summary. */
type RawEditSummary = z.infer<typeof EditSummarySchema>;

/**
 * Fills the defaults of one raw edit summary.
 *
 * @param raw - The summary as the server sent it.
 * @returns The summary the pages render.
 */
function toEditSummary(raw: RawEditSummary): EditSummary {
  return {
    id: raw.id,
    projectId: raw.projectId,
    formatId: raw.formatId,
    title: raw.title,
    deadline: raw.deadline ?? null,
    state: raw.state,
  };
}

/**
 * One project in full: its summary, its members and its edits.
 */
export interface ProjectDetail extends ProjectSummary {
  members: ProjectMember[];
  edits: EditSummary[];
}

/**
 * Schema for the project detail result.
 */
const ProjectDetailSchema = ProjectSummarySchema.extend({
  members: z.array(ProjectMemberSchema),
  edits: z.array(EditSummarySchema),
});

/**
 * What a person writes to create a project.
 */
export interface CreateProjectInput {
  name: string;
  priority: ProjectPriority;
}

/**
 * What an owner writes to change a project. An absent field keeps
 * its current value on the server.
 */
export interface UpdateProjectInput {
  name?: string | undefined;
  priority?: ProjectPriority | undefined;
}

/**
 * What an owner writes to add a member to a project.
 */
export interface AddProjectMemberInput {
  userId: string;
  role: ProjectRole;
}

/**
 * The kind of a format (`formats.kind`): reel, story or YouTube.
 */
export type FormatKind = 'reel' | 'story' | 'youtube';

/**
 * One format a new edit can start from (task P10.02).
 */
export interface FormatSummary {
  id: string;
  kind: FormatKind;
  creatorSlug: string | null;
  displayName: string | null;
}

/**
 * Schema for one raw format summary.
 */
const FormatSummarySchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['reel', 'story', 'youtube']),
  creatorSlug: z.string().min(1).nullable().optional(),
  displayName: z.string().min(1).nullable().optional(),
});

/** Inferred raw format summary. */
type RawFormatSummary = z.infer<typeof FormatSummarySchema>;

/**
 * Fills the defaults of one raw format summary.
 *
 * @param raw - The summary as the server sent it.
 * @returns The summary the pages render.
 */
function toFormatSummary(raw: RawFormatSummary): FormatSummary {
  return {
    id: raw.id,
    kind: raw.kind,
    creatorSlug: raw.creatorSlug ?? null,
    displayName: raw.displayName ?? null,
  };
}

/**
 * What a person writes to create an edit from a format.
 */
export interface CreateEditInput {
  projectId: string;
  formatId: string;
  title: string;
  /** ISO 8601 deadline, absent for no deadline. */
  deadline?: string | undefined;
}

/**
 * One station of an edit, for the station strip on the edit page:
 * its line order, its state, and, while it waits in a queue, the
 * queue position and ETA the scheduler computed.
 */
export interface StationSummary {
  id: string;
  name: StationName;
  ordinal: number;
  state: StationState;
  assigneeId: string | null;
  /** Position in the pool queue (1 is next), or null when not queued. */
  queuePosition: number | null;
  /** Estimated seconds until the draft runs, or null. */
  etaSeconds: number | null;
}

/**
 * Schema for one raw station summary.
 */
const StationSummarySchema = z.strictObject({
  id: z.string().min(1),
  name: z.enum(STATION_NAMES),
  ordinal: z.number().int().nonnegative(),
  state: z.enum(STATION_STATES),
  assigneeId: z.string().min(1).nullable().optional(),
  queuePosition: z.number().int().positive().nullable().optional(),
  etaSeconds: z.number().nonnegative().nullable().optional(),
});

/** Inferred raw station summary. */
type RawStationSummary = z.infer<typeof StationSummarySchema>;

/**
 * Fills the defaults of one raw station summary.
 *
 * @param raw - The summary as the server sent it.
 * @returns The summary the pages render.
 */
function toStationSummary(raw: RawStationSummary): StationSummary {
  return {
    id: raw.id,
    name: raw.name,
    ordinal: raw.ordinal,
    state: raw.state,
    assigneeId: raw.assigneeId ?? null,
    queuePosition: raw.queuePosition ?? null,
    etaSeconds: raw.etaSeconds ?? null,
  };
}

/**
 * What the app sends after a tus upload completes, to attach the
 * finished upload to its edit (the server then queues intake).
 */
export interface RegisterUploadInput {
  editId: string;
  tusUrl: string;
}

/**
 * One finished upload registration (`uploads` row).
 */
export interface RegisteredUpload {
  id: string;
  state: string;
  mediaSha256: string | null;
}

/**
 * The instance configuration P10.01 reads: its name, its default
 * language and its theme overrides.
 */
export interface InstanceConfig {
  name: string;
  language: AppLanguage;
  theme: ThemeOverrides;
}

/**
 * Schema for the raw instance result, before the theme is parsed by
 * {@link parseThemeOverrides} and the language checked.
 */
const InstanceResultSchema = z.strictObject({
  name: z.string().min(1),
  language: z.unknown().optional(),
  theme: z.unknown().optional(),
});

/**
 * Options for {@link createApiClient}.
 */
export interface ApiClientOptions {
  /** Origin of the server, or empty for same-origin (the served app). */
  baseUrl: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /**
   * Language for the findings this client synthesises itself: a fixed
   * language, or a getter for the current UI language (the shell's
   * language changes after sign-in and on a manual switch, so a
   * getter stays correct). Default English. The display layer can
   * still re-localise a finding through its `failureKind` data.
   */
  language?: AppLanguage | (() => AppLanguage);
}

/**
 * The typed server API the app calls. One method per route P10.01
 * needs; later tasks (P10.02 and on) add theirs here.
 */
export interface ApiClient {
  login(nameOrEmail: string, password: string): Promise<SessionUserResult>;
  logout(): Promise<void>;
  inbox(): Promise<InboxItem[]>;
  health(): Promise<boolean>;
  instance(): Promise<InstanceConfig>;
  projects(): Promise<ProjectSummary[]>;
  project(projectId: string): Promise<ProjectDetail>;
  createProject(input: CreateProjectInput): Promise<ProjectSummary>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<ProjectUpdateResult>;
  addProjectMember(projectId: string, input: AddProjectMemberInput): Promise<ProjectMember>;
  formats(): Promise<FormatSummary[]>;
  createEdit(input: CreateEditInput): Promise<EditSummary>;
  edit(editId: string): Promise<EditSummary>;
  editStations(editId: string): Promise<StationSummary[]>;
  registerUpload(input: RegisterUploadInput): Promise<RegisteredUpload>;
}

/**
 * Creates the API client.
 *
 * @param options - Base URL and optional fetch override.
 * @returns The typed client.
 */
export function createApiClient(options: ApiClientOptions): ApiClient {
  // The language of a synthesised finding is read at failure time, not
  // at construction, because the shell's language can change while
  // this client lives. An unexpected value falls back to English.
  const failureLanguage = (): AppLanguage => {
    const value = typeof options.language === 'function' ? options.language() : options.language;
    return isAppLanguage(value) ? value : 'en';
  };
  const fetchFn: FetchLike =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        credentials: 'same-origin',
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.headers === undefined ? {} : { headers: init.headers }),
        ...(init?.body === undefined ? {} : { body: init.body }),
        ...(init?.signal === undefined ? {} : { signal: init.signal }),
      }));

  /**
   * Calls one route and parses its envelope, turning every failure
   * mode (network, non-envelope reply, findings with an error) into
   * an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/me/inbox`.
   * @param resultSchema - Schema for the envelope result.
   * @param init - Optional method and JSON body.
   * @returns The parsed result value.
   */
  async function call<T>(
    path: string,
    resultSchema: z.ZodType<T>,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    let response: ApiResponseLike;
    try {
      response = await fetchFn(`${options.baseUrl}${path}`, {
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.body === undefined
          ? {}
          : {
              body: JSON.stringify(init.body),
              headers: { 'Content-Type': 'application/json' },
            }),
      });
    } catch {
      throw new ApiError([clientFinding('network', failureLanguage())]);
    }
    let raw: unknown;
    try {
      if (response.json === undefined) {
        throw new Error('The reply had no JSON body.');
      }
      raw = await response.json();
    } catch {
      throw new ApiError([clientFinding('unreadable', failureLanguage())]);
    }
    const parsed = envelopeSchema(resultSchema).safeParse(raw);
    if (!parsed.success) {
      throw new ApiError([clientFinding('malformed', failureLanguage())]);
    }
    const envelope = parsed.data;
    if (!envelope.ok || envelope.findings.some((finding) => finding.severity === 'error')) {
      // An error envelope with no finding still needs a message and a
      // hint the user can act on, so it becomes a localised finding.
      throw new ApiError(
        envelope.findings.length === 0
          ? [clientFinding('requestFailed', failureLanguage())]
          : envelope.findings,
      );
    }
    if (envelope.result === undefined) {
      throw new ApiError([clientFinding('noResult', failureLanguage())]);
    }
    return envelope.result;
  }

  const logoutResultSchema = z.strictObject({ loggedOut: z.literal(true) });
  // Mirrors the server health report (P9.10): the client only needs the
  // call to succeed, but the strict schema must accept every section the
  // server now reports or a healthy server parses as a failure.
  const healthResultSchema = z.strictObject({
    status: z.enum(['ok', 'degraded']),
    database: z.strictObject({
      status: z.enum(['ok', 'down', 'not-configured']),
      poolSize: z.number().int().positive().optional(),
    }),
    pools: z.array(
      z.strictObject({
        pool: z.enum(['heavy', 'render', 'light', 'agent']),
        slots: z.number().int().positive(),
      }),
    ),
    disk: z.strictObject({
      status: z.enum(['ok', 'low', 'unknown']),
      freeBytes: z.number().int().nonnegative().optional(),
      reserveBytes: z.number().int().nonnegative().optional(),
    }),
    agents: z.strictObject({
      status: z.enum(['ok', 'degraded', 'not-configured']),
      available: z.number().int().nonnegative(),
      configured: z.number().int().nonnegative(),
    }),
    lastBackup: z.strictObject({
      status: z.enum(['ok', 'missing', 'stale', 'unverified']),
      lastBackupAt: z.string().nullable(),
    }),
  });

  return {
    async login(nameOrEmail, password) {
      const result = await call(
        '/api/auth/login',
        z.strictObject({ user: SessionUserResultSchema }),
        {
          method: 'POST',
          body: { nameOrEmail, password },
        },
      );
      const user = result.user;
      return {
        id: user.id,
        name: user.name,
        ...(isAppLanguage(user.language) ? { language: user.language } : {}),
      };
    },
    async logout() {
      await call('/api/auth/logout', logoutResultSchema, { method: 'POST', body: {} });
    },
    async inbox() {
      const result = await call('/api/me/inbox', InboxResultSchema);
      return result.items.map(toInboxItem);
    },
    async projects() {
      const result = await call(
        '/api/projects',
        z.strictObject({ projects: z.array(ProjectSummarySchema) }),
      );
      return result.projects.map(toProjectSummary);
    },
    async project(projectId) {
      const result = await call(
        `/api/projects/${encodeURIComponent(projectId)}`,
        z.strictObject({ project: ProjectDetailSchema }),
      );
      const { members, edits, ...summary } = result.project;
      return {
        ...toProjectSummary(summary),
        members,
        edits: edits.map(toEditSummary),
      };
    },
    async createProject(input) {
      const result = await call(
        '/api/projects',
        z.strictObject({ project: ProjectSummarySchema }),
        { method: 'POST', body: input },
      );
      return toProjectSummary(result.project);
    },
    async updateProject(projectId, input) {
      const body: { name?: string; priority?: ProjectPriority } = {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
      };
      const result = await call(
        `/api/projects/${encodeURIComponent(projectId)}`,
        z.strictObject({ project: ProjectSummarySchema }),
        { method: 'PATCH', body },
      );
      const updated = result.project;
      return {
        id: updated.id,
        name: updated.name,
        priority: updated.priority,
        ...(updated.role === undefined ? {} : { role: updated.role }),
        ...(updated.memberCount === undefined ? {} : { memberCount: updated.memberCount }),
      };
    },
    async addProjectMember(projectId, input) {
      const result = await call(
        `/api/projects/${encodeURIComponent(projectId)}/members`,
        z.strictObject({ member: ProjectMemberSchema }),
        { method: 'POST', body: input },
      );
      return result.member;
    },
    async formats() {
      const result = await call(
        '/api/formats',
        z.strictObject({ formats: z.array(FormatSummarySchema) }),
      );
      return result.formats.map(toFormatSummary);
    },
    async createEdit(input) {
      const body = {
        projectId: input.projectId,
        formatId: input.formatId,
        title: input.title,
        ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
      };
      const result = await call('/api/edits', z.strictObject({ edit: EditSummarySchema }), {
        method: 'POST',
        body,
      });
      return toEditSummary(result.edit);
    },
    async edit(editId) {
      const result = await call(
        `/api/edits/${encodeURIComponent(editId)}`,
        z.strictObject({ edit: EditSummarySchema }),
      );
      return toEditSummary(result.edit);
    },
    async editStations(editId) {
      const result = await call(
        `/api/edits/${encodeURIComponent(editId)}/stations`,
        z.strictObject({ stations: z.array(StationSummarySchema) }),
      );
      return result.stations.map(toStationSummary);
    },
    async registerUpload(input) {
      const result = await call(
        '/api/uploads',
        z.strictObject({
          upload: z.strictObject({
            id: z.string().min(1),
            state: z.string().min(1),
            mediaSha256: z.string().min(1).nullable().optional(),
          }),
        }),
        { method: 'POST', body: input },
      );
      return {
        id: result.upload.id,
        state: result.upload.state,
        mediaSha256: result.upload.mediaSha256 ?? null,
      };
    },
    async health() {
      await call('/api/health', healthResultSchema);
      return true;
    },
    async instance() {
      const result = await call('/api/instance', InstanceResultSchema);
      let theme: ThemeOverrides;
      try {
        theme = parseThemeOverrides(result.theme);
      } catch {
        throw new ApiError([clientFinding('invalidTheme', failureLanguage())]);
      }
      return {
        name: result.name,
        language: isAppLanguage(result.language) ? result.language : 'en',
        theme,
      };
    },
  };
}
