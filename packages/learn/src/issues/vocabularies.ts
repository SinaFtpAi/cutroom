/**
 * Issue vocabularies and finding codes (P13.03; `plan/architecture.md`
 * section 11 `issues` and `issue_events`, section 16 events). The
 * vocabularies mirror the database CHECK constraints, `@cutwright/schema`
 * and `@cutwright/core`; `@cutwright/learn` has no workspace dependencies,
 * so it carries its own copies instead of importing another package.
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
 * Triage verdicts a person records on an issue (`cutwright issues close`).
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

/**
 * Sources an issue event can come from (`issue_events.source`),
 * mirroring `ISSUE_EVENT_SOURCES` in `@cutwright/schema`.
 */
export const ISSUE_EVENT_SOURCES = ['run', 'qa', 'judge', 'agent', 'person', 'sync'] as const;

/**
 * One source an issue event can come from.
 */
export type IssueEventSource = (typeof ISSUE_EVENT_SOURCES)[number];

/**
 * Kinds an issue event can carry (`issue_events.kind`), mirroring
 * `ISSUE_REPORT_KINDS` in `@cutwright/schema`.
 */
export const ISSUE_REPORT_KINDS = [
  'slowed',
  'wrong',
  'missing',
  'conflict',
  'dead-weight',
  'idea',
  'crash',
] as const;

/**
 * One issue event kind.
 */
export type IssueReportKind = (typeof ISSUE_REPORT_KINDS)[number];

/**
 * Exported vocabulary of report kinds re-exported so tests and callers
 * importing the issues module do not reach into `@cutwright/schema`.
 */
export const ISSUE_EVENT_KINDS = ISSUE_REPORT_KINDS;

/** Maximum automatic fix rounds before a draft's failing checks become an issue event. */
export const ISSUE_MAX_AUTO_FIX_ROUNDS = 2;

/** Revision rounds a station may take before the audit records it as slowed. */
export const ISSUE_STATION_ROUND_LIMIT = 3;

/** Days after which a closed issue keeps only its summary row. */
export const ISSUE_PRUNE_AFTER_DAYS = 90;

/** Days between weekly audit reminders to the owners. */
export const ISSUE_WEEKLY_AUDIT_DAYS = 7;

/**
 * Finding code for one issue event the factory rejects
 * (`CR-E4703`), mirrored from `@cutwright/core`.
 */
export const ISSUES_ARGUMENT_CODE = 'CR-E4703' as const;

/**
 * Ratio at or above which two issue titles count as near-duplicates
 * (factory section 7), mirrored from `@cutwright/core`.
 */
export const ISSUE_NEAR_DUPLICATE_THRESHOLD = 0.8;

/**
 * Finding code carried by issue events from a finally failed job, the
 * same code the database queue writes (`JOB_FAILED_CODE` in
 * `packages/db/src/queue/retry.ts`).
 */
export const ISSUE_JOB_FAILED_CODE = 'CR-E9601' as const;

/** Finding code used when an issue or duplicate target does not exist. */
export const ISSUE_NOT_FOUND_CODE = 'CR-E9807' as const;

/** Finding code used when an issue verdict is incomplete or invalid. */
export const ISSUE_INVALID_VERDICT_CODE = 'CR-E9808' as const;

/** Finding code used when a non-owner tries to decide an idea issue. */
export const ISSUE_OWNER_VERDICT_CODE = 'CR-E9809' as const;

/** Finding code used when the server issue audit request fails. */
export const ISSUE_SERVER_AUDIT_CODE = 'CR-E9810' as const;
