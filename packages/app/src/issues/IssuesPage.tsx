import { useEffect, useState } from 'react';
import type { ProjectRole } from '@cutroom/schema';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import './issues.css';

import type { IssuesApi } from './api.js';
import {
  applyIssueVerdict,
  canVerdictIssue,
  groupIssuesByFingerprint,
  issueAffectedEditIds,
  issueCountText,
  issueDateText,
  issueEventFrameText,
  issueFingerprintShort,
  issueNearDuplicatePercent,
  issueStateLabelKey,
  issueStillUrl,
  issueStills,
  issueVerdictOptions,
  sortIssues,
  validateIssueVerdict,
  verdictLabelKey,
} from './issues.js';
import { translateIssues } from './messages.js';
import type { IssuesMessageKey } from './messages.js';
import type { IssueVerdict, IssueVerdictDraft, IssueView } from './types.js';

/**
 * The Issues page (task P13.09, `plan/factory.md` section 7 and design
 * spec section 11): rows grouped by fingerprint, regressed first, each
 * with its state chip, count, first and last seen, stills, affected
 * edits and near-duplicate groups. An owner records one verdict per
 * issue; everybody else reads the same rows without the action form.
 */

/**
 * Props of {@link IssuesPage}.
 */
export interface IssuesPageProps {
  /** The issues API the page loads and records through. */
  api: IssuesApi;
  /** The interface language. */
  language: AppLanguage;
  /** The viewer's project role; absent reads as viewer. */
  role?: ProjectRole | undefined;
  /** Preloaded issues for first paint (tests and static render). */
  initialIssues?: readonly IssueView[] | undefined;
  /** Moves the shell to an edit page, when an edit link is clicked. */
  navigate?: ((path: string) => void) | undefined;
}

/**
 * The verdict draft of one issue before the owner edits it.
 *
 * @returns The starting draft.
 */
function initialVerdictDraft(): IssueVerdictDraft {
  return { verdict: 'fix', note: '' };
}

/**
 * A copy of one record without one key. Used after a saved verdict so a
 * stale draft or form error cannot follow the row into its next state.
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
 * The Issues page: loading, a failure with retry, the empty state, or
 * the grouped rows with their owner actions.
 *
 * @param props - API, language, role, preloaded rows and navigation.
 * @returns The Issues page.
 */
