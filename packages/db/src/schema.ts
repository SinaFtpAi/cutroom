import type { ColumnType, Generated, JSONColumnType } from 'kysely';

import type {
  Actor,
  NoteScope,
  NoteTopic,
  ProjectPriority,
  ProjectRole,
  StationEventKind,
  StationName,
  StationState,
} from '@cutwright/schema';

/**
 * Kysely table types for the server database (`plan/architecture.md`
 * section 11, migrations `packages/db/migrations/0001` to `0003`). Column
 * names stay snake case, as in SQL. Frozen by the contract freeze; a unit
 * test keeps every table and column here in step with the migrations, so
 * a migration that adds a column must add it here too.
 *
 * Driver notes (`pg`): `timestamptz` reads as `Date`; `bigint` reads as a
 * decimal string (it can exceed `Number.MAX_SAFE_INTEGER`); `jsonb` reads
 * parsed and is written as a JSON string (`JSON.stringify`), because `pg`
 * would turn a JavaScript array into a Postgres array, not JSON.
 */

/**
 * Any JSON value as `jsonb` stores it.
 */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * A JSON object, the shape of most open `jsonb` columns.
 */
export type JsonObject = Record<string, JsonValue>;

/** A required `timestamptz` column. */
type Timestamp = ColumnType<Date, Date | string, Date | string>;

/** A `timestamptz NOT NULL DEFAULT now()` column. */
type TimestampDefaultNow = ColumnType<Date, Date | string | undefined, Date | string>;

/** A nullable `timestamptz` column. */
type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;

/** A `bigint` column; `pg` reads it as a decimal string. */
type Int8 = ColumnType<string, bigint | number | string, bigint | number | string>;

/** A nullable `bigint` column. */
type NullableInt8 = ColumnType<
  string | null,
  bigint | number | string | null | undefined,
  bigint | number | string | null
>;

/** A `jsonb` column with a default: optional on insert. */
type JsonWithDefault<T extends object | null> = JSONColumnType<T, string | undefined>;

/** A nullable `jsonb` column. */
type NullableJson<T extends object | null> = JSONColumnType<
  T | null,
  string | null | undefined,
  string | null
>;

/** A frame range in a `jsonb` column: end exclusive, like `FrameRange` in core. */
export interface JsonFrameRange {
  start: number;
  end: number;
}

/**
 * The rank stored in `jobs.priority` for each project priority, so the
 * claim query's `ORDER BY priority DESC` sorts by urgency (section 13).
 */
export const PROJECT_PRIORITY_RANK: Readonly<Record<ProjectPriority, number>> = {
  urgent: 3,
  high: 2,
  normal: 1,
  low: 0,
};

// ---------------------------------------------------------------------------
// 0001: people, projects, formats, edits, versions, stations and notes.

export interface UsersTable {
  id: string;
  name: string;
  display_name: string;
  /** argon2id PHC string; null for accounts an auth extension owns. */
  password_hash: string | null;
  is_admin: Generated<boolean>;
  created_at: TimestampDefaultNow;
  disabled_at: NullableTimestamp;
}

export interface SessionsTable {
  /** SHA-256 (hex) of the session token, never the token itself. */
  id: string;
  user_id: string;
  created_at: TimestampDefaultNow;
  expires_at: Timestamp;
  last_seen_at: TimestampDefaultNow;
}

export interface WorkspacesTable {
  id: string;
  name: string;
  created_at: TimestampDefaultNow;
}

export interface ProjectsTable {
  id: string;
  name: string;
  workspace_id: string;
  priority: Generated<ProjectPriority>;
  daily_slot_seconds: number | null;
  created_by: string;
  created_at: TimestampDefaultNow;
  archived_at: NullableTimestamp;
}

export interface ProjectMembersTable {
  project_id: string;
  user_id: string;
  role: ProjectRole;
}

export interface CreatorsTable {
  id: string;
  workspace_id: string;
  slug: string;
  display_name: string;
  handle: string | null;
  /** Imported profile text by file name. */
  profile: JsonWithDefault<Record<string, string>>;
}

