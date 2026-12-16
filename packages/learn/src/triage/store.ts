import type { IssueTriageDraft, TriageDraftStore } from './types.js';

/**
 * In-memory triage draft store (P13.04, F-132): one latest draft per
 * issue for tests and the dev server. The server can replace it with a
 * PostgreSQL-backed store without changing the triage run. Drafts are
 * cloned in and out so callers cannot mutate stored state by accident.
 */
export class InMemoryTriageDraftStore implements TriageDraftStore {
  /** Stored drafts keyed by issue id, kept in first-save order. */
  readonly #draftsByIssue = new Map<string, IssueTriageDraft>();

  /**
   * Saves one issue's draft, replacing any earlier draft for that issue.
   *
   * @param draft - The draft to store.
   */
  save(draft: IssueTriageDraft): Promise<void> {
    this.#draftsByIssue.set(draft.issueId, structuredClone(draft));
    return Promise.resolve();
  }

  /**
   * Reads one issue's stored draft.
   *
   * @param issueId - Issue id to look up.
   * @returns A copy of the draft, or undefined when none was stored.
   */
  get(issueId: string): Promise<IssueTriageDraft | undefined> {
    const draft = this.#draftsByIssue.get(issueId);
    return Promise.resolve(draft === undefined ? undefined : structuredClone(draft));
  }

  /**
   * Lists every stored draft in save order.
   *
   * @returns Copies of the stored drafts.
   */
  list(): Promise<IssueTriageDraft[]> {
    return Promise.resolve(
      [...this.#draftsByIssue.values()].map((draft) => structuredClone(draft)),
    );
  }
}
