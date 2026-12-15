import type { IssueEventSource, IssueReportKind, IssueState } from './vocabularies.js';

/**
 * Stored issue row types (P13.03; `plan/architecture.md` section 11
 * `issues` and `issue_events`). Null fields are SQL nulls.
 */

/**
 * One stored issue row (`issues`, section 11) in camelCase for the
 * table and API layers.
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
  /** Earliest event time (ISO 8601, UTC). */
  firstSeen: string;
  /** Latest event time (ISO 8601, UTC). */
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
  /** When the event happened (ISO 8601, UTC). */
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
