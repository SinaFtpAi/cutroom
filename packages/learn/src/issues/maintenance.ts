import { buildIssueAuditReport } from './audit.js';
import type {
  IssueNotification,
  PruneClosedIssuesOptions,
  PruneClosedIssuesResult,
  WeeklyAuditReminderInput,
  WeeklyAuditReminderResult,
} from './audit-types.js';
import type { IssueStore } from './store.js';
import { nonNegativeInteger } from './validation.js';
import {
  ISSUE_CLOSED_STATES,
  ISSUE_PRUNE_AFTER_DAYS,
  ISSUE_WEEKLY_AUDIT_DAYS,
} from './vocabularies.js';

/** Table meta key holding the last weekly audit reminder time. */
const WEEKLY_AUDIT_META_KEY = 'issues.weeklyAuditAt';

/** Milliseconds in one day, used for prune and weekly cadence arithmetic. */
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** Closed state membership set for pruning. */
const CLOSED_STATE_SET = new Set<string>(ISSUE_CLOSED_STATES);

/**
 * Prunes event detail of closed issues whose last seen time is older
 * than 90 days, keeping their summary row; open issues and recent
 * closed issues keep their events.
 *
 * @param store - Issue store to update.
 * @param now - Clock value for the retention cutoff.
 * @param options - Retention override.
 * @returns The pruned issue ids and removed event count.
 * @throws {IssueError} CR-E9808 when retentionDays is negative or fractional.
 */
export async function pruneClosedIssues(
  store: IssueStore,
  now: Date,
  options: PruneClosedIssuesOptions,
): Promise<PruneClosedIssuesResult> {
  const retentionDays = nonNegativeInteger(
    options.retentionDays ?? ISSUE_PRUNE_AFTER_DAYS,
    'retentionDays',
    'Pass a whole number of days at or above 0.',
  );
  const cutoff = now.getTime() - retentionDays * MILLISECONDS_PER_DAY;
  const issues = await store.listIssues();
  const prunedIssueIds: string[] = [];
  let removedEventCount = 0;
  for (const issue of issues) {
    if (!CLOSED_STATE_SET.has(issue.state)) {
      continue;
    }
    if (Date.parse(issue.lastSeen) >= cutoff) {
      continue;
    }
    removedEventCount += await store.deleteEventsForIssue(issue.id);
    prunedIssueIds.push(issue.id);
  }
  prunedIssueIds.sort();
  return { prunedIssueIds, removedEventCount };
}

/**
 * Builds the weekly audit reminder for the owners: at most one
 * reminder every 7 days, one notification per unique owner, carrying
 * the open and regressed counts.
 *
 * @param store - Issue store to read and stamp metadata on.
 * @param now - Clock value for the report and cadence check.
 * @param input - Owner ids and optional force flag.
 * @returns Whether a reminder was due, the report and notifications.
 */
export async function buildWeeklyAuditReminder(
  store: IssueStore,
  now: Date,
  input: WeeklyAuditReminderInput,
): Promise<WeeklyAuditReminderResult> {
  const report = await buildIssueAuditReport(store, now);
  const lastReminder = await store.getMeta(WEEKLY_AUDIT_META_KEY);
  let due = input.force === true || lastReminder === undefined;
  if (!due && lastReminder !== undefined) {
    const lastReminderMs = Date.parse(lastReminder);
    due =
      Number.isNaN(lastReminderMs) ||
      now.getTime() - lastReminderMs >= ISSUE_WEEKLY_AUDIT_DAYS * MILLISECONDS_PER_DAY;
  }
  if (!due) {
    return { due: false, report, notifications: [] };
  }
  const uniqueOwners = [...new Set(input.ownerIds.filter((ownerId) => ownerId.trim() !== ''))];
  if (uniqueOwners.length === 0) {
    // No owner to notify yet: do not stamp the week, so the next call
    // with an owner list still sends this week's reminder.
    return { due: false, report, notifications: [] };
  }
  const createdAt = now.toISOString();
  const text =
    `Weekly issue audit: ${String(report.openCount)} open, ` +
    `${String(report.regressedCount)} regressed. Run cutwright issues audit.`;
  const notifications: IssueNotification[] = uniqueOwners.map((userId) => ({
    userId,
    kind: 'issues.audit',
    ref: 'issues:audit',
    text,
    createdAt,
  }));
  await store.setMeta(WEEKLY_AUDIT_META_KEY, createdAt);
  return { due: true, report, notifications };
}