export interface FormatsTable {
  id: string;
  workspace_id: string;
  creator_id: string;
  kind: 'reel' | 'story' | 'youtube';
  current_version_id: string | null;
}

export interface FormatVersionsTable {
  id: string;
  format_id: string;
  preset: JSONColumnType<JsonObject>;
  playbook: Generated<string>;
  rubric: Generated<string>;
  stations: StationName[];
  author: Actor;
  reason: string;
  proposal_id: string | null;
  created_at: TimestampDefaultNow;
}

export interface EditsTable {
  id: string;
  project_id: string;
  format_id: string;
  title: string;
  deadline: NullableTimestamp;
  state: Generated<'intake' | 'in-line' | 'done' | 'archived'>;
  created_by: string;
  created_at: TimestampDefaultNow;
}

export interface EditVersionsTable {
  id: string;
  edit_id: string;
  parent_id: string | null;
  spec_sha256: string;
  spec: JSONColumnType<JsonObject>;
  script: NullableJson<JsonObject>;
  author: Actor;
  reason: string;
  created_at: TimestampDefaultNow;
}

export interface ActionsTable {
  id: string;
  name: string;
  actor: `user:${string}` | `agent:${string}`;
  project_id: string | null;
  edit_id: string | null;
  input: JsonWithDefault<JsonObject>;
  mode: 'direct' | 'agent';
  state: Generated<'proposed' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled'>;
  plan: NullableJson<JsonObject>;
  result: NullableJson<JsonObject>;
  agent_run_id: string | null;
  created_at: TimestampDefaultNow;
}

export interface StationsTable {
  id: string;
  edit_id: string;
  name: StationName;
  ordinal: number;
  state: Generated<StationState>;
  assignee_id: string | null;
  draft_version_id: string | null;
  approved_version_id: string | null;
  /** Asset key to SHA-256, stored on approval. */
  output_hashes: JsonWithDefault<Record<string, string>>;
  rounds: Generated<number>;
}

export interface StationEventsTable {
  id: string;
  station_id: string;
  /** Null only for the row that creates the station. */
  from_state: StationState | null;
  to_state: StationState;
  /** Null only for the row that creates the station. */
  event: StationEventKind | null;
  actor: Actor;
  reason: Generated<string>;
  changed_ranges: NullableJson<JsonFrameRange[]>;
  at: TimestampDefaultNow;
}

export interface StationHoldsTable {
  station_id: string;
  user_id: string;
  acquired_at: TimestampDefaultNow;
  renewed_at: TimestampDefaultNow;
  expires_at: Timestamp;
}

export interface NotesTable {
  id: string;
  station_id: string;
  author_id: string;
  scope: NoteScope;
  start_frame: number | null;
  end_frame: number | null;
  ref: string | null;
  topic: NoteTopic | null;
  text: string;
  resolved_by_version_id: string | null;
  created_at: TimestampDefaultNow;
}

/** Reserved (D-26): only the key and creation time are frozen. */
export interface PublicationsTable {
  id: string;
  created_at: TimestampDefaultNow;
}

/** Reserved (D-26): only the key, the publication and creation time are frozen. */
export interface PostMetricsTable {
  id: string;
  publication_id: string;
  created_at: TimestampDefaultNow;
}

// ---------------------------------------------------------------------------
// 0002: the job queue, run state, the media store and uploads.

export interface JobsTable {
  id: string;
  pool: 'heavy' | 'render' | 'light' | 'agent';
  kind: string;
  edit_id: string | null;
  project_id: string | null;
  /** {@link PROJECT_PRIORITY_RANK} of the project priority. */
  priority: Generated<number>;
  deadline: NullableTimestamp;
  background: Generated<boolean>;
  payload: JsonWithDefault<JsonObject>;
  state: Generated<'queued' | 'leased' | 'done' | 'failed' | 'cancelled'>;
  attempts: Generated<number>;
  lease_owner: string | null;
  lease_expires_at: NullableTimestamp;
  not_before: TimestampDefaultNow;
  eta_seconds: number | null;
  created_at: TimestampDefaultNow;
}

