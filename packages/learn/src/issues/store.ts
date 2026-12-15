import type { IssueEventRow, IssuePatch, IssueRow } from './rows.js';

/**
 * Atomic event-ingest request: the event row to store and the candidate
 * issue row used only when its fingerprint has no issue yet.
 */
export interface IssueEventIngestRequest {
  /** Event to store; its `issueId` is assigned by the store. */
  event: IssueEventRow;
  /** Candidate issue fields for a new fingerprint; the id is minted only on insert. */
  newIssue: Omit<IssueRow, 'id'>;
  /** Id factory called only when a new issue row is actually inserted. */
  issueIdFactory: () => string;
}

/**
 * Outcome of one atomic event ingest: the stored rows and creation
 * flags, or the id of a missing issue referenced by a stored event or
 * duplicate link.
 */
export type IssueEventIngestResult =
  | {
      /** Marks a stored event outcome. */
      status: 'recorded';
      /** Issue group after the event landed. */
      issue: IssueRow;
      /** Stored event row. */
      event: IssueEventRow;
      /** True when this call created the issue group. */
      createdIssue: boolean;
      /** True when this call stored the event. */
      createdEvent: boolean;
      /** True when a fixed issue reopened as regressed. */
      reopenedAsRegressed: boolean;
    }
  | {
      /** Marks a corrupt or dangling issue reference. */
      status: 'missingIssue';
      /** Id that could not be found. */
      issueId: string;
    };

/**
 * Persistence for the `issues` and `issue_events` tables (P13.03). The
 * in-memory implementation serves tests and the dev server; a
 * PostgreSQL adapter over `packages/db` replaces it without changing
 * the issue table logic.
 */
export interface IssueStore {
  /**
   * Atomically records one event: checks its id idempotently, resolves a
   * duplicate fingerprint to its primary, and upserts the fingerprint
   * issue's count and first/last seen in one transaction or store lock.
   * An adapter must not let two concurrent calls interleave between the
   * event check and the issue update.
   *
   * @param request - Event row, candidate new issue and id factory.
   * @returns The stored rows, creation flags, or a missing reference.
   */
  ingestEventAtomically(request: IssueEventIngestRequest): Promise<IssueEventIngestResult>;
  /**
   * Finds one issue by id.
   *
   * @param id - Issue id to look up.
   * @returns The issue row, or undefined when unknown.
   */
  getIssue(id: string): Promise<IssueRow | undefined>;
  /**
   * Applies one patch to a stored issue row.
   *
   * @param id - Issue id to update.
   * @param patch - Closed set of fields to change.
   * @returns The updated row, or undefined when the id is unknown.
   */
  updateIssue(id: string, patch: IssuePatch): Promise<IssueRow | undefined>;
  /**
   * Lists every issue row in insertion order.
   *
   * @returns Copies of the issue rows.
   */
  listIssues(): Promise<IssueRow[]>;
  /**
   * Finds one issue event by its unique id.
   *
   * @param id - Event id to look up.
   * @returns The event row, or undefined when unknown.
   */
  getEvent(id: string): Promise<IssueEventRow | undefined>;
  /**
   * Lists one issue's events in insertion order.
   *
   * @param issueId - Issue whose events to list.
   * @returns Copies of the matching events.
   */
  listEventsForIssue(issueId: string): Promise<IssueEventRow[]>;
  /**
   * Lists every issue event in insertion order.
   *
   * @returns Copies of the event rows.
   */
  listEvents(): Promise<IssueEventRow[]>;
  /**
   * Deletes every event of one issue while keeping the issue summary.
   *
   * @param issueId - Issue whose events to remove.
   * @returns How many event rows were removed.
   */
  deleteEventsForIssue(issueId: string): Promise<number>;
  /**
   * Moves every event of one issue to another issue, used when merging
   * a duplicate into its primary.
   *
   * @param fromIssueId - Issue whose events move.
   * @param toIssueId - Primary issue that receives the events.
   * @returns How many event rows moved.
   */
  moveEvents(fromIssueId: string, toIssueId: string): Promise<number>;
  /**
   * Reads one small table key, such as the last weekly audit time.
   *
   * @param key - Meta key.
   * @returns The stored value, or undefined when unset.
   */
  getMeta(key: string): Promise<string | undefined>;
  /**
   * Writes one small table key.
   *
   * @param key - Meta key.
   * @param value - Value to store.
   */
  setMeta(key: string, value: string): Promise<void>;
}
