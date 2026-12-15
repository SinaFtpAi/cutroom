import type { Finding } from '../../../core/src/findings.js';
import type { IssueEventSource, IssueReportKind } from '../../../schema/src/index.js';

/**
 * Issue value types and vocabularies (P13.03; `plan/architecture.md`
 * section 11 `issues` and `issue_events`, section 16 events). The
 * vocabularies mirror the database CHECK constraints and the factory
 * engine loop (`plan/factory.md` section 7).
 */

/**
 * Every state an issue row can carry (`issues.state`).
 */
export const ISSUE_STATES = [
  'open',
  'fix',
  'wontfix',
  'duplicate',
  'needs-info',
  'fixed',
  'regressed',
] as const;

/**
 * One issue state.
 */
export type IssueState = (typeof ISSUE_STATES)[number];

/**
 * States the audit shows: every issue not closed or hidden as a
 * duplicate.
 */
export const ISSUE_OPEN_STATES = ['open', 'fix', 'needs-info', 'regressed'] as const;

/**
 * One open issue state.
 */
export type IssueOpenState = (typeof ISSUE_OPEN_STATES)[number];

/**
 * Closed issue states whose old event detail is pruned after 90 days.
 */
export const ISSUE_CLOSED_STATES = ['wontfix', 'duplicate', 'fixed'] as const;

/**
 * One closed issue state.
 */
export type IssueClosedState = (typeof ISSUE_CLOSED_STATES)[number];

/**
 * Triage verdicts a person records on an issue (`cutroom issues close`).
 */
export const ISSUE_VERDICTS = ['fix', 'wontfix', 'duplicate', 'needs-info'] as const;

/**
 * One triage verdict.
 */
export type IssueVerdict = (typeof ISSUE_VERDICTS)[number];

/**
 * Every decision the issue table records: the four triage verdicts plus
 * `fixed`, which additionally requires a commit and a regression test.
 */
export type IssueDecision = IssueVerdict | 'fixed';

/** Maximum automatic fix rounds before a draft's failing checks become an issue event. */
export const ISSUE_MAX_AUTO_FIX_ROUNDS = 2;

/** Revision rounds a station may take before the audit records it as slowed. */
export const ISSUE_STATION_ROUND_LIMIT = 3;

/** Days after which a closed issue keeps only its summary row. */
export const ISSUE_PRUNE_AFTER_DAYS = 90;

/** Days between weekly audit reminders to the owners. */
export const ISSUE_WEEKLY_AUDIT_DAYS = 7;

/**
 * Finding code carried by issue events from a finally failed job, the
 * same code the database queue writes (`JOB_FAILED_CODE` in
 * `packages/db/src/queue/retry.ts`).
 */
export const ISSUE_JOB_FAILED_CODE = 'CR-E9601' as const;

/** Finding code used when an issue or duplicate target does not exist. */
export const ISSUE_NOT_FOUND_CODE = 'CR-E9801' as const;

/** Finding code used when an issue verdict is incomplete or invalid. */
export const ISSUE_INVALID_VERDICT_CODE = 'CR-E9802' as const;

/** Finding code used when a non-owner tries to decide an idea issue. */
export const ISSUE_OWNER_VERDICT_CODE = 'CR-E9803' as const;

/** Finding code used when the server issue audit request fails. */
export const ISSUE_SERVER_AUDIT_CODE = 'CR-E9804' as const;

/**
 * One stored issue row (`issues`, section 11) in camelCase for the
 * table and API layers. Null fields are SQL nulls.
 */
