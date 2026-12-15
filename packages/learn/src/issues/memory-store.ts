import type { IssueEventRow, IssuePatch, IssueRow } from './rows.js';
import type { IssueEventIngestRequest, IssueEventIngestResult, IssueStore } from './store.js';
import { compareTimestamps, maxTimestamp, minTimestamp } from './timestamps.js';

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
 * id and kept in insertion order, matching the database primary keys.
 * Every ingest runs synchronously to completion, so concurrent callers
 * see one atomic fingerprint upsert and one idempotent event insert.
 */
export class InMemoryIssueStore implements IssueStore {
  /** Stored issues by id, in insertion order. */
  readonly #issues = new Map<string, IssueRow>();

  /** Stored issue events by id, in insertion order. */
  readonly #events = new Map<string, IssueEventRow>();

  /** Small table metadata such as the last weekly audit time. */
  readonly #meta = new Map<string, string>();

  /** @inheritdoc */
  ingestEventAtomically(request: IssueEventIngestRequest): Promise<IssueEventIngestResult> {
    const existingEvent = this.#events.get(request.event.id);
    if (existingEvent !== undefined) {
      return Promise.resolve(this.#existingEventResult(existingEvent));
    }
    const found = this.#findIssueByFingerprint(request.newIssue.fingerprint);
    if (found === undefined) {
      return Promise.resolve(this.#insertNewEvent(request));
    }
    let issue = found;
    if (found.state === 'duplicate' && found.duplicateOf !== null) {
      const primary = this.#resolvePrimary(found);
      if (primary === undefined) {
        return Promise.resolve({ status: 'missingIssue', issueId: found.duplicateOf });
      }
      issue = primary;
    }
    return Promise.resolve(this.#incrementExistingIssue(issue, request));
  }

  /** @inheritdoc */
  getIssue(id: string): Promise<IssueRow | undefined> {
    const issue = this.#issues.get(id);
    return Promise.resolve(issue === undefined ? undefined : clone(issue));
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

  /**
   * Finds one issue by fingerprint in insertion order.
   *
   * @param fingerprint - SHA-256 fingerprint to look up.
   * @returns The stored row, or undefined when unseen.
   */
  #findIssueByFingerprint(fingerprint: string): IssueRow | undefined {
    for (const issue of this.#issues.values()) {
      if (issue.fingerprint === fingerprint) {
        return issue;
      }
    }
    return undefined;
  }

  /**
   * Follows duplicate links to the primary issue, refusing cycles or a
   * missing intermediate so a hidden duplicate never hides recurrence.
   *
   * @param duplicate - Duplicate issue whose primary is sought.
   * @returns The primary issue, or undefined when the link is broken.
   */
  #resolvePrimary(duplicate: IssueRow): IssueRow | undefined {
    const seen = new Set<string>([duplicate.id]);
    let current: IssueRow | undefined = duplicate;
    while (current !== undefined) {
      if (current.state !== 'duplicate') {
        break;
      }
      const primaryId = current.duplicateOf;
      if (primaryId === null) {
        break;
      }
      if (seen.has(primaryId)) {
        return undefined;
      }
      seen.add(primaryId);
      current = this.#issues.get(primaryId);
    }
    return current;
  }

  /**
   * Builds the result for an already stored event id without touching
   * counts, keeping a repeated push idempotent.
   *
   * @param event - Stored event row.
   * @returns The recorded result or a missing-issue outcome.
   */
  #existingEventResult(event: IssueEventRow): IssueEventIngestResult {
    const issue = this.#issues.get(event.issueId);
    if (issue === undefined) {
      return { status: 'missingIssue', issueId: event.issueId };
    }
    return {
      status: 'recorded',
      issue: clone(issue),
      event: clone(event),
      createdIssue: false,
      createdEvent: false,
      reopenedAsRegressed: false,
    };
  }

  /**
   * Inserts a new fingerprint group and its first event together so a
   * concurrent repeat can never observe a half-created group.
   *
   * @param request - Ingest request with the candidate issue fields.
   * @returns The created rows and flags.
   */
  #insertNewEvent(request: IssueEventIngestRequest): IssueEventIngestResult {
    const created: IssueRow = { id: request.issueIdFactory(), ...request.newIssue };
    const storedIssue = clone(created);
    this.#issues.set(storedIssue.id, storedIssue);
    const storedEvent = { ...clone(request.event), issueId: storedIssue.id };
    this.#events.set(storedEvent.id, storedEvent);
    return {
      status: 'recorded',
      issue: clone(storedIssue),
      event: clone(storedEvent),
      createdIssue: true,
      createdEvent: true,
      reopenedAsRegressed: false,
    };
  }

  /**
   * Increments one existing fingerprint group and stores its event in
   * the same synchronous step, reopening a fixed primary as regressed.
   *
   * @param issue - Issue row that owns the fingerprint (or its primary).
   * @param request - Ingest request carrying the new event.
   * @returns The updated rows and flags.
   */
  #incrementExistingIssue(
    issue: IssueRow,
    request: IssueEventIngestRequest,
  ): IssueEventIngestResult {
    const reopenedAsRegressed = issue.state === 'fixed';
    const isEarlier = compareTimestamps(request.event.at, issue.firstSeen) < 0;
    const patch: IssuePatch = {
      count: issue.count + 1,
      firstSeen: minTimestamp(issue.firstSeen, request.event.at),
      lastSeen: maxTimestamp(issue.lastSeen, request.event.at),
      state: reopenedAsRegressed ? 'regressed' : issue.state,
      ...(isEarlier
        ? {
            title: request.newIssue.title,
            code: request.newIssue.code ?? issue.code,
            nodeKind: request.newIssue.nodeKind ?? issue.nodeKind,
            presetFamily: request.newIssue.presetFamily ?? issue.presetFamily,
          }
        : {}),
    };
    const updated = patchedIssue(issue, patch);
    this.#issues.set(updated.id, updated);
    const storedEvent = { ...clone(request.event), issueId: updated.id };
    this.#events.set(storedEvent.id, storedEvent);
    return {
      status: 'recorded',
      issue: clone(updated),
      event: clone(storedEvent),
      createdIssue: false,
      createdEvent: true,
      reopenedAsRegressed,
    };
  }
}
