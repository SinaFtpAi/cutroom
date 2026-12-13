/**
 * Stable name of the `@cutroom/db` package: the server database schema,
 * forward-only migrations, typed queries and the job queue primitives (P9;
 * `plan/architecture.md` section 11). Only this package holds SQL.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/db' as const;

export { MIGRATIONS_DIRECTORY, MIGRATION_FILE_PATTERN, readMigrations } from './migrations.js';
export type { Migration } from './migrations.js';
export { PROJECT_PRIORITY_RANK, TABLE_COLUMNS } from './schema.js';
export type {
  ActionsTable,
  AgentRunsTable,
  AgentUsageTable,
  CreatorsTable,
  Database,
  EditsTable,
  EditVersionsTable,
  FeedbackEventsTable,
  FormatsTable,
  FormatVersionsTable,
  GoldenItemsTable,
  IssueEventsTable,
  IssuesTable,
  JobsTable,
  JsonFrameRange,
  JsonObject,
  JsonValue,
  JudgeScoresTable,
  MediaObjectsTable,
  NotesTable,
  NotificationsTable,
  PostMetricsTable,
  ProjectMembersTable,
  ProjectsTable,
  ProposalEvalsTable,
  ProposalsTable,
  PublicationsTable,
  RenderChunksTable,
  RunNodesTable,
  RunsTable,
  SessionsTable,
  StationEventsTable,
  StationHoldsTable,
  StationsTable,
  TableName,
  UploadsTable,
  UsersTable,
  WorkspacesTable,
} from './schema.js';