export interface IssueRow {
  /** Unique issue id (UUID). */
  id: string;
  /** SHA-256 fingerprint grouping equal events (section 16). */
  fingerprint: string;
  /** Earliest event's text, the issue's headline. */
  title: string;
  /** Finding code of the failure, when known. */
  code: string | null;
  /** Graph node kind that failed, when known. */
  nodeKind: string | null;
  /** Preset family `<creator>/<kind>`, when known. */
  presetFamily: string | null;
  /** Current issue state. */
  state: IssueState;
  /** Number of events grouped into this issue. */
  count: number;
  /** Earliest event time (ISO 8601). */
  firstSeen: string;
  /** Latest event time (ISO 8601). */
  lastSeen: string;
  /** Account id that recorded the last verdict, when decided. */
  verdictBy: string | null;
  /** Verdict reason or note, when decided. */
  verdictNote: string | null;
  /** Commit that fixed the issue, when state is `fixed` or recurring. */
  fixCommit: string | null;
  /** Regression test path guarding the fix, when fixed. */
  fixTest: string | null;
  /** Primary issue id when state is `duplicate`. */
  duplicateOf: string | null;
}

/**
 * One stored issue event row (`issue_events`, section 11 and 16) in
 * camelCase for the table and API layers.
 */
export interface IssueEventRow {
  /** Unique event id; the client id for synced events. */
  id: string;
  /** Issue the event belongs to. */
  issueId: string;
  /** Where the event came from. */
  source: IssueEventSource;
  /** Event kind: kit report kind or crash. */
  kind: IssueReportKind;
  /** Edit the event belongs to, when known. */
  editId: string | null;
  /** Run the event belongs to, when known. */
  runId: string | null;
  /** Timeline frame the event points at, when known. */
  frame: number | null;
  /** Stored still media SHA-256 the event points at, when known. */
  stillMedia: string | null;
  /** What happened, in plain words. */
  text: string;
  /** Open detail record, including the fingerprint's preset family. */
  data: Readonly<Record<string, unknown>>;
  /** When the event happened (ISO 8601). */
  at: string;
}

/**
 * Fields a patch may change on one stored issue row. The table only ever
 * updates these columns, so the patch stays closed.
 */
export interface IssuePatch {
  /** New issue state. */
  state?: IssueState | undefined;
  /** New event count. */
  count?: number | undefined;
  /** Earlier first seen time. */
  firstSeen?: string | undefined;
  /** Later last seen time. */
  lastSeen?: string | undefined;
  /** New headline text. */
  title?: string | undefined;
  /** Finding code, or null to clear. */
  code?: string | null | undefined;
  /** Node kind, or null to clear. */
  nodeKind?: string | null | undefined;
  /** Preset family, or null to clear. */
  presetFamily?: string | null | undefined;
  /** Account id that recorded the verdict, or null. */
  verdictBy?: string | null | undefined;
  /** Verdict reason, or null. */
  verdictNote?: string | null | undefined;
  /** Fix commit, or null. */
  fixCommit?: string | null | undefined;
  /** Regression test path, or null. */
  fixTest?: string | null | undefined;
  /** Primary issue id for a duplicate, or null. */
  duplicateOf?: string | null | undefined;
}

/**
 * Input for {@link IssueTable.recordEvent}: one issue event before the
 * table mints its id and time and upserts its fingerprint group.
 */
export interface IssueRecordEventInput {
  /** Where the event came from. */
  source: IssueEventSource;
  /** Event kind (a kit report kind or crash). */
  kind: IssueReportKind;
  /** What happened, in plain words. */
  text: string;
  /** Finding code, when the event carries one. */
  code?: string | undefined;
  /** Node kind that failed, when known. */
  nodeKind?: string | undefined;
  /** Node version; fingerprint input only. */
  nodeVersion?: string | undefined;
  /** Preset family `<creator>/<kind>`; fingerprint input and stored in data. */
  presetFamily?: string | undefined;
  /** Edit id or folder the event belongs to, when known. */
  editId?: string | undefined;
  /** Run id the event belongs to, when known. */
  runId?: string | undefined;
  /** Timeline frame the event points at, when known. */
  frame?: number | undefined;
  /** Stored still media SHA-256, when known. */
  stillMedia?: string | undefined;
  /** Open detail record. */
  data?: Readonly<Record<string, unknown>> | undefined;
  /** Event time override; the table clock stamps one when absent. */
  at?: string | undefined;
  /** Event id override; the table id factory mints one when absent. */
  id?: string | undefined;
  /** Precomputed fingerprint to preserve from a client sync. */
  fingerprint?: string | undefined;
  /** Issue headline override; the event text is used when absent. */
  title?: string | undefined;
}

