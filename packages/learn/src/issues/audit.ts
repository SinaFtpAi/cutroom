import type { IssueAuditEntry, IssueAuditReport, IssueNearDuplicate } from './audit-types.js';
import type { IssueStore } from './store.js';
import { issueTitleSimilarity } from './similarity.js';
import { timestampMs } from './timestamps.js';
import { ISSUE_NEAR_DUPLICATE_THRESHOLD, ISSUE_OPEN_STATES } from './vocabularies.js';

/** Open state membership set for fast audit filtering. */
const OPEN_STATE_SET = new Set<string>(ISSUE_OPEN_STATES);

/**
 * Loads the open issue entries of one audit pass, flagging idea groups
 * that still need an owner verdict.
 *
 * @param store - Issue store to read.
 * @returns Open entries in stored order before near-duplicate filling.
 */
async function loadAuditEntries(store: IssueStore): Promise<IssueAuditEntry[]> {
  const issues = await store.listIssues();
  const entries: IssueAuditEntry[] = [];
  for (const issue of issues) {
    if (!OPEN_STATE_SET.has(issue.state)) {
      continue;
    }
    const events = await store.listEventsForIssue(issue.id);
    const isIdea = events.some((event) => event.kind === 'idea');
    entries.push({
      issue,
      isIdea,
      needsOwnerVerdict: isIdea,
      nearDuplicates: [],
    });
  }
  return entries;
}

/**
 * Fills each open entry's near-duplicate pairs from the titles of the
 * other open entries, best ratio first.
 *
 * @param entries - Open audit entries without near-duplicate pairs.
 * @returns The entries with near-duplicate pairs filled.
 */
function attachNearDuplicates(entries: readonly IssueAuditEntry[]): IssueAuditEntry[] {
  return entries.map((entry) => {
    const pairs: IssueNearDuplicate[] = [];
    for (const other of entries) {
      if (other.issue.fingerprint === entry.issue.fingerprint) {
        continue;
      }
      const ratio = issueTitleSimilarity(entry.issue.title, other.issue.title);
      if (ratio >= ISSUE_NEAR_DUPLICATE_THRESHOLD) {
        pairs.push({ fingerprint: other.issue.fingerprint, ratio });
      }
    }
    pairs.sort(
      (left, right) =>
        right.ratio - left.ratio ||
        (left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0),
    );
    return { ...entry, nearDuplicates: pairs };
  });
}

/**
 * Orders audit entries regressed first, then count descending, then
 * last seen descending by instant, then fingerprint.
 *
 * @param left - First entry.
 * @param right - Second entry.
 * @returns Negative when left sorts first.
 */
function compareAuditEntries(left: IssueAuditEntry, right: IssueAuditEntry): number {
  const leftRegressed = left.issue.state === 'regressed';
  const rightRegressed = right.issue.state === 'regressed';
  if (leftRegressed !== rightRegressed) {
    return leftRegressed ? -1 : 1;
  }
  if (left.issue.count !== right.issue.count) {
    return right.issue.count - left.issue.count;
  }
  const leftLast = timestampMs(left.issue.lastSeen);
  const rightLast = timestampMs(right.issue.lastSeen);
  if (leftLast !== rightLast) {
    return rightLast - leftLast;
  }
  return left.issue.fingerprint < right.issue.fingerprint
    ? -1
    : left.issue.fingerprint > right.issue.fingerprint
      ? 1
      : 0;
}

/**
 * Builds the audit report: open issues grouped by fingerprint and
 * ordered regressed first, then count descending, then last seen
 * descending, each with its near-duplicate open groups and idea flag.
 *
 * @param store - Issue store to read.
 * @param now - Clock value for the generated timestamp.
 * @returns The ordered audit report.
 */
export async function buildIssueAuditReport(
  store: IssueStore,
  now: Date,
): Promise<IssueAuditReport> {
  const entries = await loadAuditEntries(store);
  const ordered = attachNearDuplicates(entries).sort(compareAuditEntries);
  return {
    generatedAt: now.toISOString(),
    openCount: ordered.length,
    regressedCount: ordered.filter((entry) => entry.issue.state === 'regressed').length,
    entries: ordered,
  };
}
