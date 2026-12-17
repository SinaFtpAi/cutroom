import type { IssueReportKind, ProjectRole } from '@cutwright/schema';
import { ISSUE_REPORT_KINDS } from '@cutwright/schema';

import { formatDate, formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { translateIssues } from './messages.js';
import type { IssuesMessageKey } from './messages.js';
import { ISSUE_OPEN_STATES, ISSUE_VERDICTS } from './types.js';
import type {
  IssueEventView,
  IssueState,
  IssueVerdict,
  IssueVerdictDraft,
  IssueView,
} from './types.js';

export { applyIssueVerdict, groupIssuesByFingerprint, sortIssues } from './issue-list.js';

/**
 * Pure rules of the Issues page and the frame flag button (task P13.09):
 * stills and affected edits, state and verdict words, the owner-only
 * verdict guard, the required fields of each verdict, duplicate-primary
 * candidates, and the report kinds the flag button offers. Every helper
 * is pure so unit tests pin the behaviour without a browser.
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
 * first 12 hex characters, the same prefix `cutwright issues list` prints.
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
 * The issues that can be chosen as the primary target of a duplicate
 * verdict: every other issue that is not itself a duplicate.
 *
 * @param issueId - The issue receiving the duplicate verdict.
 * @param issues - Issues currently loaded on the page.
 * @returns Candidate primary issues in list order.
 */
export function issueDuplicateCandidates(
  issueId: string,
  issues: readonly IssueView[],
): IssueView[] {
  return issues.filter((issue) => issue.id !== issueId && issue.state !== 'duplicate');
}

/**
 * The loaded issue a near-duplicate fingerprint names, when the page has
 * it, so the row can show its id and title beside the fingerprint.
 *
 * @param issue - The row showing the pair.
 * @param fingerprint - The near-duplicate group's fingerprint.
 * @param issues - Issues currently loaded on the page.
 * @returns The matching issue, or undefined when it is not loaded.
 */
export function issueNearDuplicateTarget(
  issue: IssueView,
  fingerprint: string,
  issues: readonly IssueView[],
): IssueView | undefined {
  return issues.find(
    (candidate) => candidate.fingerprint === fingerprint && candidate.id !== issue.id,
  );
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
 * The verdict choices in catalogue order.
 *
 * @returns The four page verdicts.
 */
export function issueVerdictOptions(): readonly IssueVerdict[] {
  return ISSUE_VERDICTS;
}