/**
 * Result of recording one event: the issue group and event row it
 * belongs to, whether each was created, and whether a fixed issue
 * reopened as regressed.
 */
export interface RecordIssueEventResult {
  /** The issue group after the event landed. */
  issue: IssueRow;
  /** The stored event row. */
  event: IssueEventRow;
  /** True when this call created the issue group. */
  createdIssue: boolean;
  /** True when this call stored the event (false for a duplicate id). */
  createdEvent: boolean;
  /** True when a previously fixed issue reopened as regressed. */
  reopenedAsRegressed: boolean;
}

/**
 * One issue event as accepted by the P9.12 sync route
 * (`POST /api/issue-events`), after the boundary schema and session
 * check. A repeated id keeps the first event, so a resent batch is
 * idempotent by event id.
 */
export interface SyncedIssueEventInput {
  /** Client event id to dedupe on. */
  id: string;
  /** Client fingerprint to preserve, when sent. */
  fingerprint?: string | undefined;
  /** Where the event came from; defaults to `sync`. */
  source?: IssueEventSource | undefined;
  /** Event kind. */
  kind: IssueReportKind;
  /** What happened, in plain words. */
  text: string;
  /** Finding code, when known. */
  code?: string | undefined;
  /** Node kind, when known. */
  nodeKind?: string | undefined;
  /** Node version, when known. */
  nodeVersion?: string | undefined;
  /** Preset family, when known. */
  presetFamily?: string | undefined;
  /** Edit id or folder the event belongs to, when known. */
  editId?: string | undefined;
  /** Run id the event belongs to, when known. */
  runId?: string | undefined;
  /** Timeline frame the event points at, when known. */
  frame?: number | undefined;
  /** Stored still media SHA-256, when known. */
  stillMedia?: string | undefined;
  /** Open detail record. */
  data?: Readonly<Record<string, unknown>> | undefined;
  /** Event time as sent, or table clock when absent. */
  at?: string | undefined;
  /** Verified author id carried by the sync request, kept in event data. */
  authorId?: string | undefined;
}

/**
 * Input for {@link IssueTable.recordFailedJob}: one finally failed job
 * (after its retry attempts ran out).
 */
export interface FailedJobIssueInput {
  /** Job id the failure belongs to. */
  jobId: string;
  /** Job kind, which becomes the issue node kind. */
  jobKind: string;
  /** Why the last try failed; becomes the event text. */
  reason: string;
  /** Final attempts count shown in the issue headline. */
  attempts: number;
  /** Edit id the job belonged to, when known. */
  editId?: string | undefined;
  /** Run id the job belonged to, when known. */
  runId?: string | undefined;
  /** Finding code override; {@link ISSUE_JOB_FAILED_CODE} when absent. */
  code?: string | undefined;
  /** Event time override. */
  at?: string | undefined;
}

/**
 * Input for {@link IssueTable.recordStillFailingDraft}: a station draft
 * whose checks still fail after the agent's automatic fix rounds.
 */
export interface StillFailingDraftIssueInput {
  /** Edit id the draft belongs to, when known. */
  editId?: string | undefined;
  /** Run id that produced the draft, when known. */
  runId?: string | undefined;
  /** Station whose checks failed. */
  station: string;
  /** Version id of the failing draft, when known. */
  versionId?: string | undefined;
  /** Automatic fix rounds already spent on the draft. */
  rounds: number;
  /** Failing findings of the draft. */
  findings: readonly Finding[];
  /** Node version; fingerprint input only. */
  nodeVersion?: string | undefined;
  /** Preset family `<creator>/<kind>`, when known. */
  presetFamily?: string | undefined;
  /** Event time override. */
  at?: string | undefined;
}

/**
 * One problem the judge listed against a draft. The rule is the
 * playbook rule the judge says the draft breaks.
 */
