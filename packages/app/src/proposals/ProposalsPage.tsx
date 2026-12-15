import { useEffect, useState } from 'react';
import type { ProjectRole } from '@cutroom/schema';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import './proposals.css';

import type { ProposalsApi } from './api.js';
import { translateProposals } from './messages.js';
import type { ProposalsMessageKey } from './messages.js';
import {
  applyProposalDecision,
  canDecideProposal,
  proposalChangeLines,
  proposalDecisionBlockers,
  proposalDecisionTextKey,
  proposalEvidenceCountText,
  proposalFormatVersionText,
  proposalKindLabelKey,
  proposalReplayEditCount,
  proposalStateLabelKey,
  replayMetricLabelKey,
  replayVerdictLabelKey,
  sortProposals,
  summariseReplayEvals,
  validateProposalDecision,
} from './proposals.js';
import type { ProposalDecision, ProposalView } from './types.js';

/**
 * The Proposals page (task P13.09, `plan/factory.md` section 6 and
 * design spec section 11): one card per proposal with its kind and
 * state, change in words or diff, evidence event ids, replay numbers
 * baseline against candidate, and the owner actions approve, reject
 * with a reason and ask for a change. A proposal without evidence or
 * replay numbers is not decidable and the card says why.
 */

/**
 * Props of {@link ProposalsPage}.
 */
export interface ProposalsPageProps {
  /** The proposals API the page loads and decides through. */
  api: ProposalsApi;
  /** The interface language. */
  language: AppLanguage;
  /** The viewer's project role; absent reads as viewer. */
  role?: ProjectRole | undefined;
  /** Preloaded proposals for first paint (tests and static render). */
  initialProposals?: readonly ProposalView[] | undefined;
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
 * A copy of one record without one key, used after a decision so a stale
 * note or form error cannot follow the card into its next state.
 *
 * @param record - The record to copy.
 * @param key - The key to leave out.
 * @returns A new record without the key.
 */
function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) {
      next[entryKey] = value;
    }
  }
  return next;
}

/**
 * The Proposals page: loading, a failure with retry, the empty state, or
 * the proposal cards.
 *
 * @param props - API, language, role and preloaded proposals.
 * @returns The Proposals page.
 */
