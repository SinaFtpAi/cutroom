import type { IssueReportKind, ProjectRole } from '@cutroom/schema';
import { ISSUE_REPORT_KINDS } from '@cutroom/schema';

import { formatDate, formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { translateIssues } from './messages.js';
import type { IssuesMessageKey } from './messages.js';
import { ISSUE_OPEN_STATES, ISSUE_VERDICTS } from './types.js';
import type {
  IssueEventView,
  IssueNearDuplicateView,
  IssueState,
  IssueVerdict,
  IssueVerdictDraft,
  IssueView,
} from './types.js';

/**
 * Pure rules of the Issues page and the frame flag button (task P13.09):
 * grouping by fingerprint, regressed-first ordering, stills and affected
 * edits, state and verdict words, the owner-only verdict guard and the
 * required fields of each verdict, and the report kinds the flag button
 * offers. Every helper is pure so unit tests pin the behaviour without a
 * browser.
 */

/**
 * The report kinds a person can choose from the flag button, in the kit
 * order the schema publishes.
 */
export const FLAG_PROBLEM_KINDS: readonly IssueReportKind[] = ISSUE_REPORT_KINDS;

/**
 * One issue state label key.
 *
 * @param state - The issue state.
 * @returns Its catalogue key.
 */
export function issueStateLabelKey(state: IssueState): IssuesMessageKey {
  switch (state) {
    case 'open':
      return 'issues.stateOpen';
    case 'fix':
      return 'issues.stateFix';
    case 'wontfix':
      return 'issues.stateWontfix';
    case 'duplicate':
      return 'issues.stateDuplicate';
    case 'needs-info':
      return 'issues.stateNeedsInfo';
    case 'fixed':
      return 'issues.stateFixed';
    case 'regressed':
      return 'issues.stateRegressed';
  }
}

/**
 * One verdict label key.
 *
 * @param verdict - The verdict.
 * @returns Its catalogue key.
 */
export function verdictLabelKey(verdict: IssueVerdict): IssuesMessageKey {
  switch (verdict) {
    case 'fix':
      return 'issues.verdictFix';
    case 'wontfix':
      return 'issues.verdictWontfix';
    case 'duplicate':
      return 'issues.verdictDuplicate';
    case 'needs-info':
      return 'issues.verdictNeedsInfo';
  }
}

/**
 * The short fingerprint form shown in a row and kept a Latin island: the
 * first 12 hex characters, the same prefix `cutroom issues list` prints.
 *
 * @param fingerprint - Full SHA-256 fingerprint.
 * @returns Its 12-character prefix.
 */
export function issueFingerprintShort(fingerprint: string): string {
  return fingerprint.slice(0, 12);
}

/**
 * The media URL of one still the event points at.
 *
 * @param sha256 - Stored still media SHA-256.
 * @returns The frozen media route for it.
 */
export function issueStillUrl(sha256: string): string {
  return `/api/media/${encodeURIComponent(sha256)}`;
}

/**
 * Whether a role may record a verdict on one issue: only an owner, and
 * only while the issue is open, fixing, waiting for information or
 * regressed. The server enforces the same rule.
 *
 * @param role - The signed-in user's project role.
 * @param state - The issue state.
 * @returns True when the page shows the verdict form.
 */
export function canVerdictIssue(role: ProjectRole, state: IssueState): boolean {
  return role === 'owner' && (ISSUE_OPEN_STATES as readonly IssueState[]).includes(state);
}

/**
 * The first problem with a verdict the owner is about to record, or null
 * when it can be sent. A wontfix verdict needs a reason, and a duplicate
 * verdict needs a different primary issue.
 *
 * @param issueId - The issue receiving the verdict.
 * @param draft - The typed verdict.
 * @returns The message key of the problem, or null.
 */
export function validateIssueVerdict(
  issueId: string,
  draft: IssueVerdictDraft,
): IssuesMessageKey | null {
  if (draft.verdict === 'wontfix' && draft.note.trim() === '') {
    return 'issues.reasonRequired';
  }
  if (draft.verdict === 'duplicate') {
    const duplicateOf = draft.duplicateOf?.trim() ?? '';
    if (duplicateOf === '' || duplicateOf === issueId) {
      return 'issues.duplicateRequired';
    }
  }
  return null;
}

/**
 * The unique stills of an issue's events, in event order. A still the
 * server did not store is skipped.
 *
 * @param issue - The issue to read.
 * @returns Distinct still SHA-256 values.
 */
export function issueStills(issue: IssueView): string[] {
  const seen = new Set<string>();
  const stills: string[] = [];
  for (const event of issue.events) {
    if (event.stillMedia !== null && !seen.has(event.stillMedia)) {
      seen.add(event.stillMedia);
      stills.push(event.stillMedia);
    }
  }
  return stills;
}

/**
 * The unique edit ids the issue's events name, in event order.
 *
 * @param issue - The issue to read.
 * @returns Distinct edit ids.
 */
export function issueAffectedEditIds(issue: IssueView): string[] {
  const seen = new Set<string>();
  const edits: string[] = [];
  for (const event of issue.events) {
    if (event.editId !== null && !seen.has(event.editId)) {
      seen.add(event.editId);
      edits.push(event.editId);
    }
  }
  return edits;
}

/**
 * The event count in the language's digits and words.
 *
 * @param issue - The issue to describe.
 * @param language - The language to write in.
 * @returns For example `14 events`.
 */
export function issueCountText(issue: IssueView, language: AppLanguage): string {
  return translateIssues(language, 'issues.eventCount', {
    count: formatNumber(issue.count, language),
  });
}

/**
 * One ISO timestamp as a language date, or null when it does not parse.
 *
 * @param iso - ISO 8601 text, or null.
 * @param language - The language to format in.
 * @returns The date text, or null.
 */
export function issueDateText(iso: string | null, language: AppLanguage): string | null {
  if (iso === null) {
    return null;
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : formatDate(date, language);
}

/**
 * One near-duplicate ratio as a whole percent in the language's digits.
 *
 * @param ratio - Similarity ratio from 0 to 1.
 * @param language - The language to write in.
 * @returns For example `86`.
 */
export function issueNearDuplicatePercent(ratio: number, language: AppLanguage): string {
  return formatNumber(Math.round(ratio * 100), language);
}

/**
 * The event frame text, or null when the event carries no frame.
 *
 * @param event - The event to describe.
 * @param language - The language to write in.
 * @returns The frame words, or null.
 */
export function issueEventFrameText(event: IssueEventView, language: AppLanguage): string | null {
  if (event.frame === null) {
    return null;
  }
  return translateIssues(language, 'issues.eventFrame', {
    frame: formatNumber(event.frame, language),
  });
}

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
 * Applies a verdict reply to the page list: replaces the row with the
 * same id, or appends it when the issue was not on the page yet. The
 * input is not mutated.
 *
 * @param issues - Issues currently shown.
 * @param updated - The row the server returned.
 * @returns A new list.
 */
export function applyIssueVerdict(issues: readonly IssueView[], updated: IssueView): IssueView[] {
  const index = issues.findIndex((issue) => issue.id === updated.id);
  if (index === -1) {
    return [...issues, updated];
  }
  return issues.map((issue, position) => (position === index ? updated : issue));
}

/**
 * The verdict choices in catalogue order.
 *
 * @returns The four page verdicts.
 */
export function issueVerdictOptions(): readonly IssueVerdict[] {
  return ISSUE_VERDICTS;
}