export interface JudgeProblem {
  /** What the judge saw, in plain words. */
  text: string;
  /** Finding code, when the judge mapped the problem to one. */
  code?: string | undefined;
  /** Timeline frame the problem points at, when known. */
  frame?: number | undefined;
  /** Playbook rule the judge says the draft breaks, when known. */
  rule?: string | undefined;
  /** Graph node kind, when the problem is node-bound. */
  nodeKind?: string | undefined;
  /** Preset family, when known. */
  presetFamily?: string | undefined;
}

/**
 * Input for {@link IssueTable.recordJudgeFlagAgreed}: a judge problem
 * and whether the approver's decision agreed with it.
 */
export interface JudgeFlagAgreedInput {
  /** Edit id the judged draft belongs to, when known. */
  editId?: string | undefined;
  /** Run id that produced the draft, when known. */
  runId?: string | undefined;
  /** Station the draft belongs to. */
  station: string;
  /** Version id of the judged draft, when known. */
  versionId?: string | undefined;
  /** The judge flag. */
  problem: JudgeProblem;
  /** True only when the approver's next decision agreed with the flag. */
  agreedWithApprover: boolean;
  /** Event time override. */
  at?: string | undefined;
}

/**
 * Input for {@link IssueTable.recordStationRoundsExceeded}: a station
 * whose revision rounds passed the threshold.
 */
export interface StationRoundsExceededInput {
  /** Edit id the station belongs to, when known. */
  editId?: string | undefined;
  /** Run id the station belongs to, when known. */
  runId?: string | undefined;
  /** Station name. */
  station: string;
  /** Version id of the station draft, when known. */
  versionId?: string | undefined;
  /** Revision rounds recorded so far. */
  rounds: number;
  /** Event time override. */
  at?: string | undefined;
}

/**
 * Input for {@link IssueTable.recordAgentReport}: an agent's `report`
 * call through MCP.
 */
export interface AgentReportIssueInput {
  /** Report kind. */
  kind: IssueReportKind;
  /** What the agent reported. */
  text: string;
  /** Edit id or folder, when known. */
  editId?: string | undefined;
  /** Run id, when known. */
  runId?: string | undefined;
  /** Timeline frame, when known. */
  frame?: number | undefined;
  /** Finding code, when known. */
  code?: string | undefined;
  /** Node kind, when known. */
  nodeKind?: string | undefined;
  /** Preset family, when known. */
  presetFamily?: string | undefined;
  /** Open detail record. */
  data?: Readonly<Record<string, unknown>> | undefined;
  /** Event time override. */
  at?: string | undefined;
}

/**
 * Input for {@link IssueTable.recordPersonFlag}: the app's "flag a
 * problem" button on a frame.
 */
export interface PersonFlagIssueInput {
  /** What the person flagged. */
  text: string;
  /** Report kind; `wrong` when absent. */
  kind?: IssueReportKind | undefined;
  /** Edit id, when known. */
  editId?: string | undefined;
  /** Timeline frame, when known. */
  frame?: number | undefined;
  /** Stored still media SHA-256 the flag points at, when known. */
  stillMedia?: string | undefined;
  /** Open detail record. */
  data?: Readonly<Record<string, unknown>> | undefined;
  /** Event time override. */
  at?: string | undefined;
}

/**
 * Account that records a verdict, with its role so the owner-only idea
 * rule can be checked.
 */
export interface IssueActor {
  /** Account id stored in `verdict_by`. */
  userId: string;
  /** Project role, when known. */
  role?: 'owner' | 'approver' | 'operator' | 'viewer' | undefined;
  /** Explicit owner flag for callers that know only ownership. */
  isOwner?: boolean | undefined;
}

/**
 * Input for {@link IssueTable.verdict}: one decision on one issue.
 */
export interface IssueVerdictInput {
  /** Verdict or `fixed` closing decision. */
  verdict: IssueDecision;
  /** Account recording the decision. */
  actor: IssueActor;
  /** Verdict reason or note. */
  note?: string | undefined;
  /** Primary issue id the duplicate verdict points at. */
  duplicateOf?: string | undefined;
  /** Commit that fixed the issue; required for verdict `fixed`. */
  fixCommit?: string | undefined;
  /** Regression test path; required for verdict `fixed`. */
  fixTest?: string | undefined;
}