export function ProposalsPage(props: ProposalsPageProps) {
  const { api, language, role = 'viewer' } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const tp = (key: ProposalsMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateProposals(language, key, slots);
  const [proposals, setProposals] = useState<ProposalView[]>(() =>
    sortProposals(props.initialProposals ?? []),
  );
  const [loaded, setLoaded] = useState(props.initialProposals !== undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, ProposalsMessageKey>>({});
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [decided, setDecided] = useState<Record<string, ProposalDecision>>({});

  useEffect(() => {
    let cancelled = false;
    void api
      .listProposals()
      .then((loadedProposals) => {
        if (cancelled) {
          return;
        }
        setProposals(sortProposals(loadedProposals));
        setLoaded(true);
        setLoadFailed(false);
        setFindings([]);
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        setLoadFailed(true);
        setFindings(
          displayFindingsForError(
            caught,
            language,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [api, attempt, language]);

  /**
   * Records one decision on one proposal and merges the reply into its
   * card.
   *
   * @param proposal - The proposal to decide.
   * @param decision - The owner decision.
   */
  function onDecide(proposal: ProposalView, decision: ProposalDecision): void {
    if (decidingId !== null) {
      return;
    }
    const draft = { decision, note: notes[proposal.id] ?? '' };
    const problem = validateProposalDecision(proposal, draft);
    if (problem !== null) {
      setErrors((current) => ({ ...current, [proposal.id]: problem }));
      return;
    }
    setDecidingId(proposal.id);
    setFindings([]);
    void api
      .decide(proposal.id, draft)
      .then((updated) => {
        setProposals((current) => sortProposals(applyProposalDecision(current, updated)));
        setDecided((current) => ({ ...current, [proposal.id]: decision }));
        setNotes((current) => withoutKey(current, proposal.id));
        setErrors((current) => withoutKey(current, proposal.id));
      })
      .catch((caught: unknown) => {
        setFindings(
          displayFindingsForError(
            caught,
            language,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      })
      .finally(() => {
        setDecidingId(null);
      });
  }

  if (loadFailed) {
    return (
      <section>
        <h1>{tp('proposals.title')}</h1>
        <FindingList findings={findings} />
        <div data-testid="proposals-error">
          <h2>{tp('proposals.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="proposals-retry"
            onClick={() => {
              setAttempt((count) => count + 1);
            }}
          >
            {t('common.retry')}
          </button>
        </div>
      </section>
    );
  }
  if (!loaded) {
    return (
      <section>
        <h1>{tp('proposals.title')}</h1>
        <p role="status">{t('common.loading')}</p>
      </section>
    );
  }

  return (
    <section data-testid="proposals-page">
      <h1>{tp('proposals.title')}</h1>
      <p className="proposal-subtitle">{tp('proposals.subtitle')}</p>
      <FindingList findings={findings} />
      {role === 'owner' ? null : (
        <p className="proposal-meta" data-testid="proposals-owner-hint">
          {tp('proposals.ownerOnlyHint')}
        </p>
      )}
      {proposals.length === 0 ? (
        <div className="proposal-card" data-testid="proposals-empty">
          <h2>{tp('proposals.emptyTitle')}</h2>
          <p>{tp('proposals.emptyBody')}</p>
        </div>
      ) : (
        <ul className="proposal-list">
          {proposals.map((proposal) => {
            const blockers = proposalDecisionBlockers(proposal);
            const replay = summariseReplayEvals(proposal.evals);
            const formError = errors[proposal.id];
            const statusDecision = decided[proposal.id];
            const versionText = proposalFormatVersionText(proposal, language);
            return (
              <li
                key={proposal.id}
                className="proposal-card"
                data-testid="proposal-card"
                data-proposal-id={proposal.id}
              >
                <div className="proposal-head">
                  <span className="proposal-chip" data-testid="proposal-kind">
                    {tp(proposalKindLabelKey(proposal.kind))}
                  </span>
                  <span
                    className="proposal-chip"
                    data-testid="proposal-state"
                    data-state={proposal.state}
                  >
                    {tp(proposalStateLabelKey(proposal.state))}
                  </span>
                  <h2>{proposal.title}</h2>
                </div>
                {proposal.formatId === null ? null : (
                  <p className="proposal-meta latin-island">
                    {tp('proposals.formatLabel', { id: proposal.formatId })}
                  </p>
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
                        <span className="latin-island">{line.text}</span>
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
                          <li
                            key={eventId}
                            className="latin-island"
                            data-testid="proposal-evidence-id"
                          >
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
                          <td className="latin-island">
                            {replayValueText(metric.baseline, language)}
                          </td>
                          <td className="latin-island">
                            {replayValueText(metric.candidate, language)}
                          </td>
                          <td>{tp(replayVerdictLabelKey(metric.verdict))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {blockers.length === 0 ? null : (
                  <div className="proposal-blockers" data-testid="proposal-not-decidable">
                    <p>{tp('proposals.notDecidable')}</p>
                    <ul>
                      {blockers.map((blocker) => (
                        <li key={blocker}>{tp(blocker)}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {canDecideProposal(role, proposal) ? (
                  <div
                    className="proposal-decision"
                    data-testid={`proposal-decision-form-${proposal.id}`}
                  >
                    <label>
                      {tp('proposals.noteLabel')}
                      <textarea
                        data-testid={`proposal-note-${proposal.id}`}
                        value={notes[proposal.id] ?? ''}
                        placeholder={tp('proposals.notePlaceholder')}
                        onChange={(event) => {
                          setNotes((current) => ({
                            ...current,
                            [proposal.id]: event.target.value,
                          }));
                          setErrors((current) =>
                            proposal.id in current ? withoutKey(current, proposal.id) : current,
                          );
                        }}
                      />
                    </label>
                    {formError === undefined ? null : (
                      <p role="alert" data-testid={`proposal-error-${proposal.id}`}>
                        {tp(formError)}
                      </p>
                    )}
                    <div className="proposal-actions">
                      <button
                        type="button"
                        data-testid={`proposal-approve-${proposal.id}`}
                        disabled={decidingId !== null}
                        onClick={() => {
                          onDecide(proposal, 'approved');
                        }}
                      >
                        {tp('proposals.approve')}
                      </button>
                      <button
                        type="button"
                        data-testid={`proposal-reject-${proposal.id}`}
                        disabled={decidingId !== null}
                        onClick={() => {
                          onDecide(proposal, 'rejected');
                        }}
                      >
                        {tp('proposals.reject')}
                      </button>
                      <button
                        type="button"
                        data-testid={`proposal-ask-${proposal.id}`}
                        disabled={decidingId !== null}
                        onClick={() => {
                          onDecide(proposal, 'changes');
                        }}
                      >
                        {tp('proposals.askChanges')}
                      </button>
                    </div>
                  </div>
                ) : null}
                {statusDecision === undefined ? null : (
                  <p role="status" data-testid={`proposal-status-${proposal.id}`}>
                    {tp(proposalDecisionTextKey(statusDecision))}
                  </p>
                )}
                {versionText === null ? null : (
                  <p
                    className="proposal-meta latin-island"
                    data-testid={`proposal-version-${proposal.id}`}
                  >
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
          })}
        </ul>
      )}
    </section>
  );
}
