import type { FeedbackEventOutcome, FeedbackEventRow } from './types.js';

/**
 * Fields an update may patch on one stored feedback event. The table
 * only ever attaches a response diff and settles an outcome, so the
 * patch is a closed pair instead of a general row rewrite.
 */
export interface FeedbackEventPatch {
  /** Response document to store, when updating it. */
  responseDiff?: Readonly<Record<string, unknown>>;
  /** Outcome to store, when settling the event. */
  outcome?: FeedbackEventOutcome;
}

/**
 * Result of an idempotent insert: the stored row and whether this call
 * created it or returned an earlier row with the same id.
 */
export interface InsertFeedbackEventResult {
  /** The stored row (the earlier one when the id existed). */
  record: FeedbackEventRow;
  /** True when this call inserted the row. */
  inserted: boolean;
}

/**
 * Persistence for the `feedback_events` table (P13.01). The in-memory
 * implementation serves tests and the dev server; a PostgreSQL adapter
 * over `packages/db` replaces it without changing the table logic.
 */
export interface FeedbackEventStore {
  /**
   * Inserts one row unless its id is already stored.
   *
   * @param record - The complete row to store.
   * @returns The stored row and whether it was newly inserted.
   */
  insertIfAbsent(record: FeedbackEventRow): Promise<InsertFeedbackEventResult>;
  /**
   * Applies one patch to a stored row.
   *
   * @param id - Event id to update.
   * @param patch - Response diff and/or outcome to set.
   * @returns The updated row, or undefined when the id is unknown.
   */
  update(id: string, patch: FeedbackEventPatch): Promise<FeedbackEventRow | undefined>;
  /**
   * Lists every stored row in write order.
   *
   * @returns A copy of the stored rows.
   */
  list(): Promise<FeedbackEventRow[]>;
}

/**
 * Deep-copies one stored value so callers cannot mutate the store's rows.
 *
 * @param value - The value to copy.
 * @returns The copy.
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Process-local feedback table for tests and the dev server: rows keyed
 * by event id and kept in insertion order, matching the database primary
 * key and the P9.12 idempotent-sync contract.
 */
export class InMemoryFeedbackEventStore implements FeedbackEventStore {
  /** Stored rows by event id, in insertion order. */
  readonly #rows = new Map<string, FeedbackEventRow>();

  /**
   * Inserts one row unless its id is already stored, keeping the first.
   *
   * @param record - The complete row to store.
   * @returns The stored row and whether it was inserted now.
   */
  insertIfAbsent(record: FeedbackEventRow): Promise<InsertFeedbackEventResult> {
    const existing = this.#rows.get(record.id);
    if (existing !== undefined) {
      return Promise.resolve({ record: clone(existing), inserted: false });
    }
    const stored = clone(record);
    this.#rows.set(stored.id, stored);
    return Promise.resolve({ record: clone(stored), inserted: true });
  }

  /**
   * Applies one patch to a stored row.
   *
   * @param id - Event id to update.
   * @param patch - Response diff and/or outcome to set.
   * @returns The updated row, or undefined when the id is unknown.
   */
  update(id: string, patch: FeedbackEventPatch): Promise<FeedbackEventRow | undefined> {
    const existing = this.#rows.get(id);
    if (existing === undefined) {
      return Promise.resolve(undefined);
    }
    if (patch.responseDiff !== undefined) {
      existing.responseDiff = clone(patch.responseDiff);
    }
    if (patch.outcome !== undefined) {
      existing.outcome = patch.outcome;
    }
    const updated = clone(existing);
    this.#rows.set(id, updated);
    return Promise.resolve(clone(updated));
  }

  /**
   * Lists every stored row in insertion order.
   *
   * @returns A copy of the stored rows.
   */
  list(): Promise<FeedbackEventRow[]> {
    return Promise.resolve(clone([...this.#rows.values()]));
  }
}
