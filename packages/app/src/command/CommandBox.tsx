import { useEffect, useRef, useState } from 'react';

import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import type { AppLanguage } from '../i18n/messages.js';
import { useActionCenter } from '../actions/ActionCenter.js';
import { ActionStatusCard } from '../actions/ActionStatusCard.js';
import type { CommandPageContext, CommandProposal } from '../actions/api.js';
import { translateCommand } from './messages.js';
import type { CommandMessageKey } from './messages.js';

import './command.css';

/**
 * Command box (task P12.09, design spec section 6, factory section
 * 4b): present on every page, focused with Ctrl K or Cmd K, it sends
 * typed English or Persian text and the page's context to
 * `POST /api/command`, shows the proposed actions, runs them on one
 * click (a destructive or publish action waits for a second click),
 * and shows every started action with its plan, progress, result and
 * undo. It never proposes an approval or proposal decision itself; the
 * server's registry determines what may be proposed.
 */

/**
 * Props of {@link CommandBox}.
 */
export interface CommandBoxProps {
  /** The interface language. */
  language: AppLanguage;
  /** The ids of the page the box is mounted on. */
  context: CommandPageContext;
}

/**
 * One proposal row with the pending confirmation state, when the
 * server kept the dispatched action proposed until a person confirms.
 */
interface ProposalEntry {
  /** Proposal returned by the command parser. */
  proposal: CommandProposal;
  /** Row id the dispatch reply tracked before confirmation. */
  actionId?: string | undefined;
  /** Proposed action row id waiting for confirmation. */
  pendingActionId?: string | undefined;
}

/**
 * The command box and its proposal and action panels.
 *
 * @param props - Language and current page context.
 * @returns The command box element.
 */
