import { z } from 'zod';

import {
  NoteInputSchema,
  NoteSchema,
  PresetSchema,
  PROJECT_PRIORITIES,
  ProjectRoleSchema,
  StationNameSchema,
  StationStateSchema,
} from '@cutroom/schema';

import type { RouteMinimumRole } from '../roles/roles.js';

/**
 * One HTTP route as data (P9.03 split c, `plan/architecture.md` section
 * 12): method, path, minimum role, and the zod boundary schemas for its
 * request body and its envelope result. The app registers handlers from
 * this table and the OpenAPI document and the role-matrix test are
 * generated from it, so the three can never drift apart.
 *
 * Handlers that belong to later P9 tasks (scheduler, media, stations,
 * events, proposals, projects) are registered from the same table and
 * answer `CR-E0001` until their task replaces the stub.
 */
export interface RouteDefinition {
  /** Stable route id used as the envelope command, e.g. `stations.approve`. */
  id: string;
  /** HTTP method. */
  method: 'GET' | 'POST';
  /** Path template with `:param` segments (tus uses a trailing `*`). */
  path: string;
  /** One-line human summary, shown in the OpenAPI document. */
  summary: string;
  /** Minimum role a caller needs (section 12, F-104). */
  minimumRole: RouteMinimumRole;
  /** Zod schema for the JSON request body; absent means no body rules. */
  bodySchema?: z.ZodType;
  /** Zod schema for the query string. */
  querySchema?: z.ZodType;
  /**
   * Zod schema for the envelope `result` of a successful handler.
   * Required: every route declares the shape it answers with success,
   * so the OpenAPI document never carries an empty result promise
   * and a future route without one fails typechecking.
   */
  resultSchema: z.ZodType;
}

/** An empty strict body: routes that take flags in the path only. */
const EmptyBodySchema = z.strictObject({});

/** A cancel/undo/hold body: an optional free-text reason. */
const ReasonBodySchema = z.strictObject({
  reason: z.string().max(500).optional(),
});

/** Sign-in body: account name and plaintext password. */
const LoginBodySchema = z.strictObject({
  name: z.string().min(1).max(200),
  password: z.string().min(1).max(1024),
});

/** Public account view returned at sign-in (mirrors `PublicUser`). */
const PublicUserResultSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  role: ProjectRoleSchema,
  isAdmin: z.boolean(),
  disabled: z.boolean(),
});

/** Sign-in result: the account, its CSRF secret and the session expiry. */
const LoginResultSchema = z.strictObject({
  user: PublicUserResultSchema,
  csrfToken: z.string().min(1),
  expiresAt: z.string(),
});

/** Sign-out result: the session is gone (asserted by the logout test). */
const LogoutResultSchema = z.strictObject({ signedOut: z.literal(true) });

/**
 * Health result (P9.10): the collected report from `health.ts`,
 * section by section. Counts and statuses only, because the route is
 * public; `pools` and the byte counts stay absent when unwired.
 */
const HealthPoolResultSchema = z.strictObject({
  pool: z.enum(['heavy', 'render', 'light', 'agent']),
  slots: z.number().int().positive(),
});