export interface RunsTable {
  id: string;
  edit_id: string;
  edit_version_id: string | null;
  job_id: string | null;
  plan_hash: string;
  started_at: TimestampDefaultNow;
  ended_at: NullableTimestamp;
}

export interface RunNodesTable {
  run_id: string;
  node_id: string;
  kind: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'waiting-human' | 'skipped';
  cache_hit: Generated<boolean>;
  started_at: NullableTimestamp;
  ended_at: NullableTimestamp;
  peak_mb: number | null;
}

export interface MediaObjectsTable {
  sha256: string;
  bytes: Int8;
  mime: string;
  path: string;
  ref_count: Generated<number>;
  created_at: TimestampDefaultNow;
}

export interface UploadsTable {
  id: string;
  edit_id: string;
  user_id: string;
  tus_id: string;
  bytes_expected: Int8;
  bytes_received: ColumnType<
    string,
    bigint | number | string | undefined,
    bigint | number | string
  >;
  media_sha256: string | null;
  state: Generated<'receiving' | 'complete' | 'failed' | 'cancelled'>;
  created_at: TimestampDefaultNow;
}

export interface RenderChunksTable {
  edit_version_id: string;
  profile: string;
  start_frame: number;
  end_frame: number;
  inputs_sha256: string;
  media_sha256: string;
}

// ---------------------------------------------------------------------------
// 0003: agents, feedback, issues, proposals, the judge, golden items and
// notifications.

export interface AgentRunsTable {
  id: string;
  job_id: string;
  role: 'station' | 'judge' | 'learning' | 'triage';
  /** A built-in adapter name or an agent extension's name. */
  adapter: string;
  model: string;
  account: string;
  station_id: string | null;
  input_bundle_sha256: string;
  output_version_id: string | null;
  tokens_in: NullableInt8;
  tokens_out: NullableInt8;
  seconds: number | null;
  /** Null while the run is in progress. */
  outcome: 'changed' | 'no-change' | 'failed' | null;
  created_at: TimestampDefaultNow;
}

export interface AgentUsageTable {
  account: string;
  provider: string;
  window: '5h' | 'day' | 'week';
  used: number;
  limit: number;
  resets_at: Timestamp;
  sampled_at: TimestampDefaultNow;
}

export interface FeedbackEventsTable {
  id: string;
  edit_id: string | null;
  format_id: string | null;
  station: StationName | null;
  kind: 'note' | 'direct-change' | 'redo' | 'approve';
  author_id: string | null;
  range: NullableJson<JsonFrameRange>;
  topic: NoteTopic | null;
  text: Generated<string>;
  response_diff: NullableJson<JsonObject>;
  outcome: Generated<'approved-next' | 'changed-again' | 'pending'>;
  created_at: TimestampDefaultNow;
}

export interface IssuesTable {
  id: string;
  fingerprint: string;
  title: string;
  code: string | null;
  node_kind: string | null;
  preset_family: string | null;
  state: Generated<'open' | 'fix' | 'wontfix' | 'duplicate' | 'needs-info' | 'fixed' | 'regressed'>;
  count: Generated<number>;
  first_seen: TimestampDefaultNow;
  last_seen: TimestampDefaultNow;
  verdict_by: string | null;
  verdict_note: string | null;
  fix_commit: string | null;
  fix_test: string | null;
  duplicate_of: string | null;
}

export interface IssueEventsTable {
  id: string;
  issue_id: string;
  source: 'run' | 'qa' | 'judge' | 'agent' | 'person' | 'sync';
  kind: string;
  edit_id: string | null;
  run_id: string | null;
  frame: number | null;
  still_media: string | null;
  text: string;
  data: JsonWithDefault<JsonObject>;
  at: TimestampDefaultNow;
}

export interface ProposalsTable {
  id: string;
  format_id: string | null;
  kind:
    'preset' | 'playbook' | 'golden' | 'skill' | 'judge-rubric' | 'block-request' | 'engine-issue';
  title: string;
  /** A structured change, or `{"diff": "<unified diff>"}` for text changes. */
  change: JSONColumnType<JsonObject>;
  evidence_event_ids: Generated<string[]>;
  state: Generated<'draft' | 'evaluating' | 'ready' | 'approved' | 'rejected' | 'changes'>;
  decided_by: string | null;
  decided_note: string | null;
  format_version_id: string | null;
  created_at: TimestampDefaultNow;
}

