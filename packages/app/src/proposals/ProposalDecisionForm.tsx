import type { AppLanguage } from '../i18n/messages.js';

import { translateProposals } from './messages.js';
import type { ProposalsMessageKey } from './messages.js';
import { proposalDecidable } from './proposals.js';
import type { ProposalDecision, ProposalView } from './types.js';

/**
 * The owner decision controls of one proposal card (task P13.09):
 * approve, reject with support for a reason and ask for a change.
 * Approve stays disabled until the proposal is ready with its evidence
 * and replay numbers; reject and ask-for-changes work on any undecided
 * proposal, as P13.08 allows.
 */

/**
 * Props of {@link ProposalDecisionForm}.
 */
export interface ProposalDecisionFormProps {
  /** The proposal being decided. */
  proposal: ProposalView;
  /** The interface language. */
  language: AppLanguage;
  /** The current decision note. */
  note: string;
  /** The validation error key, when present. */
  error?: ProposalsMessageKey | undefined;
  /** Whether a decision is currently saving. */
  deciding: boolean;
  /** Updates the decision note. */
  onNoteChange: (proposalId: string, value: string) => void;
  /** Records one owner decision. */
  onDecide: (proposal: ProposalView, decision: ProposalDecision) => void;
}

/**
 * Renders the decision note and the three owner action buttons.
 *
 * @param props - Proposal, language, note, error, saving state and callbacks.
 * @returns The decision form.
 */
export function ProposalDecisionForm(props: ProposalDecisionFormProps) {
  const { proposal, language, note, error, deciding, onNoteChange, onDecide } = props;
  const tp = (key: ProposalsMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateProposals(language, key, slots);
  const canApprove = proposalDecidable(proposal, 'approved');
  const canReject = proposalDecidable(proposal, 'rejected');
  const canAsk = proposalDecidable(proposal, 'changes');

  return (
    <div className="proposal-decision" data-testid={`proposal-decision-form-${proposal.id}`}>
      <label>
        {tp('proposals.noteLabel')}
        <textarea
          data-testid={`proposal-note-${proposal.id}`}
          value={note}
          placeholder={tp('proposals.notePlaceholder')}
          onChange={(event) => {
            onNoteChange(proposal.id, event.target.value);
          }}
        />
      </label>
      {error === undefined ? null : (
        <p role="alert" data-testid={`proposal-error-${proposal.id}`}>
          {tp(error)}
        </p>
      )}
      <div className="proposal-actions">
        <button
          type="button"
          data-testid={`proposal-approve-${proposal.id}`}
          disabled={deciding || !canApprove}
          onClick={() => {
            onDecide(proposal, 'approved');
          }}
        >
          {tp('proposals.approve')}
        </button>
        <button
          type="button"
          data-testid={`proposal-reject-${proposal.id}`}
          disabled={deciding || !canReject}
          onClick={() => {
            onDecide(proposal, 'rejected');
          }}
        >
          {tp('proposals.reject')}
        </button>
        <button
          type="button"
          data-testid={`proposal-ask-${proposal.id}`}
          disabled={deciding || !canAsk}
          onClick={() => {
            onDecide(proposal, 'changes');
          }}
        >
          {tp('proposals.askChanges')}
        </button>
      </div>
    </div>
  );
}
