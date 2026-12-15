import type { IssueRow } from './rows.js';

/**
 * Audit, prune and weekly reminder result types (P13.03; factory
 * section 7 and `plan/architecture.md` section 11).
 */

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
