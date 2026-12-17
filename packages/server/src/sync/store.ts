import { randomUUID } from 'node:crypto';

import { CutwrightError, finding } from '@cutwright/core';

/** Finding code for a sync event id already stored under another author (audit m2). */
export const SYNC_EVENT_CONFLICT_CODE = 'CR-E9515' as const;

/**
 * Where the two sync POST handlers keep accepted events (P9.12 until the
 * database queries of P13 own `issue_events` / `feedback_events`): an
 * in-memory store keyed by event id, so a resent batch is idempotent by
 * event id. The interface is the seam the database store replaces
 * without the handlers changing, the same shape `AccountStore` uses for
 * the dev account file until P9.02's queries exist.
 */

/** One issue event as accepted by `POST /api/issue-events` (section 16). */
export interface StoredIssueEvent {
  /** Event id: the client's own id, or server-minted when none was sent. */
  id: string;
  /** Grouping fingerprint of the failure, when the caller sent one. */
  fingerprint?: string;
  /** Where the event came from. */
  source: 'run' | 'qa' | 'judge' | 'agent' | 'person' | 'sync';
  /** Report kind, for example `crash`. */
  kind: string;
  /** Finding code the event is about, when there is one. */
  code?: string;
  /** Node kind the event is about, when there is one. */
  nodeKind?: string;
  /** Edit the event belongs to, when there is one. */
  editId?: string;
  /** Run the event belongs to, when there is one. */
  runId?: string;
  /** Frame the event points at, when it is frame-bound. */
  frame?: number;
  /** What happened, in one or two sentences. */
  text: string;
  /** Open data for triage. */
  data?: Record<string, unknown>;
  /** When the event happened (ISO 8601), as sent or server-stamped. */
  at: string;
  /** Account that pushed or flagged the event (session user id). */
  authorId: string;
}

/** One feedback event as accepted by `POST /api/feedback-events` (section 11). */
export interface StoredFeedbackEvent {
  /** Event id: the client's own id, or server-minted when none was sent. */
  id: string;
  /** Feedback kind (section 11 `feedback_events.kind`). */
  kind: 'note' | 'direct-change' | 'redo' | 'approve';
  /** The feedback text itself. */
  text: string;
  /** Edit the feedback is about, when it is edit-bound. */
  editId?: string;
  /** Format the feedback is about, when it is format-bound. */
  formatId?: string;
  /** Station the feedback is about, when station-bound. */
  station?: string;
  /** Verified author account id: always the authenticated session user. */
  authorId: string;
  /**
   * Author account id claimed in the request body, when one was sent.
   * Unverified by construction (any operator token can claim any id),
   * so it is kept only for triage and never trusted as the author.
   */
  claimedAuthorId?: string;
  /** Frame range the feedback covers (`end` exclusive), when sent. */
  range?: { start: number; end: number };
  /** Note topic, when sent. */
  topic?: string;
  /** Structured response diff for direct changes, when sent. */
  responseDiff?: Record<string, unknown>;
  /** Learning outcome stamp, when sent. */
  outcome?: 'approved-next' | 'changed-again' | 'pending';
  /** When the feedback was recorded (ISO 8601), as sent or server-stamped. */
  createdAt: string;
}

/**
 * Input for {@link SyncEventStore.insertIssueEvent}: the validated
 * request body plus the session author. An `id` is the client event id
 * to dedupe on; without one the store mints a UUID.
 */
export type InsertIssueEventInput = Omit<StoredIssueEvent, 'id' | 'at' | 'authorId'> & {
  /** Client event id to dedupe on; minted by the store when absent. */
  id?: string;
  /** Event time (ISO 8601); stamped by the store when absent. */
  at?: string;
  /** Session user id of the caller. */
  authorId: string;
};

/**
 * Input for {@link SyncEventStore.insertFeedbackEvent}: the validated
 * request body plus the session author, with the same id contract as
 * {@link InsertIssueEventInput}.
 */
export type InsertFeedbackEventInput = Omit<
  StoredFeedbackEvent,
  'id' | 'text' | 'authorId' | 'claimedAuthorId' | 'createdAt'
> & {
  /** Client event id to dedupe on; minted by the store when absent. */
  id?: string;
  /**
   * The feedback text itself. Optional because a `redo` or `approve`
   * event legitimately carries none; stored as an empty string.
   */
  text?: string;
  /**
   * Author account id claimed in the body, when sent. Unverified: it is
   * stored only as `claimedAuthorId`, never as the verified author.
   */
  claimedAuthorId?: string;
  /** Session user id of the caller; stored as the verified author. */
  sessionAuthorId: string;
  /** Record time (ISO 8601); stamped by the store when absent. */
  createdAt?: string;
};

