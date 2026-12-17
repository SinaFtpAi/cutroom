import { useEffect, useState } from 'react';
import type { ProjectRole } from '@cutwright/schema';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import './proposals.css';

import type { ProposalsApi } from './api.js';
import { translateProposals } from './messages.js';
import type { ProposalsMessageKey } from './messages.js';
import { ProposalCard } from './ProposalCard.js';
import { applyProposalDecision, sortProposals, validateProposalDecision } from './proposals.js';
import type { ProposalDecision, ProposalView } from './types.js';

/**
 * The Proposals page (task P13.09, `plan/factory.md` section 6 and
 * design spec section 11): one card per proposal with its kind and
 * state, change in words or diff, evidence event ids, replay numbers
 * baseline against candidate, and the owner actions approve, reject
 * with a reason and ask for a change. Approve needs a ready proposal
 * with evidence and replay numbers; reject and ask-for-changes work on
 * any undecided proposal (P13.08).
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
 * the proposal cards. The page keeps load, note, error and decision
 * state in one place so the card and form components stay presentational;
 * that small state table is why this function is longer than the pure
 * helpers beside it.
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
   * card, keeping detail a narrow reply omitted.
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

  /**
   * Updates one proposal's decision note and clears its stale form error.
   *
   * @param proposalId - Proposal id.
   * @param value - The typed note.
   */
  function onNoteChange(proposalId: string, value: string): void {
    setNotes((current) => ({ ...current, [proposalId]: value }));
    setErrors((current) => (proposalId in current ? withoutKey(current, proposalId) : current));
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
          {proposals.map((proposal) => (
            <ProposalCard
              key={proposal.id}
              proposal={proposal}
              role={role}
              language={language}
              note={notes[proposal.id] ?? ''}
              error={errors[proposal.id]}
              deciding={decidingId !== null}
              statusDecision={decided[proposal.id]}
              onNoteChange={onNoteChange}
              onDecide={onDecide}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
