import type { ReplayStorePort } from './ports.js';
import type { ProposalEvalRow, ProposalState, ReplayProposalRow } from './types.js';

/**
 * In-memory proposal and evaluation store for replay tests (P13.06). It
 * clones rows in and out, like the learning-pass and judge stores, so a
 * caller mutating a returned row cannot corrupt stored state or assertions.
 */
export class InMemoryReplayStore implements ReplayStorePort {
  /** Proposal rows by id. */
  private readonly proposals = new Map<string, ReplayProposalRow>();

  /** Evaluation rows by proposal id. */
  private readonly evals = new Map<string, ProposalEvalRow[]>();

  /**
   * Stores one proposal row, replacing any row with the same id.
   *
   * @param proposal - Proposal to store.
   * @returns A resolved promise when stored.
   */
  insertProposal(proposal: ReplayProposalRow): Promise<void> {
    this.proposals.set(proposal.id, structuredClone(proposal));
    return Promise.resolve();
  }

  /**
   * Lists every stored proposal in insertion order.
   *
   * @returns Cloned proposal rows.
   */
  listProposals(): Promise<ReplayProposalRow[]> {
    return Promise.resolve(
      [...this.proposals.values()].map((proposal) => structuredClone(proposal)),
    );
  }

  /**
   * Loads one proposal row by id.
   *
   * @param proposalId - Proposal id to read.
   * @returns A cloned proposal, or undefined when it does not exist.
   */
  findProposal(proposalId: string): Promise<ReplayProposalRow | undefined> {
    const proposal = this.proposals.get(proposalId);
    return Promise.resolve(proposal === undefined ? undefined : structuredClone(proposal));
  }

  /**
   * Updates one proposal's state; a missing proposal is a no-op because
   * the runner already validated its existence.
   *
   * @param proposalId - Proposal id to update.
   * @param state - New proposal state.
   * @returns A resolved promise when updated.
   */
  setProposalState(proposalId: string, state: ProposalState): Promise<void> {
    const proposal = this.proposals.get(proposalId);
    if (proposal !== undefined) {
      this.proposals.set(proposalId, { ...proposal, state });
    }
    return Promise.resolve();
  }

  /**
   * Replaces every evaluation row of one proposal.
   *
   * @param proposalId - Proposal whose rows are replaced.
   * @param evals - New evaluation rows.
   * @returns A resolved promise when stored.
   */
  replaceProposalEvals(proposalId: string, evals: readonly ProposalEvalRow[]): Promise<void> {
    this.evals.set(
      proposalId,
      evals.map((row) => structuredClone(row)),
    );
    return Promise.resolve();
  }

  /**
   * Lists the stored evaluation rows of one proposal.
   *
   * @param proposalId - Proposal id to read.
   * @returns Cloned evaluation rows, empty when none exist.
   */
  listProposalEvals(proposalId: string): Promise<ProposalEvalRow[]> {
    return Promise.resolve((this.evals.get(proposalId) ?? []).map((row) => structuredClone(row)));
  }
}
