import type { IssueEventView, IssueNearDuplicateView, IssueView, IssueViewPatch } from './types.js';

/**
 * Pure list operations of the Issues page (task P13.09): grouping
 * server rows by fingerprint, regressed-first ordering, and merging a
 * verdict reply into the row already shown so a narrow reply keeps the
 * detail it left out.
 */

/**
 * The earlier of two optional ISO timestamps.
 *
 * @param first - One timestamp or null.
 * @param second - The other timestamp or null.
 * @returns The earlier value, or null when neither exists.
 */
function earlierSeen(first: string | null, second: string | null): string | null {
  if (first === null) {
    return second;
  }
  if (second === null) {
    return first;
  }
  return first <= second ? first : second;
}

/**
 * The later of two optional ISO timestamps.
 *
 * @param first - One timestamp or null.
 * @param second - The other timestamp or null.
 * @returns The later value, or null when neither exists.
 */
function laterSeen(first: string | null, second: string | null): string | null {
  if (first === null) {
    return second;
  }
  if (second === null) {
    return first;
  }
  return first >= second ? first : second;
}

/**
 * Merges the near-duplicate pairs of two duplicate deliveries of one
 * issue, keeping the best ratio per fingerprint.
 *
 * @param first - Pairs already collected.
 * @param second - Pairs from the other row.
 * @returns Merged pairs, best ratio first.
 */
function mergeNearDuplicates(
  first: readonly IssueNearDuplicateView[],
  second: readonly IssueNearDuplicateView[],
): IssueNearDuplicateView[] {
  const byFingerprint = new Map<string, IssueNearDuplicateView>();
  for (const pair of [...first, ...second]) {
    const existing = byFingerprint.get(pair.fingerprint);
    if (existing === undefined || pair.ratio > existing.ratio) {
      byFingerprint.set(pair.fingerprint, pair);
    }
  }
  return [...byFingerprint.values()].sort(
    (left, right) =>
      right.ratio - left.ratio ||
      (left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0),
  );
}

/**
 * Merges the events of two duplicate row deliveries, first delivery
 * first and repeated event ids kept once.
 *
 * @param first - Events already collected.
 * @param second - Events from the other row.
 * @returns Merged events in delivery order.
 */
function mergeEvents(
  first: readonly IssueEventView[],
  second: readonly IssueEventView[],
): IssueEventView[] {
  const seen = new Set(first.map((event) => event.id));
  return [...first, ...second.filter((event) => !seen.has(event.id))];
}

/**
 * Merges two rows of one fingerprint. The server already groups rows, so
 * a repeated delivery must not inflate the count: the wider count wins
 * rather than the sum, first and last seen keep the wider span, and a
 * regressed delivery keeps the issue regressed.
 *
 * @param existing - The row already grouped.
 * @param incoming - The repeated row.
 * @returns The merged row.
 */
function mergeIssue(existing: IssueView, incoming: IssueView): IssueView {
  return {
    ...existing,
    state:
      existing.state === 'regressed' || incoming.state === 'regressed'
        ? 'regressed'
        : existing.state,
    count: Math.max(existing.count, incoming.count),
    firstSeen: earlierSeen(existing.firstSeen, incoming.firstSeen),
    lastSeen: laterSeen(existing.lastSeen, incoming.lastSeen),
    code: existing.code ?? incoming.code,
    nodeKind: existing.nodeKind ?? incoming.nodeKind,
    presetFamily: existing.presetFamily ?? incoming.presetFamily,
    events: mergeEvents(existing.events, incoming.events),
    nearDuplicates: mergeNearDuplicates(existing.nearDuplicates, incoming.nearDuplicates),
    isIdea: existing.isIdea || incoming.isIdea,
    needsOwnerVerdict: existing.needsOwnerVerdict || incoming.needsOwnerVerdict,
  };
}

/**
 * Groups issue rows by fingerprint. Server rows are already one per
 * fingerprint; this also folds a repeated delivery without merging two
 * different fingerprints, which stays the audit's and the person's job.
 *
 * @param issues - Rows as the server sent them.
 * @returns One row per fingerprint, in first-delivery order.
 */
export function groupIssuesByFingerprint(issues: readonly IssueView[]): IssueView[] {
  const byFingerprint = new Map<string, IssueView>();
  for (const issue of issues) {
    const existing = byFingerprint.get(issue.fingerprint);
    byFingerprint.set(
      issue.fingerprint,
      existing === undefined ? issue : mergeIssue(existing, issue),
    );
  }
  return [...byFingerprint.values()];
}