export interface ProposalEvalsTable {
  id: string;
  proposal_id: string;
  edit_id: string;
  station: StationName;
  metric: string;
  baseline: number | null;
  candidate: number | null;
  judge_preference: 'baseline' | 'candidate' | 'tie' | null;
}

export interface JudgeScoresTable {
  id: string;
  station_id: string;
  version_id: string;
  rubric_version: string;
  score: number;
  problems: JsonWithDefault<JsonValue[]>;
  /** Null until a person decides the station. */
  agreed_with_approver: boolean | null;
  created_at: TimestampDefaultNow;
}

export interface GoldenItemsTable {
  id: string;
  format_id: string;
  edit_id: string;
  why: string;
  added_by: string;
  created_at: TimestampDefaultNow;
  removed_at: NullableTimestamp;
}

export interface NotificationsTable {
  id: string;
  user_id: string;
  kind: string;
  ref: string | null;
  text: string;
  read_at: NullableTimestamp;
  created_at: TimestampDefaultNow;
}

/**
 * The whole database, for `new Kysely<Database>(...)` (P9.02).
 */
export interface Database {
  users: UsersTable;
  sessions: SessionsTable;
  workspaces: WorkspacesTable;
  projects: ProjectsTable;
  project_members: ProjectMembersTable;
  creators: CreatorsTable;
  formats: FormatsTable;
  format_versions: FormatVersionsTable;
  edits: EditsTable;
  edit_versions: EditVersionsTable;
  actions: ActionsTable;
  stations: StationsTable;
  station_events: StationEventsTable;
  station_holds: StationHoldsTable;
  notes: NotesTable;
  publications: PublicationsTable;
  post_metrics: PostMetricsTable;
  jobs: JobsTable;
  runs: RunsTable;
  run_nodes: RunNodesTable;
  media_objects: MediaObjectsTable;
  uploads: UploadsTable;
  render_chunks: RenderChunksTable;
  agent_runs: AgentRunsTable;
  agent_usage: AgentUsageTable;
  feedback_events: FeedbackEventsTable;
  issues: IssuesTable;
  issue_events: IssueEventsTable;
  proposals: ProposalsTable;
  proposal_evals: ProposalEvalsTable;
  judge_scores: JudgeScoresTable;
  golden_items: GoldenItemsTable;
  notifications: NotificationsTable;
}

/**
 * One table name.
 */
export type TableName = keyof Database;

/**
 * Every column of every table, as runtime data, so a unit test can check
 * the types above against the migrations without a database. The
 * `satisfies` clause rejects a misspelt column, a type test rejects a
 * column missing from this list, and a unit test rejects any difference
 * from the columns the migrations create.
 */
