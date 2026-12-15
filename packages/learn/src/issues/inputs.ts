import type { IssueFinding } from './errors.js';
import type { IssueDecision, IssueEventSource, IssueReportKind } from './vocabularies.js';

/**
 * Input types accepted by {@link IssueTable} methods (P13.03). Every
 * field stays optional when the table can derive it, so callers send
 * only what the event source knows.
 */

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
  findings: readonly IssueFinding[];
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
