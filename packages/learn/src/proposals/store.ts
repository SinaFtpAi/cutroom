import { CutroomError, finding } from '../../../core/src/findings.js';

import type { ProposalRow, ProposalStore } from './types.js';

/**
 * In-memory proposal store (P13.05; `plan/architecture.md` section 11
 * `proposals`): one row per proposal id for tests and the dev server.
 * The server can replace it with a PostgreSQL-backed store without
 * changing the learning pass. Rows are cloned in and out so callers
 * cannot mutate stored state by accident.
 */
export class InMemoryProposalStore implements ProposalStore {
  /** Stored rows by proposal id, in insertion order. */
  readonly #rows = new Map<string, ProposalRow>();

  /**
   * Inserts one proposal row; a duplicate id is refused like the
   * database primary key would refuse it.
   *
   * @param proposal - Complete row to store.
   * @returns A copy of the stored row.
   * @throws {CutroomError} CR-E1104 when the proposal id is already stored.
   */
  insert(proposal: ProposalRow): Promise<ProposalRow> {
    if (this.#rows.has(proposal.id)) {
      return Promise.reject(
        new CutroomError(
          finding('CR-E1104', {
            message: `A proposal with id '${proposal.id}' already exists.`,
            hint: 'Let the store mint a fresh proposal id instead of inserting a duplicate.',
          }),
        ),
      );
    }
    const stored = structuredClone(proposal);
    this.#rows.set(stored.id, stored);
    return Promise.resolve(structuredClone(stored));
  }

  /**
   * Finds one proposal by id.
   *
   * @param id - Proposal id to look up.
   * @returns A copy of the row, or undefined when unknown.
   */
  findById(id: string): Promise<ProposalRow | undefined> {
    const row = this.#rows.get(id);
    return Promise.resolve(row === undefined ? undefined : structuredClone(row));
  }

  /**
   * Lists every stored proposal in insertion order.
   *
   * @returns Copies of the rows.
   */
  list(): Promise<ProposalRow[]> {
    return Promise.resolve([...this.#rows.values()].map((row) => structuredClone(row)));
  }

  /**
   * Lists one format's proposals in insertion order.
   *
   * @param formatId - Format id to filter by.
   * @returns Copies of the matching rows.
   */
  listByFormat(formatId: string): Promise<ProposalRow[]> {
    return Promise.resolve(
      [...this.#rows.values()]
        .filter((row) => row.formatId === formatId)
        .map((row) => structuredClone(row)),
    );
  }
}
