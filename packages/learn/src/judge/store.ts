import type { JudgeScoreRow, JudgeScoreStore } from './types.js';

/**
 * In-memory `judge_scores` store (P13.02): the persistence tests and the
 * dev server use until a PostgreSQL adapter over `packages/db` replaces
 * it without changing the score table logic. Rows keep insertion order
 * and are deep-copied on every way in and out.
 */

/**
 * Deep-copies one stored value so callers cannot mutate the store's
 * rows (a recorded output handed in must not rewrite history).
 *
 * @param value - The value to copy.
 * @returns The copy.
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Process-local judge score table for tests and the dev server: rows
 * keyed by score id and kept in insertion order.
 */
export class InMemoryJudgeScoreStore implements JudgeScoreStore {
  /** Stored rows by id, in insertion order. */
  readonly #rows = new Map<string, JudgeScoreRow>();

  /**
   * Inserts one score row.
   *
   * @param row - The complete row to store.
   * @returns The stored row.
   */
  insert(row: JudgeScoreRow): Promise<JudgeScoreRow> {
    const stored = clone(row);
    this.#rows.set(stored.id, stored);
    return Promise.resolve(clone(stored));
  }

  /**
   * Sets `agreed_with_approver` on one stored row.
   *
   * @param id - Score row id to update.
   * @param agreedWithApprover - Whether the judge matched the approver.
   * @returns The updated row, or undefined when the id is unknown.
   */
  updateAgreement(id: string, agreedWithApprover: boolean): Promise<JudgeScoreRow | undefined> {
    const existing = this.#rows.get(id);
    if (existing === undefined) {
      return Promise.resolve(undefined);
    }
    const updated: JudgeScoreRow = { ...existing, agreedWithApprover };
    this.#rows.set(id, updated);
    return Promise.resolve(clone(updated));
  }

  /**
   * Lists every stored row in insertion order.
   *
   * @returns A copy of the stored rows.
   */
  list(): Promise<JudgeScoreRow[]> {
    return Promise.resolve(clone([...this.#rows.values()]));
  }
}
