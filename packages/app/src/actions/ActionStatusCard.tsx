import { useState } from 'react';

import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { actionStateMessageKey, translateAction } from './messages.js';
import type { ActionMessageKey } from './messages.js';
import type { ActionProgressUpdate } from './types.js';
import { actionResultError, actionResultOutput, actionResultSummary } from './types.js';
import type { TrackedAction } from './store.js';

/**
 * Live action card (task P12.09): one action's state, plan, progress,
 * result and every version it wrote with an undo button. The command
 * box and agent buttons both render this card, so a person sees the
 * same plan-first, live-progress, result-with-undo behaviour wherever
 * an action starts.
 */

/**
 * Props of {@link ActionStatusCard}.
 */
export interface ActionStatusCardProps {
  /** The tracked action to show. */
  action: TrackedAction;
  /** The interface language. */
  language: AppLanguage;
  /** Confirms one proposed action; the button stays disabled without it. */
  onConfirm?: ((pendingActionId: string) => unknown) | undefined;
  /** Runs undo for one version; the button stays disabled without it. */
  onUndo?: ((versionId: string) => unknown) | undefined;
}

/**
 * Formats one progress update as text: stage, optional message and
 * step count with the language's digits.
 *
 * @param progress - One progress update.
 * @param language - Interface language for digits.
 * @param t - Action catalogue translator.
 * @returns The display line.
 */
function progressLine(
  progress: ActionProgressUpdate,
  language: AppLanguage,
  t: (key: ActionMessageKey, slots?: Readonly<Record<string, string>>) => string,
): string {
  const parts = [progress.stage];
  if (progress.message !== undefined && progress.message !== '') {
    parts.push(progress.message);
  }
  if (progress.done !== undefined && progress.total !== undefined) {
    parts.push(
      t('actions.progressSteps', {
        done: formatNumber(progress.done, language),
        total: formatNumber(progress.total, language),
      }),
    );
  }
  return parts.join(' · ');
}

/**
 * The live card of one action.
 *
 * @param props - Action, language and optional undo handler.
 * @returns The action card element.
 */
export function ActionStatusCard(props: ActionStatusCardProps) {
  const { action, language, onConfirm, onUndo } = props;
  const [confirming, setConfirming] = useState(false);
  const [undoingVersionId, setUndoingVersionId] = useState<string | undefined>(undefined);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const t = (key: ActionMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateAction(language, key, slots);

  const pendingActionId =
    action.state === 'proposed' ? (action.pendingActionId ?? action.id) : undefined;
  const resultError = actionResultError(action.result);
  const summary = actionResultSummary(action.result);
  const output = actionResultOutput(action.result);
  const showRawResult =
    action.result !== null &&
    action.result !== undefined &&
    summary === undefined &&
    output === undefined &&
    action.state !== 'failed';

  /**
   * Confirms the proposed action and shows a refusal as findings.
   *
   * @param proposalId - Proposed action row to confirm.
   */
  async function confirmPending(proposalId: string): Promise<void> {
    if (onConfirm === undefined || confirming) {
      return;
    }
    setConfirming(true);
    setFindings([]);
    try {
      await onConfirm(proposalId);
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
      setConfirming(false);
    }
  }

  /**
   * Runs undo for one version and shows a refusal as findings.
   *
   * @param versionId - Version to undo.
   */
  async function undoVersion(versionId: string): Promise<void> {
    if (onUndo === undefined || undoingVersionId !== undefined) {
      return;
    }
    setUndoingVersionId(versionId);
    setFindings([]);
    try {
      await onUndo(versionId);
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
      setUndoingVersionId(undefined);
    }
  }

  return (
    <section
      data-testid={`action-status-${action.id}`}
      data-state={action.state}
      {...(pendingActionId === undefined ? {} : { 'data-pending-action-id': pendingActionId })}
      aria-label={action.name}
    >
      <header>
        <strong dir="ltr">{action.name}</strong>{' '}
        <span data-testid="action-state">{t(actionStateMessageKey(action.state))}</span>
      </header>

      {pendingActionId !== undefined ? (
        <div data-testid="action-confirmation">
          <p data-testid="action-awaiting-confirmation">
            {t('actions.awaitingConfirmation')}{' '}
            <code dir="ltr" data-testid="action-pending-id">
              {pendingActionId}
            </code>
          </p>
          <button
            type="button"
            data-testid={`action-confirm-${pendingActionId}`}
            disabled={onConfirm === undefined || confirming}
            aria-label={`${t('actions.confirm')} ${action.name}`}
            onClick={() => {
              void confirmPending(pendingActionId);
            }}
          >
            {t('actions.confirm')}
          </button>
        </div>
      ) : null}

      {action.plan !== null ? (
        <div data-testid="action-plan">
          <h4>{t('actions.planTitle')}</h4>
          <p>{action.plan.summary}</p>
          {action.plan.steps.length === 0 ? (
            <p>{t('actions.planEmpty')}</p>
          ) : (
            <ol>
              {action.plan.steps.map((step, index) => (
                <li key={`${step.action}-${String(index)}`}>
                  <code dir="ltr">{step.action}</code>
                  {step.reason === undefined ? null : ` ${step.reason}`}
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : action.state === 'queued' || action.state === 'running' ? (
        <p data-testid="action-plan-pending">{t('actions.planPending')}</p>
      ) : null}

      {action.progress.length > 0 ? (
        <div data-testid="action-progress">
          <h4>{t('actions.progressTitle')}</h4>
          <ol>
            {action.progress.map((progress, index) => (
              <li key={`${progress.stage}-${String(index)}`}>
                {progressLine(progress, language, t)}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {action.state === 'done' || action.state === 'failed' || action.state === 'cancelled' ? (
        <div data-testid="action-result">
          <h4>{t('actions.resultTitle')}</h4>
          {resultError !== undefined ? (
            <p role="alert" data-testid="action-result-error">
              {resultError.code === undefined ? '' : `${resultError.code}: `}
              {resultError.message}
            </p>
          ) : action.state === 'failed' ? (
            <p role="alert">{t('actions.resultFailed')}</p>
          ) : null}
          {summary === undefined ? null : <p data-testid="action-result-summary">{summary}</p>}
          {output === undefined ? null : (
            <pre dir="ltr" data-testid="action-result-output">
              {JSON.stringify(output)}
            </pre>
          )}
          {showRawResult ? (
            <pre dir="ltr" data-testid="action-result-raw">
              {JSON.stringify(action.result)}
            </pre>
          ) : null}
        </div>
      ) : null}

      {action.versions.length > 0 ? (
        <div data-testid="action-versions">
          <h4>{t('actions.versionsTitle')}</h4>
          <ul>
            {action.versions.map((version) => {
              const undone = action.undoneVersionIds.includes(version.versionId);
              const reason =
                version.reason === ''
                  ? t('actions.versionReasonFallback', { id: version.versionId })
                  : version.reason;
              return (
                <li key={version.versionId} data-testid="action-version" data-undone={undone}>
                  <code dir="ltr">{version.versionId}</code> {reason}{' '}
                  {undone ? (
                    <span data-testid="action-version-undone">{t('actions.undone')}</span>
                  ) : version.undoable ? (
                    <button
                      type="button"
                      data-testid={`version-undo-${version.versionId}`}
                      disabled={onUndo === undefined || undoingVersionId !== undefined}
                      aria-label={`${t('actions.undo')} ${version.versionId}`}
                      onClick={() => {
                        void undoVersion(version.versionId);
                      }}
                    >
                      {t('actions.undo')}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <FindingList findings={findings} />
    </section>
  );
}
