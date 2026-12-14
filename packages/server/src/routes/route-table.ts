import { z } from 'zod';

import { NoteInputSchema, PROJECT_PRIORITIES, ProjectRoleSchema } from '@cutroom/schema';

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
  /** Zod schema for the envelope `result` of a built handler. */
  resultSchema?: z.ZodType;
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
const LoginResultSchema = z.strictObject({
  user: z.strictObject({
    id: z.string(),
    name: z.string(),
    displayName: z.string(),
    role: ProjectRoleSchema,
    isAdmin: z.boolean(),
    disabled: z.boolean(),
  }),
  csrfToken: z.string().min(1),
  expiresAt: z.string(),
});

/** Health result: the server answers, nothing more is promised yet. */
const HealthResultSchema = z.strictObject({ status: z.literal('ok') });

/** Create-project body: name required, priority defaults to normal. */
const ProjectCreateBodySchema = z.strictObject({
  name: z.string().min(1).max(200),
  priority: z.enum(PROJECT_PRIORITIES).optional(),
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
 * Direct-change body (factory section 3.1): the change kind is checked
 * here; kind-specific fields are validated by the stations task (P9.09)
 * against the full `DirectChange` union.
 */
const DirectChangeBodySchema = z.strictObject({
  change: z.looseObject({
    kind: z.enum(['take', 'caption-text', 'cut-nudge', 'cue-toggle']),
  }),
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

/** Issue-event create body (sync and the app flag button, section 16). */
const IssueEventCreateBodySchema = z.strictObject({
  source: z.enum(['run', 'qa', 'judge', 'agent', 'person', 'sync']),
  kind: z.string().min(1).max(200),
  text: z.string().min(1).max(5000),
  fingerprint: z.string().max(200).optional(),
  editId: z.uuid().optional(),
});

/** Feedback-event create body (the sync shape of section 11). */
const FeedbackEventCreateBodySchema = z.strictObject({
  kind: z.enum(['note', 'direct-change', 'redo', 'approve']),
  text: z.string().max(5000).optional().default(''),
  editId: z.uuid().optional(),
  formatId: z.uuid().optional(),
});

/** Proposal create body (section 11 `proposals.kind`). */
const ProposalCreateBodySchema = z.strictObject({
  kind: z.enum([
    'preset',
    'playbook',
    'golden',
    'skill',
    'judge-rubric',
    'block-request',
    'engine-issue',
  ]),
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

/** Format-version create body: the new preset plus why it changed. */
const FormatVersionCreateBodySchema = z.strictObject({
  preset: z.record(z.string(), z.unknown()),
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
  },
  {
    id: 'me.inbox',
    method: 'GET',
    path: '/api/me/inbox',
    summary: 'The callers inbox: stations waiting on them (P9.11).',
    minimumRole: 'viewer',
  },
  {
    id: 'projects.list',
    method: 'GET',
    path: '/api/projects',
    summary: 'List projects (P9.11).',
    minimumRole: 'viewer',
  },
  {
    id: 'projects.create',
    method: 'POST',
    path: '/api/projects',
    summary: 'Create a project (P9.11).',
    minimumRole: 'operator',
    bodySchema: ProjectCreateBodySchema,
  },
  {
    id: 'projects.members.list',
    method: 'GET',
    path: '/api/projects/:id/members',
    summary: 'List one projects members (P9.11).',
    minimumRole: 'viewer',
  },
  {
    id: 'projects.members.add',
    method: 'POST',
    path: '/api/projects/:id/members',
    summary: 'Add a project member with a role; owner only (P9.11).',
    minimumRole: 'owner',
    bodySchema: MemberAddBodySchema,
  },
  {
    id: 'edits.list',
    method: 'GET',
    path: '/api/edits',
    summary: 'List edits (P9.11).',
    minimumRole: 'viewer',
  },
  {
    id: 'edits.create',
    method: 'POST',
    path: '/api/edits',
    summary: 'Create an edit in a project (P9.11).',
    minimumRole: 'operator',
    bodySchema: EditCreateBodySchema,
  },
  {
    id: 'edits.get',
    method: 'GET',
    path: '/api/edits/:id',
    summary: 'One edit with its current state (P9.11).',
    minimumRole: 'viewer',
  },
  {
    id: 'edits.versions.list',
    method: 'GET',
    path: '/api/edits/:id/versions',
    summary: 'Version history of one edit (P9.13).',
    minimumRole: 'viewer',
  },
  {
    id: 'edits.stations.list',
    method: 'GET',
    path: '/api/edits/:id/stations',
    summary: 'Stations of one edit (P9.09).',
    minimumRole: 'viewer',
  },
  {
    id: 'stations.hold',
    method: 'POST',
    path: '/api/stations/:id/hold',
    summary: 'Take or renew a station hold (P9.09).',
    minimumRole: 'operator',
    bodySchema: EmptyBodySchema,
  },
  {
    id: 'stations.release',
    method: 'POST',
    path: '/api/stations/:id/release',
    summary: 'Release a station hold (P9.09).',
    minimumRole: 'operator',
    bodySchema: EmptyBodySchema,
  },
  {
    id: 'stations.approve',
    method: 'POST',
    path: '/api/stations/:id/approve',
    summary: 'Approve a station draft; approver or above (P9.09).',
    minimumRole: 'approver',
    bodySchema: ReasonBodySchema,
  },
  {
    id: 'stations.request-changes',
    method: 'POST',
    path: '/api/stations/:id/request-changes',
    summary: 'Send a station back with changes requested (P9.09).',
    minimumRole: 'approver',
    bodySchema: ReasonBodySchema,
  },
  {
    id: 'stations.redo',
    method: 'POST',
    path: '/api/stations/:id/redo',
    summary: 'Redo a station draft from scratch (P9.09).',
    minimumRole: 'approver',
    bodySchema: ReasonBodySchema,
  },
  {
    id: 'stations.direct-change',
    method: 'POST',
    path: '/api/stations/:id/direct-change',
    summary: 'Apply a small direct change to a station (P9.09).',
    minimumRole: 'operator',
    bodySchema: DirectChangeBodySchema,
  },
  {
    id: 'stations.notes.create',
    method: 'POST',
    path: '/api/stations/:id/notes',
    summary: 'Add a note to a station (P9.09).',
    minimumRole: 'operator',
    bodySchema: NoteInputSchema,
  },
  {
    id: 'stations.notes.list',
    method: 'GET',
    path: '/api/stations/:id/notes',
    summary: 'Notes of one station (P9.09).',
    minimumRole: 'viewer',
  },
  {
    id: 'uploads.create',
    method: 'POST',
    path: '/api/uploads',
    summary: 'Declare an upload and get its tus session (P9.06).',
    minimumRole: 'operator',
    bodySchema: UploadCreateBodySchema,
  },
  {
    id: 'uploads.tus',
    method: 'POST',
    path: '/api/uploads/tus/*',
    summary: 'tus resumable upload chunk endpoint (P9.06).',
    minimumRole: 'operator',
  },
  {
    id: 'media.get',
    method: 'GET',
    path: '/api/media/:sha256',
    summary: 'Read one media object by SHA-256, with Range support (P9.06).',
    minimumRole: 'viewer',
  },
  {
    id: 'jobs.list',
    method: 'GET',
    path: '/api/jobs',
    summary: 'List jobs, optionally for one edit (P9.04).',
    minimumRole: 'viewer',
    querySchema: JobsQuerySchema,
  },
  {
    id: 'jobs.cancel',
    method: 'POST',
    path: '/api/jobs/:id/cancel',
    summary: 'Cancel one queued or leased job (P9.04).',
    minimumRole: 'operator',
    bodySchema: ReasonBodySchema,
  },
  {
    id: 'issues.list',
    method: 'GET',
    path: '/api/issues',
    summary: 'List issues (P13).',
    minimumRole: 'viewer',
  },
  {
    id: 'issues.verdict',
    method: 'POST',
    path: '/api/issues/:id/verdict',
    summary: 'Record a verdict on one issue (P13).',
    minimumRole: 'approver',
    bodySchema: IssueVerdictBodySchema,
  },
  {
    id: 'issues.events.create',
    method: 'POST',
    path: '/api/issue-events',
    summary: 'Report one issue event (sync and flag button).',
    minimumRole: 'operator',
    bodySchema: IssueEventCreateBodySchema,
  },
  {
    id: 'feedback-events.create',
    method: 'POST',
    path: '/api/feedback-events',
    summary: 'Report one feedback event (sync).',
    minimumRole: 'operator',
    bodySchema: FeedbackEventCreateBodySchema,
  },
  {
    id: 'proposals.list',
    method: 'GET',
    path: '/api/proposals',
    summary: 'List learning proposals (P13).',
    minimumRole: 'viewer',
  },
  {
    id: 'proposals.create',
    method: 'POST',
    path: '/api/proposals',
    summary: 'Draft one learning proposal (P13).',
    minimumRole: 'operator',
    bodySchema: ProposalCreateBodySchema,
  },
  {
    id: 'proposals.decide',
    method: 'POST',
    path: '/api/proposals/:id/decide',
    summary: 'Decide a proposal; owner only (P13).',
    minimumRole: 'owner',
    bodySchema: ProposalDecideBodySchema,
  },
  {
    id: 'formats.list',
    method: 'GET',
    path: '/api/formats',
    summary: 'List formats (P9.13).',
    minimumRole: 'viewer',
  },
  {
    id: 'formats.create',
    method: 'POST',
    path: '/api/formats',
    summary: 'Create a format; owner only (P9.13).',
    minimumRole: 'owner',
    bodySchema: FormatCreateBodySchema,
  },
  {
    id: 'formats.versions.list',
    method: 'GET',
    path: '/api/formats/:id/versions',
    summary: 'List versions of one format (P9.13).',
    minimumRole: 'viewer',
  },
  {
    id: 'formats.versions.create',
    method: 'POST',
    path: '/api/formats/:id/versions',
    summary: 'Publish a new format version; owner only (P9.13).',
    minimumRole: 'owner',
    bodySchema: FormatVersionCreateBodySchema,
  },
  {
    id: 'versions.undo',
    method: 'POST',
    path: '/api/versions/:id/undo',
    summary: 'Undo to a versions parent as a new version (P9.13).',
    minimumRole: 'operator',
    bodySchema: EmptyBodySchema,
  },
  {
    id: 'actions.list',
    method: 'GET',
    path: '/api/actions',
    summary: 'The action registry with its schemas (P9.09).',
    minimumRole: 'viewer',
  },
  {
    id: 'actions.execute',
    method: 'POST',
    path: '/api/actions/:name',
    summary: 'Run one registered action directly or through an agent (P9.09).',
    minimumRole: 'operator',
    bodySchema: ActionExecuteBodySchema,
  },
  {
    id: 'command.execute',
    method: 'POST',
    path: '/api/command',
    summary: 'Command box: propose actions for typed text (P9.09).',
    minimumRole: 'operator',
    bodySchema: CommandBodySchema,
  },
  {
    id: 'metrics',
    method: 'GET',
    path: '/api/metrics',
    summary: 'Factory metrics for the dashboard (P9.10).',
    minimumRole: 'operator',
  },
  {
    id: 'events',
    method: 'GET',
    path: '/api/events',
    summary: 'Server-Sent Events stream (P9.08).',
    minimumRole: 'viewer',
  },
];