/**
 * Input for {@link IssueTable.markFixed}: the fixed rule inputs without
 * repeating the verdict.
 */
export interface MarkFixedInput {
  /** Account recording the fix. */
  actor: IssueActor;
  /** Commit that fixed the issue. */
  fixCommit: string;
  /** Regression test path guarding the fix. */
  fixTest: string;
  /** Optional note. */
  note?: string | undefined;
}

/**
 * Input for {@link IssueTable.mergeIssues}: mark one issue duplicate of
 * another and move its events to the primary.
 */
export interface MergeIssuesInput {
  /** Account recording the merge. */
  actor: IssueActor;
  /** Optional merge note. */
  note?: string | undefined;
}

/**
 * One near-duplicate issue pair: another group's fingerprint and its
 * similarity ratio to this issue's title.
 */
export interface IssueNearDuplicate {
  /** Fingerprint of the similar issue group. */
  fingerprint: string;
  /** SequenceMatcher-style title ratio between 0 and 1. */
  ratio: number;
}

/**
 * One open issue in the audit report, with its idea-rule flag and
 * near-duplicate groups.
 */
export interface IssueAuditEntry {
  /** The issue row. */
  issue: IssueRow;
  /** True when any event in the group is an `idea` event. */
  isIdea: boolean;
  /** True when an owner must record the verdict (always true for ideas). */
  needsOwnerVerdict: boolean;
  /** Near-duplicate open groups, best ratio first. */
  nearDuplicates: readonly IssueNearDuplicate[];
}

/**
 * Result of {@link IssueTable.audit}: open issues grouped by
 * fingerprint and ordered regressed first, then count, then last seen.
 */
export interface IssueAuditReport {
  /** Time the audit was built (ISO 8601). */
  generatedAt: string;
  /** Number of open issues in the report. */
  openCount: number;
  /** Number of regressed issues in the report. */
  regressedCount: number;
  /** The ordered open issue entries. */
  entries: readonly IssueAuditEntry[];
}

/**
 * Options for {@link IssueTable.pruneClosedIssues}.
 */
export interface PruneClosedIssuesOptions {
  /** Clock override for the retention cutoff. */
  now?: Date | undefined;
  /** Retention days; {@link ISSUE_PRUNE_AFTER_DAYS} when absent. */
  retentionDays?: number | undefined;
}

/**
 * Result of pruning closed issue event detail: the affected issue ids
 * and how many event rows were removed.
 */
export interface PruneClosedIssuesResult {
  /** Issue rows whose event detail was removed, sorted. */
  prunedIssueIds: readonly string[];
  /** Number of event rows removed. */
  removedEventCount: number;
}

/**
 * Input for {@link IssueTable.weeklyAuditReminder}: owners to notify and
 * the clock to check the weekly cadence.
 */
export interface WeeklyAuditReminderInput {
  /** Owner account ids to notify. */
  ownerIds: readonly string[];
  /** Clock override for the cadence check. */
  now?: Date | undefined;
  /** Send even when a reminder already went out this week (tests/admin). */
  force?: boolean | undefined;
}

/**
 * One weekly audit notification ready for the server notification
 * service to store and stream to its owner.
 */
export interface IssueNotification {
  /** Owner account id to notify. */
  userId: string;
  /** Notification kind, `issues.audit`. */
  kind: 'issues.audit';
  /** Notification reference, `issues:audit`. */
  ref: 'issues:audit';
  /** One-line reminder in plain words. */
  text: string;
  /** Creation time (ISO 8601). */
  createdAt: string;
}

/**
 * Result of {@link IssueTable.weeklyAuditReminder}: whether a reminder
 * was due, the audit report it carried and the per-owner notifications.
 */
export interface WeeklyAuditReminderResult {
  /** True when this call sent the weekly reminder. */
  due: boolean;
  /** The audit report built at this time. */
  report: IssueAuditReport;
  /** One notification per unique owner, empty when not due. */
  notifications: readonly IssueNotification[];
}