/**
 * Orders issues for the page: regressed first, then the widest count,
 * then the most recently seen, then the fingerprint for a stable order.
 * The input is not mutated.
 *
 * @param issues - Issues to order.
 * @returns A new ordered array.
 */
export function sortIssues(issues: readonly IssueView[]): IssueView[] {
  return [...issues].sort((left, right) => {
    const leftRegressed = left.state === 'regressed';
    const rightRegressed = right.state === 'regressed';
    if (leftRegressed !== rightRegressed) {
      return leftRegressed ? -1 : 1;
    }
    if (left.count !== right.count) {
      return right.count - left.count;
    }
    if (left.lastSeen !== right.lastSeen) {
      if (left.lastSeen === null) {
        return 1;
      }
      if (right.lastSeen === null) {
        return -1;
      }
      return left.lastSeen < right.lastSeen ? 1 : -1;
    }
    return left.fingerprint < right.fingerprint ? -1 : left.fingerprint > right.fingerprint ? 1 : 0;
  });
}

/**
 * Merges an issue update into the row already shown, keeping every field
 * the update omitted. A narrow verdict reply carries only id, fingerprint,
 * title, state and count, so events, stills, near duplicates and audit
 * fields survive a saved verdict.
 *
 * @param existing - The row on the page.
 * @param update - The fields the server returned.
 * @returns The merged row.
 */
function mergeIssueUpdate(existing: IssueView, update: IssueViewPatch): IssueView {
  return {
    ...existing,
    fingerprint: update.fingerprint ?? existing.fingerprint,
    title: update.title ?? existing.title,
    code: update.code === undefined ? existing.code : update.code,
    nodeKind: update.nodeKind === undefined ? existing.nodeKind : update.nodeKind,
    presetFamily: update.presetFamily === undefined ? existing.presetFamily : update.presetFamily,
    state: update.state ?? existing.state,
    count: update.count ?? existing.count,
    firstSeen: update.firstSeen === undefined ? existing.firstSeen : update.firstSeen,
    lastSeen: update.lastSeen === undefined ? existing.lastSeen : update.lastSeen,
    verdictBy: update.verdictBy === undefined ? existing.verdictBy : update.verdictBy,
    verdictNote: update.verdictNote === undefined ? existing.verdictNote : update.verdictNote,
    fixCommit: update.fixCommit === undefined ? existing.fixCommit : update.fixCommit,
    fixTest: update.fixTest === undefined ? existing.fixTest : update.fixTest,
    duplicateOf: update.duplicateOf === undefined ? existing.duplicateOf : update.duplicateOf,
    events: update.events ?? existing.events,
    nearDuplicates: update.nearDuplicates ?? existing.nearDuplicates,
    isIdea: update.isIdea ?? existing.isIdea,
    needsOwnerVerdict: update.needsOwnerVerdict ?? existing.needsOwnerVerdict,
  };
}

/**
 * Builds a full row from an update for an issue the page did not show
 * yet, filling absent detail with empty values.
 *
 * @param update - The fields the server returned.
 * @returns The row the page renders.
 */
function issueViewFromPatch(update: IssueViewPatch): IssueView {
  return {
    id: update.id,
    fingerprint: update.fingerprint ?? '',
    title: update.title ?? '',
    code: update.code ?? null,
    nodeKind: update.nodeKind ?? null,
    presetFamily: update.presetFamily ?? null,
    state: update.state ?? 'open',
    count: update.count ?? update.events?.length ?? 0,
    firstSeen: update.firstSeen ?? null,
    lastSeen: update.lastSeen ?? null,
    verdictBy: update.verdictBy ?? null,
    verdictNote: update.verdictNote ?? null,
    fixCommit: update.fixCommit ?? null,
    fixTest: update.fixTest ?? null,
    duplicateOf: update.duplicateOf ?? null,
    events: update.events ?? [],
    nearDuplicates: update.nearDuplicates ?? [],
    isIdea: update.isIdea ?? false,
    needsOwnerVerdict: update.needsOwnerVerdict ?? update.isIdea ?? false,
  };
}

/**
 * Applies a verdict reply to the page list: merges the fields the reply
 * carried into the row with the same id, or appends the row when the
 * issue was not on the page yet. The input is not mutated.
 *
 * @param issues - Issues currently shown.
 * @param updated - The update the server returned.
 * @returns A new list.
 */
export function applyIssueVerdict(
  issues: readonly IssueView[],
  updated: IssueViewPatch,
): IssueView[] {
  const index = issues.findIndex((issue) => issue.id === updated.id);
  if (index === -1) {
    return [...issues, issueViewFromPatch(updated)];
  }
  return issues.map((issue, position) =>
    position === index ? mergeIssueUpdate(issue, updated) : issue,
  );
}