export function CommandBox(props: CommandBoxProps) {
  const { language, context } = props;
  const center = useActionCenter();
  const t = (key: CommandMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateCommand(language, key, slots);
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [searched, setSearched] = useState(false);
  const [proposals, setProposals] = useState<ProposalEntry[]>([]);
  const [armedIndex, setArmedIndex] = useState<number | undefined>(undefined);
  const [runningIndex, setRunningIndex] = useState<number | undefined>(undefined);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [trackedIds, setTrackedIds] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  // Ctrl K or Cmd K focuses the box on every page; Escape closes the
  // proposal list or disarms a confirmation first, as a menu would.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        inputRef.current?.focus();
        return;
      }
      if (event.key !== 'Escape') {
        return;
      }
      if (armedIndex !== undefined) {
        setArmedIndex(undefined);
      } else if (proposals.length > 0) {
        setProposals([]);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [armedIndex, proposals.length]);

  /**
   * Sends the typed text and page context to the command endpoint.
   *
   * @param event - The form submit event.
   */
  function onSubmit(event: { preventDefault: () => void }): void {
    event.preventDefault();
    const trimmed = text.trim();
    if (trimmed === '' || submitting) {
      return;
    }
    setSubmitting(true);
    setFindings([]);
    setSearched(false);
    setProposals([]);
    setArmedIndex(undefined);
    void center
      .propose(trimmed, context)
      .then((items) => {
        setProposals(items.map((proposal) => ({ proposal })));
        setSearched(true);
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
        setSubmitting(false);
      });
  }

  /**
   * Adds action ids to the tracked list without duplicates.
   *
   * @param actionIds - Action row ids now shown as cards.
   */
  function trackActionIds(actionIds: readonly string[]): void {
    setTrackedIds((previous) => {
      let next = previous;
      for (const actionId of actionIds) {
        if (!next.includes(actionId)) {
          next = [...next, actionId];
        }
      }
      return next;
    });
  }

  /**
   * Runs one proposal, arming a destructive or publish action first so
   * its second click is the person's confirmation. A reply that keeps
   * the action awaiting confirmation keeps the proposal row and turns
   * its next click into the server confirmation request.
   *
   * @param index - Proposal position in the list.
   * @param entry - Proposal entry with its pending confirmation state.
   */
  async function runProposal(index: number, entry: ProposalEntry): Promise<void> {
    const { proposal } = entry;
    if (entry.pendingActionId !== undefined) {
      setRunningIndex(index);
      setFindings([]);
      try {
        const confirmed = await center.confirmAction(entry.pendingActionId);
        if (confirmed.status === 'awaiting-confirmation' || confirmed.state === 'proposed') {
          const pendingActionId = confirmed.pendingActionId ?? confirmed.actionId;
          setProposals((previous) =>
            previous.map((item, position) =>
              position === index ? { ...item, pendingActionId } : item,
            ),
          );
          return;
        }
        trackActionIds([
          ...(entry.actionId === undefined ? [] : [entry.actionId]),
          confirmed.actionId,
        ]);
        setProposals((previous) => previous.filter((_, position) => position !== index));
      } catch (caught: unknown) {
        setFindings(
          displayFindingsForError(
            caught,
            language,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      } finally {
        setRunningIndex(undefined);
      }
      return;
    }
    if (proposal.requiresConfirmation && armedIndex !== index) {
      setArmedIndex(index);
      return;
    }
    setArmedIndex(undefined);
    setRunningIndex(index);
    setFindings([]);
    try {
      const submission = await center.runAction(
        proposal.action,
        proposal.input,
        proposal.requiresConfirmation ? { confirmed: true } : undefined,
      );
      if (submission.status === 'awaiting-confirmation' || submission.state === 'proposed') {
        const pendingActionId = submission.pendingActionId ?? submission.actionId;
        setProposals((previous) =>
          previous.map((item, position) =>
            position === index ? { ...item, actionId: submission.actionId, pendingActionId } : item,
          ),
        );
        return;
      }
      trackActionIds([submission.actionId]);
      setProposals((previous) => previous.filter((_, position) => position !== index));
    } catch (caught: unknown) {
      setFindings(
        displayFindingsForError(
          caught,
          language,
          'error.requestFailed.message',
          'error.requestFailed.hint',
        ),
      );
    } finally {
      setRunningIndex(undefined);
    }
  }

  const trackedActions = trackedIds
    .map((id) => center.actions.find((action) => action.id === id))
    .filter((action): action is NonNullable<typeof action> => action !== undefined);

  return (
    <div data-testid="command-box" aria-label={t('command.label')} role="region">
      <form onSubmit={onSubmit}>
        <label htmlFor="command-box-input">{t('command.label')}</label>{' '}
        <input
          ref={inputRef}
          id="command-box-input"
          data-testid="command-input"
          type="text"
          autoComplete="off"
          value={text}
          placeholder={t('command.placeholder')}
          aria-describedby="command-box-shortcut"
          onChange={(event) => {
            setText(event.target.value);
          }}
        />{' '}
        <button type="submit" disabled={submitting}>
          {submitting ? t('command.busy') : t('command.submit')}
        </button>{' '}
        <span id="command-box-shortcut">{t('command.shortcutHint')}</span>
      </form>

      <FindingList findings={findings} />

      {searched && proposals.length === 0 ? (
        <p data-testid="command-empty">{t('command.empty')}</p>
      ) : null}

      {proposals.length > 0 ? (
        <section data-testid="command-proposals" aria-label={t('command.proposalsTitle')}>
          <h3>{t('command.proposalsTitle')}</h3>
          <ul>
            {proposals.map((entry, index) => {
              const { proposal } = entry;
              const armed = armedIndex === index;
              const pending = entry.pendingActionId !== undefined;
              const needsClick = armed || pending;
              const label = proposal.title ?? proposal.action;
              const runLabel = needsClick
                ? t('command.confirm', { action: proposal.action })
                : `${t('command.run')} ${proposal.action}`;
              return (
                <li
                  key={`${proposal.action}-${String(index)}`}
                  data-testid="command-proposal"
                  data-action={proposal.action}
                  {...(entry.pendingActionId === undefined
                    ? {}
                    : { 'data-pending-action-id': entry.pendingActionId })}
                >
                  <strong data-testid="command-proposal-title">{label}</strong>{' '}
                  <code dir="ltr">{proposal.action}</code>{' '}
                  <code dir="ltr">{JSON.stringify(proposal.input)}</code>{' '}
                  {proposal.description === undefined ? null : <span>{proposal.description}</span>}{' '}
                  {proposal.requiresConfirmation ? (
                    <span data-testid="command-needs-confirmation">
                      {t('command.needsConfirmation')}
                    </span>
                  ) : null}{' '}
                  <button
                    type="button"
                    disabled={runningIndex !== undefined}
                    aria-label={runLabel}
                    onClick={() => {
                      void runProposal(index, entry);
                    }}
                  >
                    {needsClick
                      ? t('command.confirm', { action: proposal.action })
                      : t('command.run')}
                  </button>
                  {armed ? (
                    <p data-testid="command-confirm-hint">{t('command.confirmHint')}</p>
                  ) : null}
                  {pending ? (
                    <p data-testid="command-pending-hint">{t('command.awaitingConfirmation')}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {trackedActions.length > 0 ? (
        <section data-testid="command-actions" aria-label={t('command.actionsTitle')}>
          <h3>{t('command.actionsTitle')}</h3>
          {trackedActions.map((action) => (
            <ActionStatusCard
              key={action.id}
              action={action}
              language={language}
              onConfirm={(pendingActionId) => center.confirmAction(pendingActionId)}
              onUndo={(versionId) => center.undoVersion(action.id, versionId)}
            />
          ))}
        </section>
      ) : null}
    </div>
  );
}