const HealthResultSchema = z.strictObject({
  status: z.enum(['ok', 'degraded']),
  database: z.strictObject({
    status: z.enum(['ok', 'down', 'not-configured']),
    poolSize: z.number().int().positive().optional(),
  }),
  pools: z.array(HealthPoolResultSchema),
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

/** Create-project body: name required, priority defaults to normal. */
const ProjectCreateBodySchema = z.strictObject({
  name: z.string().min(1).max(200),
  workspaceId: z.uuid().optional(),
  priority: z.enum(PROJECT_PRIORITIES).optional(),
  dailySlotSeconds: z.number().int().positive().nullable().optional(),
});

/** Add-member body: target account id and the role to grant. */
const MemberAddBodySchema = z.strictObject({
  userId: z.uuid(),
  role: ProjectRoleSchema,
});

/** Create-edit body: owning project and a title. */
const EditCreateBodySchema = z.strictObject({
  projectId: z.uuid(),
  title: z.string().min(1).max(300),
  formatId: z.uuid().optional(),
  deadline: z.iso.datetime({ offset: true }).optional(),
});

/**
 * Direct-change body (factory section 3.1): the full frozen
 * `DirectChange` union from `contracts/stations.ts`, one strict
 * variant per kind, so `{kind: 'take'}` without its line and take is
 * refused at the boundary instead of reaching the stations handler.
 * The additive `confirm` flag (P9.09) answers a `CR-E9623` conflict:
 * the second person resends with `confirm: true` to keep their change
 * after seeing the first one's result (factory section 4a).
 */
const DirectChangeBodySchema = z.strictObject({
  confirm: z.boolean().optional(),
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('take'),
      line: z.string().min(1).max(200),
      take: z.string().min(1).max(200),
    }),
    z.strictObject({
      kind: z.literal('caption-text'),
      caption: z.string().min(1).max(200),
      text: z.string().min(1).max(5000),
    }),
    z.strictObject({
      kind: z.literal('cut-nudge'),
      cut: z.string().min(1).max(200),
      frames: z
        .number()
        .int()
        .refine((frames) => frames !== 0, { error: 'A cut nudge needs at least one frame.' }),
    }),
    z.strictObject({
      kind: z.literal('cue-toggle'),
      cue: z.string().min(1).max(200),
      enabled: z.boolean(),
    }),
  ]),
});

/** Start an upload body: the edit it belongs to and its expected size. */
const UploadCreateBodySchema = z.strictObject({
  editId: z.uuid(),
  bytesExpected: z.number().int().positive(),
});

/** Issue verdict body (the verdicts of section 11 `issues.state`). */
const IssueVerdictBodySchema = z.strictObject({
  verdict: z.enum(['fix', 'wontfix', 'duplicate', 'needs-info']),
  note: z.string().max(2000).optional(),
});

/**
 * Issue-event create body (sync and the app flag button, section 16).
 * `id` is the client event id a sync push owns (P9.12): the handler
 * dedupes on it so a resent batch stores once; the flag button sends
 * none and the server mints one. The remaining optional fields are the
 * section 16 event fields a standalone line carries, in the frozen
 * wire shape the core writes (`edit`/`run`, not `editId`/`runId`): the
 * CLI posts a sync line verbatim, so the handler maps those two names
 * to the stored column names after this boundary.
 */
const IssueEventCreateBodySchema = z.strictObject({
  id: z.uuid().optional(),
  source: z.enum(['run', 'qa', 'judge', 'agent', 'person', 'sync']),
  kind: z.string().min(1).max(200),
  text: z.string().min(1).max(5000),
  fingerprint: z.string().max(200).optional(),
  code: z.string().min(1).max(200).optional(),
  nodeKind: z.string().min(1).max(200).optional(),
  // A standalone writer records an edit folder path or run reference
  // here, not always a UUID (audit B2): the handler keeps UUIDs in
  // `editId`/`runId` and preserves the rest in `data` instead.
  edit: z.string().min(1).max(1000).optional(),
  run: z.string().min(1).max(1000).optional(),
  frame: z.number().int().nonnegative().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  at: z.iso.datetime({ offset: true }).optional(),
});

/**
 * Feedback-event create body (the sync shape of section 11). As with
 * issue events, `id` is the client-owned event id the handler dedupes
 * on (P9.12); the rest mirrors the `feedback_events` columns a
 * standalone `feedback.jsonl` line carries. A body `authorId` is only
 * a claim by the pushing client: the handler stores the session user
 * as the verified author and keeps any claim separately, unverified.
 */