/**
 * Accepted sync events, keyed by event id. Inserting an id that is
 * already stored returns that id and keeps the first record: a sync
 * push that died before marking `pushedAt` resends its batch and the
 * server still stores each event once (idempotent by event id, P9.12).
 */
export interface SyncEventStore {
  /**
   * Stores one issue event, or returns the existing id when the client
   * id was already stored.
   *
   * @param input - The validated event plus its session author.
   * @returns The stored event id.
   */
  insertIssueEvent(input: InsertIssueEventInput): Promise<string>;
  /**
   * Stores one feedback event, with the same dedupe contract.
   *
   * @param input - The validated event plus its session author.
   * @returns The stored event id.
   */
  insertFeedbackEvent(input: InsertFeedbackEventInput): Promise<string>;
  /**
   * Lists stored issue events in acceptance order (tests, diagnostics).
   *
   * @returns A copy of the stored issue events.
   */
  listIssueEvents(): readonly StoredIssueEvent[];
  /**
   * Lists stored feedback events in acceptance order.
   *
   * @returns A copy of the stored feedback events.
   */
  listFeedbackEvents(): readonly StoredFeedbackEvent[];
}

/**
 * The in-memory {@link SyncEventStore} the dev server and tests use:
 * two insertion-ordered maps keyed by event id. Process-lifetime only;
 * the database-backed store replaces it when P13 wires the queries.
 */
export class InMemorySyncEventStore implements SyncEventStore {
  /** Stored issue events by id, in acceptance order. */
  readonly #issuesById = new Map<string, StoredIssueEvent>();

  /** Stored feedback events by id, in acceptance order. */
  readonly #feedbackById = new Map<string, StoredFeedbackEvent>();

  /** Clock for events that arrive without their own stamp. */
  readonly #now: () => Date;

  /**
   * @param now - Clock for server stamps; defaults to the wall clock.
   */
  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  /**
   * Stores one issue event unless its client id is already stored.
   *
   * @param input - The validated event plus its session author.
   * @returns The stored (client or minted) event id.
   */
  insertIssueEvent(input: InsertIssueEventInput): Promise<string> {
    const existing = input.id !== undefined ? this.#issuesById.get(input.id) : undefined;
    if (existing !== undefined) {
      // Dedupe is per (author, id): the same author resending after a
      // lost acknowledgement is idempotent, but another author reusing
      // the id is a conflict the caller must surface as 409 (audit m2),
      // never a silent merge into the first author's record.
      if (existing.authorId !== input.authorId) {
        throw new CutwrightError(
          finding(SYNC_EVENT_CONFLICT_CODE, {
            message: `Issue event ${existing.id} was already sent by another author.`,
            data: { id: existing.id },
          }),
        );
      }
      return Promise.resolve(existing.id);
    }
    const { id: clientId, at, ...rest } = input;
    const id = clientId ?? randomUUID();
    this.#issuesById.set(id, { ...rest, id, at: at ?? this.#now().toISOString() });
    return Promise.resolve(id);
  }

  /**
   * Stores one feedback event unless its client id is already stored.
   *
   * @param input - The validated event plus its session author.
   * @returns The stored (client or minted) event id.
   */
  insertFeedbackEvent(input: InsertFeedbackEventInput): Promise<string> {
    const existing = input.id !== undefined ? this.#feedbackById.get(input.id) : undefined;
    if (existing !== undefined) {
      if (existing.authorId !== input.sessionAuthorId) {
        throw new CutwrightError(
          finding(SYNC_EVENT_CONFLICT_CODE, {
            message: `Feedback event ${existing.id} was already sent by another author.`,
            data: { id: existing.id },
          }),
        );
      }
      return Promise.resolve(existing.id);
    }
    const { id: clientId, sessionAuthorId, claimedAuthorId, createdAt, text, ...rest } = input;
    const id = clientId ?? randomUUID();
    this.#feedbackById.set(id, {
      ...rest,
      text: text ?? '',
      id,
      // The session is the only verified author identity; a claimed body
      // author is preserved separately and can never override it.
      authorId: sessionAuthorId,
      ...(claimedAuthorId !== undefined ? { claimedAuthorId } : {}),
      createdAt: createdAt ?? this.#now().toISOString(),
    });
    return Promise.resolve(id);
  }

  /** Returns a copy of the stored issue events in acceptance order. */
  listIssueEvents(): readonly StoredIssueEvent[] {
    return [...this.#issuesById.values()];
  }

  /** Returns a copy of the stored feedback events in acceptance order. */
  listFeedbackEvents(): readonly StoredFeedbackEvent[] {
    return [...this.#feedbackById.values()];
  }
}
