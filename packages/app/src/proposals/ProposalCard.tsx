import type { ProjectRole } from '@cutwright/schema';

import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { translateProposals } from './messages.js';
import type { ProposalsMessageKey } from './messages.js';
import { ProposalDecisionForm } from './ProposalDecisionForm.js';
import {
  canDecideProposal,
  proposalChangeLines,
  proposalDecisionBlockers,
  proposalDecisionTextKey,
  proposalEvidenceCountText,
  proposalFormatVersionText,
  proposalIsDecided,
  proposalKindLabelKey,
  proposalReplayEditCount,
  proposalStateLabelKey,
  replayMetricLabelKey,
  replayVerdictLabelKey,
  summariseReplayEvals,
} from './proposals.js';
import type { ProposalDecision, ProposalView } from './types.js';

/**
 * One proposal card (task P13.09, `plan/factory.md` section 6 and design
 * spec section 11): kind and state chips, change in words or diff,
 * evidence event ids, replay numbers baseline against candidate, the
 * approval blockers on an undecided proposal, and the owner actions.
 */

/**
 * Props of {@link ProposalCard}.
 */
export interface ProposalCardProps {
  /** The proposal to show. */
  proposal: ProposalView;
  /** The signed-in user's role. */
  role: ProjectRole;
  /** The interface language. */
  language: AppLanguage;
  /** The current decision note. */
  note: string;
  /** The validation error key, when present. */
  error?: ProposalsMessageKey | undefined;
  /** Whether a decision is currently saving. */
  deciding: boolean;
  /** The decision made in this session, when present. */
  statusDecision?: ProposalDecision | undefined;
  /** Updates the decision note. */
  onNoteChange: (proposalId: string, value: string) => void;
  /** Records one owner decision. */
  onDecide: (proposal: ProposalView, decision: ProposalDecision) => void;
}

/**
 * One replay value in the language's digits, or empty text when absent.
 *
 * @param value - The value, or null.
 * @param language - The language to write in.
 * @returns The formatted value.
 */
function replayValueText(value: number | null, language: AppLanguage): string {
  return value === null ? '' : formatNumber(value, language);
}

/**
 * Renders one proposal card with its evidence, replay table, blockers
 * and owner decision form.
 *
 * @param props - Proposal, role, language, status and callbacks.
 * @returns The proposal list item.
 */
export function ProposalCard(props: ProposalCardProps) {
  const { proposal, role, language, note, error, deciding, statusDecision } = props;
  const tp = (key: ProposalsMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateProposals(language, key, slots);
  const blockers = proposalDecisionBlockers(proposal, 'approved');
  const replay = summariseReplayEvals(proposal.evals);
  const versionText = proposalFormatVersionText(proposal, language);
  const decided = proposalIsDecided(proposal);
  const showDecisionForm = canDecideProposal(role, proposal, 'rejected');

  return (
    <li className="proposal-card" data-testid="proposal-card" data-proposal-id={proposal.id}>
      <div className="proposal-head">
        <span className="proposal-chip" data-testid="proposal-kind">
          {tp(proposalKindLabelKey(proposal.kind))}
        </span>
        <span className="proposal-chip" data-testid="proposal-state" data-state={proposal.state}>
          {tp(proposalStateLabelKey(proposal.state))}
        </span>
        <h2>{proposal.title}</h2>
      </div>
      {proposal.formatId === null ? null : (
        <p className="proposal-meta">{tp('proposals.formatLabel', { id: proposal.formatId })}</p>
      )}
      <h3>{tp('proposals.changeTitle')}</h3>
      <ul className="proposal-change" data-testid="proposal-change">
        {proposalChangeLines(proposal.change).map((line, index) => (
          <li key={`${line.kind}-${String(index)}`}>
            {line.kind === 'value' && line.key !== undefined ? (
              <>
                <span className="latin-island">{line.key}</span>: {line.text}
              </>
            ) : (
              line.text
            )}
          </li>
        ))}
      </ul>
      <h3>{tp('proposals.evidenceTitle')}</h3>
      <div data-testid="proposal-evidence">
        {proposal.evidenceEventIds.length === 0 ? (
          <p>{tp('proposals.evidenceEmpty')}</p>
        ) : (
          <>
            <p>{proposalEvidenceCountText(proposal, language)}</p>
            <ul>
              {proposal.evidenceEventIds.map((eventId) => (
                <li key={eventId} className="latin-island" data-testid="proposal-evidence-id">
                  {eventId}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <h3>
        {tp('proposals.replayTitle', {
          count: formatNumber(proposalReplayEditCount(proposal), language),
        })}
      </h3>
      {proposal.evals.length === 0 ? (
        <p data-testid="proposal-replay-empty">{tp('proposals.replayEmpty')}</p>
      ) : (
        <table className="proposal-replay" data-testid="proposal-replay">
          <thead>
            <tr>
              <th scope="col">{tp('proposals.changeTitle')}</th>
              <th scope="col">{tp('proposals.baseline')}</th>
              <th scope="col">{tp('proposals.candidate')}</th>
              <th scope="col">{tp('proposals.verdictTitle')}</th>
            </tr>
          </thead>
          <tbody>
            {replay.map((metric) => (
              <tr key={metric.metric} data-testid="proposal-replay-row">
                <th scope="row">{tp(replayMetricLabelKey(metric.metric))}</th>
                <td>{replayValueText(metric.baseline, language)}</td>
                <td>{replayValueText(metric.candidate, language)}</td>
                <td>{tp(replayVerdictLabelKey(metric.verdict))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {decided || blockers.length === 0 ? null : (
        <div className="proposal-blockers" data-testid="proposal-not-decidable">
          <p>{tp('proposals.notDecidable')}</p>
          <ul>
            {blockers.map((blocker) => (
              <li key={blocker}>{tp(blocker)}</li>
            ))}
          </ul>
        </div>
      )}
      {showDecisionForm ? (
        <ProposalDecisionForm
          proposal={proposal}
          language={language}
          note={note}
          error={error}
          deciding={deciding}
          onNoteChange={props.onNoteChange}
          onDecide={props.onDecide}
        />
      ) : null}
      {statusDecision === undefined ? null : (
        <p role="status" data-testid={`proposal-status-${proposal.id}`}>
          {tp(proposalDecisionTextKey(statusDecision))}
        </p>
      )}
      {versionText === null ? null : (
        <p className="proposal-meta" data-testid={`proposal-version-${proposal.id}`}>
          {versionText}
        </p>
      )}
      {proposal.decidedNote === null ? null : (
        <p className="proposal-meta" data-testid={`proposal-decided-note-${proposal.id}`}>
          {proposal.decidedNote}
        </p>
      )}
    </li>
  );
}
