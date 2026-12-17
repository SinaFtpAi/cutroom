/**
 * Local issue vocabularies for the CLI (P13.03). The CLI does not
 * depend on `@cutwright/learn` and architecture section 20 allows
 * cross-package imports only through declared exports, so the few
 * state, verdict and finding-code values the commands need live here.
 */

/**
 * Every state an issue row can carry, mirroring `ISSUE_STATES` in
 * `@cutwright/learn`.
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
 * duplicate, mirroring `ISSUE_OPEN_STATES` in `@cutwright/learn`.
 */
export const ISSUE_OPEN_STATES = ['open', 'fix', 'needs-info', 'regressed'] as const;

/**
 * One open issue state.
 */
export type IssueOpenState = (typeof ISSUE_OPEN_STATES)[number];

/**
 * Triage verdicts a person records on an issue, mirroring
 * `ISSUE_VERDICTS` in `@cutwright/learn`.
 */
export const ISSUE_VERDICTS = ['fix', 'wontfix', 'duplicate', 'needs-info'] as const;

/**
 * One triage verdict.
 */
export type IssueVerdict = (typeof ISSUE_VERDICTS)[number];

/** Finding code used when an issue verdict is incomplete or invalid. */
export const ISSUE_INVALID_VERDICT_CODE = 'CR-E9808' as const;

/** Finding code used when the server issue audit request fails. */
export const ISSUE_SERVER_AUDIT_CODE = 'CR-E9810' as const;