export function IssuesPage(props: IssuesPageProps) {
  const { api, language, role = 'viewer', navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const ti = (key: IssuesMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateIssues(language, key, slots);
  const [issues, setIssues] = useState<IssueView[]>(() =>
    sortIssues(groupIssuesByFingerprint(props.initialIssues ?? [])),
  );
  const [loaded, setLoaded] = useState(props.initialIssues !== undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, IssueVerdictDraft>>({});
  const [formErrors, setFormErrors] = useState<Record<string, IssuesMessageKey>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .listIssues()
      .then((loadedIssues) => {
        if (cancelled) {
          return;
        }
        setIssues(sortIssues(groupIssuesByFingerprint(loadedIssues)));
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
   * The draft of one issue, seeded on first use.
   *
   * @param issueId - Issue id.
   * @returns The draft.
   */
  function draftFor(issueId: string): IssueVerdictDraft {
    return drafts[issueId] ?? initialVerdictDraft();
  }

  /**
   * Updates one field of an issue's verdict draft.
   *
   * @param issueId - Issue id.
   * @param patch - Fields to change.
   */
  function updateDraft(issueId: string, patch: Partial<IssueVerdictDraft>): void {
    setDrafts((current) => ({
      ...current,
      [issueId]: { ...(current[issueId] ?? initialVerdictDraft()), ...patch },
    }));
    setFormErrors((current) => (issueId in current ? withoutKey(current, issueId) : current));
  }

  /**
   * Records the owner verdict on one issue and merges the reply into the
   * row.
   *
   * @param issue - The issue to decide.
   * @param event - The form submit event.
   */
  function onRecordVerdict(issue: IssueView, event: { preventDefault: () => void }): void {
    event.preventDefault();
    if (savingId !== null) {
      return;
    }
    const draft = draftFor(issue.id);
    const problem = validateIssueVerdict(issue.id, draft);
    if (problem !== null) {
      setFormErrors((current) => ({ ...current, [issue.id]: problem }));
      return;
    }
    setSavingId(issue.id);
    setSavedId(null);
    setFindings([]);
    void api
      .recordVerdict(issue.id, draft)
      .then((updated) => {
        setIssues((current) => sortIssues(applyIssueVerdict(current, updated)));
        setSavedId(issue.id);
        setDrafts((current) => withoutKey(current, issue.id));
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
        setSavingId(null);
      });
  }

  if (loadFailed) {
    return (
      <section>
        <h1>{ti('issues.title')}</h1>
        <FindingList findings={findings} />
        <div data-testid="issues-error">
          <h2>{ti('issues.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="issues-retry"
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
        <h1>{ti('issues.title')}</h1>
        <p role="status">{t('common.loading')}</p>
      </section>
    );
  }

  return (
    <section data-testid="issues-page">
      <h1>{ti('issues.title')}</h1>
      <p className="issue-subtitle">{ti('issues.subtitle')}</p>
      <FindingList findings={findings} />
      {role === 'owner' ? null : (
        <p className="issue-meta" data-testid="issues-owner-hint">
          {ti('issues.ownerOnlyHint')}
        </p>
      )}
      {issues.length === 0 ? (
        <div className="issue-card" data-testid="issues-empty">
          <h2>{ti('issues.emptyTitle')}</h2>
          <p>{ti('issues.emptyBody')}</p>
        </div>
      ) : (
        <ul className="issue-list">
          {issues.map((issue) => {
            const draft = draftFor(issue.id);
            const stills = issueStills(issue);
            const affectedEdits = issueAffectedEditIds(issue);
            const formError = formErrors[issue.id];
            return (
              <li
                key={issue.id}
                className="issue-card"
                data-testid="issue-row"
                data-issue-id={issue.id}
                data-fingerprint={issue.fingerprint}
              >
                <div className="issue-row-head">
                  <span className="issue-state" data-testid="issue-state" data-state={issue.state}>
                    {ti(issueStateLabelKey(issue.state))}
                  </span>
                  <h2>{issue.title}</h2>
                </div>
                <p className="issue-meta">
                  <span className="latin-island" data-testid="issue-fingerprint">
                    {issueFingerprintShort(issue.fingerprint)}
                  </span>{' '}
                  <span data-testid="issue-count">{issueCountText(issue, language)}</span>
                  {issue.code === null ? null : <span className="latin-island"> {issue.code}</span>}
                  {issue.nodeKind === null ? null : <span> {issue.nodeKind}</span>}
                </p>
                {issue.firstSeen === null && issue.lastSeen === null ? null : (
                  <p className="issue-meta" data-testid="issue-seen">
                    {issueDateText(issue.firstSeen, language) === null
                      ? null
                      : ti('issues.firstSeen', {
                          date: issueDateText(issue.firstSeen, language) ?? '',
                        })}
                    {issue.firstSeen !== null && issue.lastSeen !== null ? ' ' : null}
                    {issueDateText(issue.lastSeen, language) === null
                      ? null
                      : ti('issues.lastSeen', {
                          date: issueDateText(issue.lastSeen, language) ?? '',
                        })}
                  </p>
                )}
                {issue.needsOwnerVerdict ? (
                  <p className="issue-meta" data-testid="issue-idea-hint">
                    {ti('issues.ideaHint')}
                  </p>
                ) : null}
                {stills.length === 0 ? null : (
                  <ul className="issue-stills">
                    {stills.map((sha256) => (
                      <li key={sha256}>
                        <img
                          data-testid="issue-still"
                          src={issueStillUrl(sha256)}
                          alt={ti('issues.stillAlt', {
                            frame: String(issue.events[0]?.frame ?? 0),
                          })}
                          loading="lazy"
                          width={160}
                          height={90}
                        />
                      </li>
                    ))}
                  </ul>
                )}
                {issue.nearDuplicates.length === 0 ? null : (
                  <ul className="issue-near-duplicates" data-testid="issue-near-duplicates">
                    {issue.nearDuplicates.map((pair) => (
                      <li
                        key={pair.fingerprint}
                        data-testid="issue-near-duplicate"
                        data-fingerprint={pair.fingerprint}
                      >
                        {ti('issues.nearDuplicate', {
                          fingerprint: issueFingerprintShort(pair.fingerprint),
                          percent: issueNearDuplicatePercent(pair.ratio, language),
                        })}
                      </li>
                    ))}
                  </ul>
                )}
                {affectedEdits.length === 0 ? null : (
                  <p className="issue-meta">
                    {ti('issues.affectedEdits')}:{' '}
                    {affectedEdits.map((editId, index) => {
                      const path = `/edits/${encodeURIComponent(editId)}`;
                      return (
                        <span key={editId}>
                          {index === 0 ? null : ' '}
                          <a
                            className="latin-island"
                            data-testid="issue-edit-link"
                            href={path}
                            onClick={(event) => {
                              if (navigate !== undefined) {
                                event.preventDefault();
                                navigate(path);
                              }
                            }}
                          >
                            {editId}
                          </a>
                        </span>
                      );
                    })}
                  </p>
                )}
                {issue.events.length === 0 ? null : (
                  <details className="issue-events">
                    <summary data-testid="issue-events-open">{ti('issues.eventsTitle')}</summary>
                    <ul>
                      {issue.events.map((event) => {
                        const frameText = issueEventFrameText(event, language);
                        return (
                          <li key={event.id} data-testid="issue-event">
                            <span>{event.text}</span>
                            {frameText === null ? null : (
                              <span className="issue-meta"> ({frameText})</span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                )}
                {canVerdictIssue(role, issue.state) ? (
                  <form
                    className="issue-verdict-form"
                    data-testid={`issue-verdict-form-${issue.id}`}
                    onSubmit={(event) => {
                      onRecordVerdict(issue, event);
                    }}
                  >
                    <h3>{ti('issues.verdictTitle')}</h3>
                    <label>
                      {ti('issues.verdictTitle')}
                      <select
                        data-testid={`issue-verdict-select-${issue.id}`}
                        value={draft.verdict}
                        onChange={(event) => {
                          updateDraft(issue.id, {
                            verdict: event.target.value as IssueVerdict,
                          });
                        }}
                      >
                        {issueVerdictOptions().map((verdict) => (
                          <option key={verdict} value={verdict}>
                            {ti(verdictLabelKey(verdict))}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {ti('issues.noteLabel')}
                      <textarea
                        data-testid={`issue-note-${issue.id}`}
                        value={draft.note}
                        placeholder={ti('issues.notePlaceholder')}
                        onChange={(event) => {
                          updateDraft(issue.id, { note: event.target.value });
                        }}
                      />
                    </label>
                    <label>
                      {ti('issues.duplicateOfLabel')}
                      <input
                        data-testid={`issue-duplicate-${issue.id}`}
                        value={draft.duplicateOf ?? ''}
                        placeholder={ti('issues.duplicateOfPlaceholder')}
                        onChange={(event) => {
                          updateDraft(issue.id, { duplicateOf: event.target.value });
                        }}
                      />
                    </label>
                    {formError === undefined ? null : (
                      <p role="alert" data-testid={`issue-form-error-${issue.id}`}>
                        {ti(formError)}
                      </p>
                    )}
                    {savedId === issue.id ? (
                      <p role="status" data-testid={`issue-saved-${issue.id}`}>
                        {ti('issues.verdictSaved')}
                      </p>
                    ) : null}
                    <button
                      type="submit"
                      data-testid={`issue-verdict-submit-${issue.id}`}
                      disabled={savingId !== null}
                    >
                      {ti('issues.applyVerdict')}
                    </button>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
