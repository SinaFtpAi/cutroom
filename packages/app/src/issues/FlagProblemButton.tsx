import { useState } from 'react';
import type { IssueReportKind } from '@cutwright/schema';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { AppLanguage } from '../i18n/messages.js';

import type { FlagProblemApi } from './api.js';
import { FLAG_PROBLEM_KINDS } from './issues.js';
import { translateIssues } from './messages.js';
import type { IssuesMessageKey } from './messages.js';

/**
 * The "flag a problem" button any player can mount at its current frame
 * (task P13.09, `plan/factory.md` section 7). It stays closed until the
 * person opens it; the form sends one person issue event with the edit,
 * the frame and, when the player knows it, the still at that frame. The
 * page context travels in the event data for triage.
 */

/**
 * Props of {@link FlagProblemButton}.
 */
export interface FlagProblemButtonProps {
  /** The flag call, usually the issues API client. */
  api: FlagProblemApi;
  /** The interface language. */
  language: AppLanguage;
  /** Edit id or folder the frame belongs to. */
  editId: string;
  /** Current player frame. */
  frame: number;
  /** Run id, when the player knows it. */
  runId?: string | undefined;
  /** Stored still media SHA-256 at the frame, when known. */
  stillMedia?: string | undefined;
  /** Page context, for example `captions`. */
  page?: string | undefined;
  /** Called with the created event id after a successful save. */
  onFlagged?: ((eventId: string) => void) | undefined;
}

/**
 * The frame flag button and its short form.
 *
 * @param props - API, language, frame context and optional callback.
 * @returns The flag control.
 */
export function FlagProblemButton(props: FlagProblemButtonProps) {
  const { api, language, editId, frame, runId, stillMedia, page, onFlagged } = props;
  const t = (key: IssuesMessageKey): string => translateIssues(language, key);
  const [kind, setKind] = useState<IssueReportKind>('wrong');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [errorKey, setErrorKey] = useState<IssuesMessageKey | null>(null);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);

  /**
   * Saves the flag at the current frame. An empty text stays local: the
   * server never receives a blank event. A refused call keeps its
   * findings so the person sees the code, message and hint the server
   * returned, not one generic failure line.
   *
   * @param event - The form submit event.
   */
  function onSubmit(event: { preventDefault: () => void }): void {
    event.preventDefault();
    if (text.trim() === '') {
      setErrorKey('issues.flagTextRequired');
      setFindings([]);
      setSaved(false);
      return;
    }
    setSaving(true);
    setErrorKey(null);
    setFindings([]);
    void api
      .flagProblem({
        kind,
        text: text.trim(),
        editId,
        frame,
        ...(runId === undefined ? {} : { runId }),
        ...(stillMedia === undefined ? {} : { stillMedia }),
        ...(page === undefined ? {} : { page }),
      })
      .then((result) => {
        setSaved(true);
        setText('');
        onFlagged?.(result.id);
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
        setSaved(false);
      })
      .finally(() => {
        setSaving(false);
      });
  }

  return (
    <details className="issue-flag" data-testid="flag-problem" data-frame={frame}>
      <summary data-testid="flag-problem-open">{t('issues.flagOpen')}</summary>
      <form className="issue-flag-form" onSubmit={onSubmit}>
        <label>
          {t('issues.flagKindLabel')}
          <select
            data-testid="flag-problem-kind"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as IssueReportKind);
            }}
          >
            {FLAG_PROBLEM_KINDS.map((candidate) => (
              <option key={candidate} value={candidate}>
                {t(flagKindLabelKey(candidate))}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('issues.flagTextLabel')}
          <textarea
            data-testid="flag-problem-text"
            value={text}
            placeholder={t('issues.flagTextPlaceholder')}
            onChange={(event) => {
              setText(event.target.value);
            }}
          />
        </label>
        {errorKey === null ? null : (
          <p role="alert" data-testid="flag-problem-error">
            {t(errorKey)}
          </p>
        )}
        <FindingList findings={findings} />
        {saved ? (
          <p role="status" data-testid="flag-problem-saved">
            {t('issues.flagSaved')}
          </p>
        ) : null}
        <button type="submit" data-testid="flag-problem-submit" disabled={saving}>
          {t('issues.flagSubmit')}
        </button>
      </form>
    </details>
  );
}

/**
 * The message key of one report kind the button offers.
 *
 * @param kind - The report kind.
 * @returns Its catalogue key.
 */
function flagKindLabelKey(kind: IssueReportKind): IssuesMessageKey {
  switch (kind) {
    case 'wrong':
      return 'issues.flagKindWrong';
    case 'missing':
      return 'issues.flagKindMissing';
    case 'slowed':
      return 'issues.flagKindSlowed';
    case 'conflict':
      return 'issues.flagKindConflict';
    case 'dead-weight':
      return 'issues.flagKindDeadWeight';
    case 'idea':
      return 'issues.flagKindIdea';
    case 'crash':
      return 'issues.flagKindCrash';
  }
}
