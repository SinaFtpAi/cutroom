import type { IssueEventSource, IssueReportKind } from '@cutwright/schema';

/**
 * App-side issue shapes (task P13.09; `plan/architecture.md` section 11
 * `issues` and `issue_events`, section 16 events). The app may import
 * only `@cutwright/schema` among Cutwright packages, so the rows the server
 * sends are mirrored here and parsed at the boundary in `./api.js`.
 * Narrow P9 rows carry only id, fingerprint, title, state and count;
 * events, near duplicates and the audit fields are optional and default
 * to empty, so the page stays readable against both server shapes.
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
 * States that still accept a verdict: everything not closed or hidden as
 * a duplicate. Regressed issues sort first in the page.
 */
export const ISSUE_OPEN_STATES = ['open', 'fix', 'needs-info', 'regressed'] as const;

/**
 * The verdicts an owner can record from the page. `fixed` is closed by
 * the CLI after the commit and regression test exist; it is not a page
 * action.
 */
export const ISSUE_VERDICTS = ['fix', 'wontfix', 'duplicate', 'needs-info'] as const;

/**
 * One page verdict.
 */
export type IssueVerdict = (typeof ISSUE_VERDICTS)[number];

/**
 * One stored issue event as the page shows it.
 */
export interface IssueEventView {
  /** Event id. */
  id: string;
  /** Where the event came from. */
  source: IssueEventSource;
  /** Report kind (a kit kind or crash). */
  kind: IssueReportKind;
  /** What happened, in plain words. */
  text: string;
  /** Edit id or folder, when known. */
  editId: string | null;
  /** Run id, when known. */
  runId: string | null;
  /** Timeline frame the event points at, when known. */
  frame: number | null;
  /** Stored still media SHA-256, when known. */
  stillMedia: string | null;
  /** Event time (ISO 8601), when known. */
  at: string | null;
}

/**
 * One near-duplicate issue pair: the other group's fingerprint and its
 * title similarity from 0 to 1.
 */
export interface IssueNearDuplicateView {
  /** Fingerprint of the similar group. */
  fingerprint: string;
  /** Similarity ratio; the audit threshold is 0.8. */
  ratio: number;
}

/**
 * One issue as the page shows it: the grouped row plus the optional
 * audit detail a richer server sends.
 */
export interface IssueView {
  /** Issue id. */
  id: string;
  /** SHA-256 fingerprint of the group. */
  fingerprint: string;
  /** Headline, the earliest event's text. */
  title: string;
  /** Finding code, when known. */
  code: string | null;
  /** Node kind that failed, when known. */
  nodeKind: string | null;
  /** Preset family `<creator>/<kind>`, when known. */
  presetFamily: string | null;
  /** Current state. */
  state: IssueState;
  /** Number of grouped events. */
  count: number;
  /** Earliest event time (ISO 8601), when known. */
  firstSeen: string | null;
  /** Latest event time (ISO 8601), when known. */
  lastSeen: string | null;
  /** Account that recorded the last verdict, when decided. */
  verdictBy: string | null;
  /** Verdict reason or note, when decided. */
  verdictNote: string | null;
  /** Commit that fixed the issue, when fixed. */
  fixCommit: string | null;
  /** Regression test path, when fixed. */
  fixTest: string | null;
  /** Primary issue id, when duplicate. */
  duplicateOf: string | null;
  /** Events of the group, oldest first. */
  events: IssueEventView[];
  /** Near-duplicate groups named by the audit. */
  nearDuplicates: IssueNearDuplicateView[];
  /** True when any event is an idea. */
  isIdea: boolean;
  /** True when an owner must decide (always true for ideas). */
  needsOwnerVerdict: boolean;
}

/**
 * One issue update as a route reply carries it. Only `id` is required;
 * a narrow verdict reply omits events, near duplicates and audit fields,
 * so merging it into an existing row must keep the detail it left out.
 */
export type IssueViewPatch = { id: string } & {
  [K in Exclude<keyof IssueView, 'id'>]?: IssueView[K];
};

/**
 * What the owner writes to record one verdict.
 */
export interface IssueVerdictDraft {
  /** The verdict. */
  verdict: IssueVerdict;
  /** Reason or note; required for wontfix. */
  note: string;
  /** Primary issue id; required for duplicate. */
  duplicateOf?: string | undefined;
}

/**
 * What a person writes with the flag button on a player frame.
 */
export interface FlagProblemDraft {
  /** Report kind. */
  kind: IssueReportKind;
  /** What happened at this frame. */
  text: string;
  /** Edit id or folder the frame belongs to. */
  editId: string;
  /** Run id, when known. */
  runId?: string | undefined;
  /** Current player frame. */
  frame: number;
  /** Stored still media SHA-256 at the frame, when known. */
  stillMedia?: string | undefined;
  /** Page context, for example `captions`. */
  page?: string | undefined;
}