const FeedbackEventCreateBodySchema = z.strictObject({
  id: z.uuid().optional(),
  kind: z.enum(['note', 'direct-change', 'redo', 'approve']),
  text: z.string().max(5000).optional().default(''),
  // Standalone feedback lines name the edit by folder and the author
  // by a free id (audit B1), so these are strings, not UUIDs.
  editId: z.string().min(1).max(1000).optional(),
  formatId: z.string().min(1).max(200).optional(),
  station: z.string().min(1).max(200).optional(),
  authorId: z.string().min(1).max(200).optional(),
  range: z
    .strictObject({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
    .refine((range) => range.end > range.start, {
      error: 'range end must be after range start',
    })
    .optional(),
  // A free topic string: standalone writers are not limited to the
  // note-topic enum (audit B1).
  topic: z.string().min(1).max(200).optional(),
  responseDiff: z.record(z.string(), z.unknown()).optional(),
  outcome: z.enum(['approved-next', 'changed-again', 'pending']).optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
});

/** Proposal kinds (section 11 `proposals.kind`), shared by body and result. */
const PROPOSAL_KINDS = [
  'preset',
  'playbook',
  'golden',
  'skill',
  'judge-rubric',
  'block-request',
  'engine-issue',
] as const;

/** Proposal create body (section 11 `proposals.kind`). */
const ProposalCreateBodySchema = z.strictObject({
  kind: z.enum(PROPOSAL_KINDS),
  title: z.string().min(1).max(300),
  change: z.record(z.string(), z.unknown()),
  formatId: z.uuid().optional(),
});

/** Proposal decide body: owner-only decision with an optional note. */
const ProposalDecideBodySchema = z.strictObject({
  decision: z.enum(['approved', 'rejected', 'changes']),
  note: z.string().max(2000).optional(),
});

/** Format create body (`formats.kind` of section 11). */
const FormatCreateBodySchema = z.strictObject({
  workspaceId: z.uuid(),
  creatorId: z.uuid(),
  kind: z.enum(['reel', 'story', 'youtube']),
});

/**
 * Format-version create body: the new preset plus why it changed.
 * The preset is the shared `PresetSchema` from `@cutroom/schema`,
 * so a format version accepts exactly what a preset file accepts.
 */
const FormatVersionCreateBodySchema = z.strictObject({
  preset: PresetSchema,
  reason: z.string().min(1).max(2000),
});

/** Action execute body: the action registry input (P9.09 owns actions). */
const ActionExecuteBodySchema = z.strictObject({
  input: z.record(z.string(), z.unknown()).optional(),
});

/** Command-box body: typed text plus the page it was typed on. */
const CommandBodySchema = z.strictObject({
  text: z.string().min(1).max(2000),
  pageContext: z.record(z.string(), z.unknown()).optional(),
});

/** Jobs list query: optionally only one edit's jobs. */
const JobsQuerySchema = z.strictObject({
  edit: z.uuid().optional(),
});

/**
 * Success-result schemas (section 11 rows and section 12 notes).
 * Every route declares one below, so the OpenAPI `200` envelope and
 * the contract tests always have a result shape to check. Handlers
 * that belong to later P9 tasks still answer `CR-E0001` today; their
 * declared result is the contract their task implements against.
 * Field names are the camelCase forms of the section 11 columns.
 */

/** One stored id in a result (UUID, as section 11 rows carry). */
const ResultIdSchema = z.uuid();

/** One stored time in a result (ISO 8601, as the API serializes dates). */
const ResultDateTimeSchema = z.iso.datetime({ offset: true });

/** A SHA-256 digest in a result, as 64 lowercase hex characters. */
const Sha256ResultSchema = z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256 hex digest');

/**
 * Builds the list-result schema every list route answers with: one
 * named array field holding the listed rows.
 *
 * @param key - The result field name, for example `projects`.
 * @param item - Schema of one listed row.
 * @returns The list result schema.
 */
function listResultSchema(key: string, item: z.ZodType): z.ZodType {
  return z.strictObject({ [key]: z.array(item) });
}

/** An empty result: routes that answer with bytes or a protocol stream, never a JSON body. */
const EmptyResultSchema = z.strictObject({});

/** One project row (`projects`, section 11). */
const ProjectResultSchema = z.strictObject({
  id: ResultIdSchema,
  workspaceId: ResultIdSchema,
  name: z.string(),
  priority: z.enum(PROJECT_PRIORITIES),
  dailySlotSeconds: z.number().int().positive().nullable(),
  archivedAt: ResultDateTimeSchema.nullable(),
});

/**
 * One inbox row (P9.11): a station awaiting this caller, with its
 * project priority, edit deadline and learned review-time estimate.
 */
const InboxItemResultSchema = z.strictObject({
  id: ResultIdSchema,
  editId: ResultIdSchema,
  projectId: ResultIdSchema,
  name: StationNameSchema,
  state: StationStateSchema,
  assigneeId: ResultIdSchema.nullable(),
  rounds: z.number().int().nonnegative(),
  priority: z.enum(PROJECT_PRIORITIES),
  deadline: ResultDateTimeSchema.nullable(),
  waitingSince: ResultDateTimeSchema,
  estimatedReviewSeconds: z.number().int().nonnegative(),
});

/** One project membership (`project_members`, section 11). */
const MemberResultSchema = z.strictObject({
  userId: ResultIdSchema,
  role: ProjectRoleSchema,
});

/** One edit row (`edits`, section 11). */
const EditResultSchema = z.strictObject({
  id: ResultIdSchema,
  projectId: ResultIdSchema,
  formatId: ResultIdSchema.nullable(),
  title: z.string(),
  state: z.enum(['intake', 'in-line', 'done', 'archived']),
  deadline: ResultDateTimeSchema.nullable(),
  createdBy: z.string().min(1),
});

/** One edit version row (`edit_versions`, section 11). */
const EditVersionResultSchema = z.strictObject({
  id: ResultIdSchema,
  editId: ResultIdSchema,
  parentId: ResultIdSchema.nullable(),
  specSha256: Sha256ResultSchema,
  author: z.string().min(1),
  reason: z.string(),
  createdAt: ResultDateTimeSchema,
});

/** One station row (`stations`, section 11), with its frozen state machine. */
const StationResultSchema = z.strictObject({
  id: ResultIdSchema,
  editId: ResultIdSchema,
  name: StationNameSchema,
  state: StationStateSchema,
  assigneeId: ResultIdSchema.nullable(),
  rounds: z.number().int().nonnegative(),
});

/** One station hold (`station_holds`, section 11; `contracts/stations.ts`). */
const StationHoldResultSchema = z.strictObject({
  stationId: ResultIdSchema,
  userId: ResultIdSchema,
  acquiredAt: ResultDateTimeSchema,
  renewedAt: ResultDateTimeSchema,
  expiresAt: ResultDateTimeSchema,
});

/** The station after a direct change, with the new version it wrote. */
const DirectChangeResultSchema = z.strictObject({
  station: StationResultSchema,
  versionId: ResultIdSchema,
});

/** One declared upload (`uploads`, section 11): its row and tus session. */
const UploadCreateResultSchema = z.strictObject({
  id: ResultIdSchema,
  tusId: z.string().min(1),
});

/** One job row (`jobs`, section 11), narrowed to the queue-facing fields. */
const JobResultSchema = z.strictObject({
  id: ResultIdSchema,
  pool: z.enum(['heavy', 'render', 'light', 'agent']),
  kind: z.string().min(1),
  state: z.enum(['queued', 'leased', 'done', 'failed', 'cancelled']),
  attempts: z.number().int().nonnegative(),
});

/** One issue row (`issues`, section 11), narrowed to the list-facing fields. */
const IssueResultSchema = z.strictObject({
  id: ResultIdSchema,
  fingerprint: z.string().min(1),
  title: z.string(),
  state: z.enum(['open', 'fix', 'wontfix', 'duplicate', 'needs-info', 'fixed', 'regressed']),
  count: z.number().int().nonnegative(),
});

/** One learning proposal row (`proposals`, section 11). */
const ProposalResultSchema = z.strictObject({
  id: ResultIdSchema,
  kind: z.enum(PROPOSAL_KINDS),
  title: z.string(),
  state: z.enum(['draft', 'evaluating', 'ready', 'approved', 'rejected', 'changes']),
  formatId: ResultIdSchema.nullable(),
});

/** One format row (`formats`, section 11). */
const FormatResultSchema = z.strictObject({
  id: ResultIdSchema,
  workspaceId: ResultIdSchema,
  creatorId: ResultIdSchema,
  kind: z.enum(['reel', 'story', 'youtube']),
  currentVersionId: ResultIdSchema.nullable(),
});

/** One format version row (`format_versions`, section 11); its preset is a full preset. */
const FormatVersionResultSchema = z.strictObject({
  id: ResultIdSchema,
  formatId: ResultIdSchema,
  preset: PresetSchema,
  reason: z.string(),
  createdAt: ResultDateTimeSchema,
});

/** One registered action with its input JSON Schema (section 12). */
const ActionSummaryResultSchema = z.strictObject({
  name: z.string().min(1),
  inputSchema: z.record(z.string(), z.unknown()),
});

/** One proposed action the command box returns (section 12). */
const ProposedActionResultSchema = z.strictObject({
  name: z.string().min(1),
  input: z.record(z.string(), z.unknown()).optional(),
});

/** Factory metrics result: named numeric series (P9.10 owns the keys). */
const MetricsResultSchema = z.strictObject({
  metrics: z.record(z.string(), z.number()),
});

/**
 * Every section 12 route, in the order the architecture lists them.
 * Minimum roles follow F-104 and the factory permission lines: a
 * viewer reads, an operator writes/uploads/notes/direct-changes, an
 * approver approves and decides reviews, an owner manages members,
 * formats and proposals; an admin passes every minimum.
 */
export const ROUTES: readonly RouteDefinition[] = [
  {
    id: 'health',
    method: 'GET',
    path: '/api/health',
    summary: 'Server health (public).',
    minimumRole: 'public',
    resultSchema: HealthResultSchema,
  },
  {
    id: 'auth.login',
    method: 'POST',
    path: '/api/auth/login',
    summary: 'Sign in with account name and password; sets the session cookie.',
    minimumRole: 'public',
    bodySchema: LoginBodySchema,
    resultSchema: LoginResultSchema,
  },
  {
    id: 'auth.logout',
    method: 'POST',
    path: '/api/auth/logout',
    summary: 'End the callers session and clear its cookie.',
    minimumRole: 'signed-in',
    bodySchema: EmptyBodySchema,
    resultSchema: LogoutResultSchema,
  },
  {
    id: 'me.inbox',
    method: 'GET',
    path: '/api/me/inbox',
    summary: 'The callers inbox: stations waiting on them (P9.11).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('stations', InboxItemResultSchema),
  },
  {
    id: 'projects.list',
    method: 'GET',
    path: '/api/projects',
    summary: 'List projects (P9.11).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('projects', ProjectResultSchema),
  },
  {
    id: 'projects.create',
    method: 'POST',
    path: '/api/projects',
    summary: 'Create a project (P9.11).',
    minimumRole: 'operator',
    bodySchema: ProjectCreateBodySchema,
    resultSchema: ProjectResultSchema,
  },
  {
    id: 'projects.members.list',
    method: 'GET',
    path: '/api/projects/:id/members',
    summary: 'List one projects members (P9.11).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('members', MemberResultSchema),
  },
  {
    id: 'projects.members.add',
    method: 'POST',
    path: '/api/projects/:id/members',
    summary: 'Add a project member with a role; owner only (P9.11).',
    minimumRole: 'owner',
    bodySchema: MemberAddBodySchema,
    resultSchema: MemberResultSchema,
  },
  {
    id: 'edits.list',
    method: 'GET',
    path: '/api/edits',
    summary: 'List edits (P9.11).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('edits', EditResultSchema),
  },
  {
    id: 'edits.create',
    method: 'POST',
    path: '/api/edits',
    summary: 'Create an edit in a project (P9.11).',
    minimumRole: 'operator',
    bodySchema: EditCreateBodySchema,
    resultSchema: EditResultSchema,
  },
  {
    id: 'edits.get',
    method: 'GET',
    path: '/api/edits/:id',
    summary: 'One edit with its current state (P9.11).',
    minimumRole: 'viewer',
    resultSchema: EditResultSchema,
  },
  {
    id: 'edits.versions.list',
    method: 'GET',
    path: '/api/edits/:id/versions',
    summary: 'Version history of one edit (P9.13).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('versions', EditVersionResultSchema),
  },
  {
    id: 'edits.stations.list',
    method: 'GET',
    path: '/api/edits/:id/stations',
    summary: 'Stations of one edit (P9.09).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('stations', StationResultSchema),
  },
  {
    id: 'stations.hold',
    method: 'POST',
    path: '/api/stations/:id/hold',
    summary: 'Take or renew a station hold (P9.09).',
    minimumRole: 'operator',
    bodySchema: EmptyBodySchema,
    resultSchema: StationHoldResultSchema,
  },
  {
    id: 'stations.release',
    method: 'POST',
    path: '/api/stations/:id/release',
    summary: 'Release a station hold (P9.09).',
    minimumRole: 'operator',
    bodySchema: EmptyBodySchema,
    resultSchema: StationResultSchema,
  },
  {
    id: 'stations.approve',
    method: 'POST',
    path: '/api/stations/:id/approve',
    summary: 'Approve a station draft; approver or above (P9.09).',
    minimumRole: 'approver',
    bodySchema: ReasonBodySchema,
    resultSchema: StationResultSchema,
  },
  {
    id: 'stations.request-changes',
    method: 'POST',
    path: '/api/stations/:id/request-changes',
    summary: 'Send a station back with changes requested (P9.09).',
    minimumRole: 'approver',
    bodySchema: ReasonBodySchema,
    resultSchema: StationResultSchema,
  },
  {
    id: 'stations.redo',
    method: 'POST',
    path: '/api/stations/:id/redo',
    summary: 'Redo a station draft from scratch (P9.09).',
    minimumRole: 'approver',
    bodySchema: ReasonBodySchema,
    resultSchema: StationResultSchema,
  },
  {
    id: 'stations.direct-change',
    method: 'POST',
    path: '/api/stations/:id/direct-change',
    summary: 'Apply a small direct change to a station (P9.09).',
    minimumRole: 'operator',
    bodySchema: DirectChangeBodySchema,
    resultSchema: DirectChangeResultSchema,
  },
  {
    id: 'stations.notes.create',
    method: 'POST',
    path: '/api/stations/:id/notes',
    summary: 'Add a note to a station (P9.09).',
    minimumRole: 'operator',
    bodySchema: NoteInputSchema,
    resultSchema: NoteSchema,
  },
  {
    id: 'stations.notes.list',
    method: 'GET',
    path: '/api/stations/:id/notes',
    summary: 'Notes of one station (P9.09).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('notes', NoteSchema),
  },
  {
    id: 'uploads.create',
    method: 'POST',
    path: '/api/uploads',
    summary: 'Declare an upload and get its tus session (P9.06).',
    minimumRole: 'operator',
    bodySchema: UploadCreateBodySchema,
    resultSchema: UploadCreateResultSchema,
  },
  {
    id: 'uploads.tus',
    method: 'POST',
    path: '/api/uploads/tus/*',
    summary: 'tus resumable upload chunk endpoint (P9.06).',
    minimumRole: 'operator',
    // tus answers with protocol headers, never an envelope result.
    resultSchema: EmptyResultSchema,
  },
  {
    id: 'media.get',
    method: 'GET',
    path: '/api/media/:sha256',
    summary: 'Read one media object by SHA-256, with Range support (P9.06).',
    minimumRole: 'viewer',
    // Media answers with bytes (Range), never an envelope result.
    resultSchema: EmptyResultSchema,
  },
  {
    id: 'jobs.list',
    method: 'GET',
    path: '/api/jobs',
    summary: 'List jobs, optionally for one edit (P9.04).',
    minimumRole: 'viewer',
    querySchema: JobsQuerySchema,
    resultSchema: listResultSchema('jobs', JobResultSchema),
  },
  {
    id: 'jobs.cancel',
    method: 'POST',
    path: '/api/jobs/:id/cancel',
    summary: 'Cancel one queued or leased job (P9.04).',
    minimumRole: 'operator',
    bodySchema: ReasonBodySchema,
    resultSchema: JobResultSchema,
  },
  {
    id: 'issues.list',
    method: 'GET',
    path: '/api/issues',
    summary: 'List issues (P13).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('issues', IssueResultSchema),
  },
  {
    id: 'issues.verdict',
    method: 'POST',
    path: '/api/issues/:id/verdict',
    summary: 'Record a verdict on one issue (P13).',
    minimumRole: 'approver',
    bodySchema: IssueVerdictBodySchema,
    resultSchema: IssueResultSchema,
  },
  {
    id: 'issues.events.create',
    method: 'POST',
    path: '/api/issue-events',
    summary: 'Report one issue event (sync and flag button).',
    minimumRole: 'operator',
    bodySchema: IssueEventCreateBodySchema,
    resultSchema: z.strictObject({ id: ResultIdSchema }),
  },
  {
    id: 'feedback-events.create',
    method: 'POST',
    path: '/api/feedback-events',
    summary: 'Report one feedback event (sync).',
    minimumRole: 'operator',
    bodySchema: FeedbackEventCreateBodySchema,
    resultSchema: z.strictObject({ id: ResultIdSchema }),
  },
  {
    id: 'proposals.list',
    method: 'GET',
    path: '/api/proposals',
    summary: 'List learning proposals (P13).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('proposals', ProposalResultSchema),
  },
  {
    id: 'proposals.create',
    method: 'POST',
    path: '/api/proposals',
    summary: 'Draft one learning proposal (P13).',
    minimumRole: 'operator',
    bodySchema: ProposalCreateBodySchema,
    resultSchema: ProposalResultSchema,
  },
  {
    id: 'proposals.decide',
    method: 'POST',
    path: '/api/proposals/:id/decide',
    summary: 'Decide a proposal; owner only (P13).',
    minimumRole: 'owner',
    bodySchema: ProposalDecideBodySchema,
    resultSchema: ProposalResultSchema,
  },
  {
    id: 'formats.list',
    method: 'GET',
    path: '/api/formats',
    summary: 'List formats (P9.13).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('formats', FormatResultSchema),
  },
  {
    id: 'formats.create',
    method: 'POST',
    path: '/api/formats',
    summary: 'Create a format; owner only (P9.13).',
    minimumRole: 'owner',
    bodySchema: FormatCreateBodySchema,
    resultSchema: FormatResultSchema,
  },
  {
    id: 'formats.versions.list',
    method: 'GET',
    path: '/api/formats/:id/versions',
    summary: 'List versions of one format (P9.13).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('versions', FormatVersionResultSchema),
  },
  {
    id: 'formats.versions.create',
    method: 'POST',
    path: '/api/formats/:id/versions',
    summary: 'Publish a new format version; owner only (P9.13).',
    minimumRole: 'owner',
    bodySchema: FormatVersionCreateBodySchema,
    resultSchema: FormatVersionResultSchema,
  },
  {
    id: 'versions.undo',
    method: 'POST',
    path: '/api/versions/:id/undo',
    summary: 'Undo to a versions parent as a new version (P9.13).',
    minimumRole: 'operator',
    bodySchema: EmptyBodySchema,
    resultSchema: EditVersionResultSchema,
  },
  {
    id: 'actions.list',
    method: 'GET',
    path: '/api/actions',
    summary: 'The action registry with its schemas (P9.09).',
    minimumRole: 'viewer',
    resultSchema: listResultSchema('actions', ActionSummaryResultSchema),
  },
  {
    id: 'actions.execute',
    method: 'POST',
    path: '/api/actions/:name',
    summary: 'Run one registered action directly or through an agent (P9.09).',
    minimumRole: 'operator',
    bodySchema: ActionExecuteBodySchema,
    // Section 12: executing an action returns the action id.
    resultSchema: z.strictObject({ actionId: ResultIdSchema }),
  },
  {
    id: 'command.execute',
    method: 'POST',
    path: '/api/command',
    summary: 'Command box: propose actions for typed text (P9.09).',
    minimumRole: 'operator',
    bodySchema: CommandBodySchema,
    resultSchema: listResultSchema('actions', ProposedActionResultSchema),
  },
  {
    id: 'metrics',
    method: 'GET',
    path: '/api/metrics',
    summary: 'Factory metrics for the dashboard (P9.10).',
    minimumRole: 'operator',
    resultSchema: MetricsResultSchema,
  },
  {
    id: 'events',
    method: 'GET',
    path: '/api/events',
    summary: 'Server-Sent Events stream (P9.08).',
    minimumRole: 'viewer',
    // The event stream answers with SSE frames, never an envelope result.
    resultSchema: EmptyResultSchema,
  },
];
