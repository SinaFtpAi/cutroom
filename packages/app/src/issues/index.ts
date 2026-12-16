/**
 * The issues module (task P13.09): the Issues page, the frame flag
 * button any player mounts, the pure issue rules and the typed issues
 * API client. Integration re-exports these from the package entry when
 * it wires the issue routes and player flag action.
 */
export { createIssuesApiClient } from './api.js';
export type { FlagProblemApi, IssuesApi, IssuesApiClientOptions } from './api.js';
export { FlagProblemButton } from './FlagProblemButton.js';
export type { FlagProblemButtonProps } from './FlagProblemButton.js';
export { IssuesPage } from './IssuesPage.js';
export type { IssuesPageProps } from './IssuesPage.js';
export {
  FLAG_PROBLEM_KINDS,
  applyIssueVerdict,
  canVerdictIssue,
  groupIssuesByFingerprint,
  issueAffectedEditIds,
  issueCountText,
  issueDateText,
  issueDuplicateCandidates,
  issueEventFrameText,
  issueFingerprintShort,
  issueNearDuplicatePercent,
  issueNearDuplicateTarget,
  issueStateLabelKey,
  issueStillUrl,
  issueStills,
  issueVerdictOptions,
  sortIssues,
  validateIssueVerdict,
  verdictLabelKey,
} from './issues.js';
export {
  findMissingIssuesKeys,
  issuesCatalogues,
  issuesEnglishMessages,
  issuesPersianMessages,
  translateIssues,
} from './messages.js';
export type { IssuesMessageKey } from './messages.js';
export { ISSUE_OPEN_STATES, ISSUE_STATES, ISSUE_VERDICTS } from './types.js';
export type {
  FlagProblemDraft,
  IssueEventView,
  IssueNearDuplicateView,
  IssueState,
  IssueVerdict,
  IssueVerdictDraft,
  IssueView,
  IssueViewPatch,
} from './types.js';
