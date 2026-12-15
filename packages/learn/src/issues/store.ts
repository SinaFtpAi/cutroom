import type { IssueEventRow, IssuePatch, IssueRow } from './types.js';

/**
 * Persistence for the `issues` and `issue_events` tables (P13.03). The
 * in-memory implementation serves tests and the dev server; a
 * PostgreSQL adapter over `packages/db` replaces it without changing
 * the issue table logic, the same seam {@link FeedbackEventStore}
 * leaves for P13.01.
 */
export interface IssueStore {
  /**
   * Finds one issue by its unique fingerprint.
   *
   * @param fingerprint - SHA-256 fingerprint to look up.
   * @returns The issue row, or undefined when no event created it yet.
   */
  findIssueByFingerprint(fingerprint: string): Promise<IssueRow | undefined>;
  /**
   * Finds one issue by id.
   *
   * @param id - Issue id to look up.
   * @returns The issue row, or undefined when unknown.
   */
  getIssue(id: string): Promise<IssueRow | undefined>;
  /**
   * Inserts one issue row.
   *
   * @param issue - Complete issue row.
   * @returns The stored row.
   */
  insertIssue(issue: IssueRow): Promise<IssueRow>;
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
   * Inserts one issue event row.
   *
   * @param event - Complete event row.
   * @returns The stored row.
   */
  insertEvent(event: IssueEventRow): Promise<IssueEventRow>;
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

/**
 * Deep-copies one stored value so callers cannot mutate the store's
 * rows by editing a result.
 *
 * @param value - Value to copy.
 * @returns The copied value.
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Applies one closed patch to a row without mutating the input.
 *
 * @param existing - Row before the patch.
 * @param patch - Fields to change; undefined entries stay unchanged.
 * @returns The patched row.
 */
function patchedIssue(existing: IssueRow, patch: IssuePatch): IssueRow {
  return {
    ...existing,
    ...(patch.state !== undefined ? { state: patch.state } : {}),
    ...(patch.count !== undefined ? { count: patch.count } : {}),
    ...(patch.firstSeen !== undefined ? { firstSeen: patch.firstSeen } : {}),
    ...(patch.lastSeen !== undefined ? { lastSeen: patch.lastSeen } : {}),
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.code !== undefined ? { code: patch.code } : {}),
    ...(patch.nodeKind !== undefined ? { nodeKind: patch.nodeKind } : {}),
    ...(patch.presetFamily !== undefined ? { presetFamily: patch.presetFamily } : {}),
    ...(patch.verdictBy !== undefined ? { verdictBy: patch.verdictBy } : {}),
    ...(patch.verdictNote !== undefined ? { verdictNote: patch.verdictNote } : {}),
    ...(patch.fixCommit !== undefined ? { fixCommit: patch.fixCommit } : {}),
    ...(patch.fixTest !== undefined ? { fixTest: patch.fixTest } : {}),
    ...(patch.duplicateOf !== undefined ? { duplicateOf: patch.duplicateOf } : {}),
  };
}

/**
 * Process-local issue table for tests and the dev server: rows keyed by
 * id and kept in insertion order, matching the database primary keys
 * and the P9.12 idempotent event-id contract.
 */
export class InMemoryIssueStore implements IssueStore {
  /** Stored issues by id, in insertion order. */
  readonly #issues = new Map<string, IssueRow>();

  /** Stored issue events by id, in insertion order. */
  readonly #events = new Map<string, IssueEventRow>();

  /** Small table metadata such as the last weekly audit time. */
  readonly #meta = new Map<string, string>();

  /** @inheritdoc */
  findIssueByFingerprint(fingerprint: string): Promise<IssueRow | undefined> {
    for (const issue of this.#issues.values()) {
      if (issue.fingerprint === fingerprint) {
        return Promise.resolve(clone(issue));
      }
    }
    return Promise.resolve(undefined);
  }

  /** @inheritdoc */
  getIssue(id: string): Promise<IssueRow | undefined> {
    const issue = this.#issues.get(id);
    return Promise.resolve(issue === undefined ? undefined : clone(issue));
  }

  /** @inheritdoc */
  insertIssue(issue: IssueRow): Promise<IssueRow> {
    const stored = clone(issue);
    this.#issues.set(stored.id, stored);
    return Promise.resolve(clone(stored));
  }

  /** @inheritdoc */
  updateIssue(id: string, patch: IssuePatch): Promise<IssueRow | undefined> {
    const existing = this.#issues.get(id);
    if (existing === undefined) {
      return Promise.resolve(undefined);
    }
    const updated = patchedIssue(existing, patch);
    this.#issues.set(id, updated);
    return Promise.resolve(clone(updated));
  }

  /** @inheritdoc */
  listIssues(): Promise<IssueRow[]> {
    return Promise.resolve([...this.#issues.values()].map((issue) => clone(issue)));
  }

  /** @inheritdoc */
  getEvent(id: string): Promise<IssueEventRow | undefined> {
    const event = this.#events.get(id);
    return Promise.resolve(event === undefined ? undefined : clone(event));
  }

  /** @inheritdoc */
  insertEvent(event: IssueEventRow): Promise<IssueEventRow> {
    const stored = clone(event);
    this.#events.set(stored.id, stored);
    return Promise.resolve(clone(stored));
  }

  /** @inheritdoc */
  listEventsForIssue(issueId: string): Promise<IssueEventRow[]> {
    return Promise.resolve(
      [...this.#events.values()]
        .filter((event) => event.issueId === issueId)
        .map((event) => clone(event)),
    );
  }

  /** @inheritdoc */
  listEvents(): Promise<IssueEventRow[]> {
    return Promise.resolve([...this.#events.values()].map((event) => clone(event)));
  }

  /** @inheritdoc */
  deleteEventsForIssue(issueId: string): Promise<number> {
    let removed = 0;
    for (const [eventId, event] of this.#events) {
      if (event.issueId === issueId) {
        this.#events.delete(eventId);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }

  /** @inheritdoc */
  moveEvents(fromIssueId: string, toIssueId: string): Promise<number> {
    let moved = 0;
    for (const [eventId, event] of this.#events) {
      if (event.issueId === fromIssueId) {
        this.#events.set(eventId, { ...event, issueId: toIssueId });
        moved += 1;
      }
    }
    return Promise.resolve(moved);
  }

  /** @inheritdoc */
  getMeta(key: string): Promise<string | undefined> {
    return Promise.resolve(this.#meta.get(key));
  }

  /** @inheritdoc */
  setMeta(key: string, value: string): Promise<void> {
    this.#meta.set(key, value);
    return Promise.resolve();
  }
}