export const TABLE_COLUMNS = {
  users: ['id', 'name', 'display_name', 'password_hash', 'is_admin', 'created_at', 'disabled_at'],
  sessions: ['id', 'user_id', 'created_at', 'expires_at', 'last_seen_at'],
  workspaces: ['id', 'name', 'created_at'],
  projects: [
    'id',
    'name',
    'workspace_id',
    'priority',
    'daily_slot_seconds',
    'created_by',
    'created_at',
    'archived_at',
  ],
  project_members: ['project_id', 'user_id', 'role'],
  creators: ['id', 'workspace_id', 'slug', 'display_name', 'handle', 'profile'],
  formats: ['id', 'workspace_id', 'creator_id', 'kind', 'current_version_id'],
  format_versions: [
    'id',
    'format_id',
    'preset',
    'playbook',
    'rubric',
    'stations',
    'author',
    'reason',
    'proposal_id',
    'created_at',
  ],
  edits: [
    'id',
    'project_id',
    'format_id',
    'title',
    'deadline',
    'state',
    'created_by',
    'created_at',
  ],
  edit_versions: [
    'id',
    'edit_id',
    'parent_id',
    'spec_sha256',
    'spec',
    'script',
    'author',
    'reason',
    'created_at',
  ],
  actions: [
    'id',
    'name',
    'actor',
    'project_id',
    'edit_id',
    'input',
    'mode',
    'state',
    'plan',
    'result',
    'agent_run_id',
    'created_at',
  ],
  stations: [
    'id',
    'edit_id',
    'name',
    'ordinal',
    'state',
    'assignee_id',
    'draft_version_id',
    'approved_version_id',
    'output_hashes',
    'rounds',
  ],
  station_events: [
    'id',
    'station_id',
    'from_state',
    'to_state',
    'event',
    'actor',
    'reason',
    'changed_ranges',
    'at',
  ],
  station_holds: ['station_id', 'user_id', 'acquired_at', 'renewed_at', 'expires_at'],
  notes: [
    'id',
    'station_id',
    'author_id',
    'scope',
    'start_frame',
    'end_frame',
    'ref',
    'topic',
    'text',
    'resolved_by_version_id',
    'created_at',
  ],
  publications: ['id', 'created_at'],
  post_metrics: ['id', 'publication_id', 'created_at'],
  jobs: [
    'id',
    'pool',
    'kind',
    'edit_id',
    'project_id',
    'priority',
    'deadline',
    'background',
    'payload',
    'state',
    'attempts',
    'lease_owner',
    'lease_expires_at',
    'not_before',
    'eta_seconds',
    'created_at',
  ],
  runs: ['id', 'edit_id', 'edit_version_id', 'job_id', 'plan_hash', 'started_at', 'ended_at'],
  run_nodes: [
    'run_id',
    'node_id',
    'kind',
    'status',
    'cache_hit',
    'started_at',
    'ended_at',
    'peak_mb',
  ],
  media_objects: ['sha256', 'bytes', 'mime', 'path', 'ref_count', 'created_at'],
  uploads: [
    'id',
    'edit_id',
    'user_id',
    'tus_id',
    'bytes_expected',
    'bytes_received',
    'media_sha256',
    'state',
    'created_at',
  ],
  render_chunks: [
    'edit_version_id',
    'profile',
    'start_frame',
    'end_frame',
    'inputs_sha256',
    'media_sha256',
  ],
  agent_runs: [
    'id',
    'job_id',
    'role',
    'adapter',
    'model',
    'account',
    'station_id',
    'input_bundle_sha256',
    'output_version_id',
    'tokens_in',
    'tokens_out',
    'seconds',
    'outcome',
    'created_at',
  ],
  agent_usage: ['account', 'provider', 'window', 'used', 'limit', 'resets_at', 'sampled_at'],
  feedback_events: [
    'id',
    'edit_id',
    'format_id',
    'station',
    'kind',
    'author_id',
    'range',
    'topic',
    'text',
    'response_diff',
    'outcome',
    'created_at',
  ],
  issues: [
    'id',
    'fingerprint',
    'title',
    'code',
    'node_kind',
    'preset_family',
    'state',
    'count',
    'first_seen',
    'last_seen',
    'verdict_by',
    'verdict_note',
    'fix_commit',
    'fix_test',
    'duplicate_of',
  ],
  issue_events: [
    'id',
    'issue_id',
    'source',
    'kind',
    'edit_id',
    'run_id',
    'frame',
    'still_media',
    'text',
    'data',
    'at',
  ],
  proposals: [
    'id',
    'format_id',
    'kind',
    'title',
    'change',
    'evidence_event_ids',
    'state',
    'decided_by',
    'decided_note',
    'format_version_id',
    'created_at',
  ],
  proposal_evals: [
    'id',
    'proposal_id',
    'edit_id',
    'station',
    'metric',
    'baseline',
    'candidate',
    'judge_preference',
  ],
  judge_scores: [
    'id',
    'station_id',
    'version_id',
    'rubric_version',
    'score',
    'problems',
    'agreed_with_approver',
    'created_at',
  ],
  golden_items: ['id', 'format_id', 'edit_id', 'why', 'added_by', 'created_at', 'removed_at'],
  notifications: ['id', 'user_id', 'kind', 'ref', 'text', 'read_at', 'created_at'],
} as const satisfies { readonly [Table in TableName]: readonly (keyof Database[Table])[] };
