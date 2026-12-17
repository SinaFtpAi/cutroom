import type { ProjectRole } from '@cutwright/schema';

import type { AppLanguage } from '../i18n/messages.js';

import { IssueVerdictForm } from './IssueVerdictForm.js';
import {
  canVerdictIssue,
  issueAffectedEditIds,
  issueCountText,
  issueDateText,
  issueEventFrameText,
  issueFingerprintShort,
  issueNearDuplicatePercent,
  issueNearDuplicateTarget,
  issueStateLabelKey,
  issueStillUrl,
  issueStills,
} from './issues.js';
import { translateIssues } from './messages.js';
import type { IssuesMessageKey } from './messages.js';
import type { IssueVerdictDraft, IssueView } from './types.js';

/**
 * One grouped issue card (task P13.09, design spec section 11): state
 * chip, title, visible issue id, count, seen span, idea hint, stills,
 * near-duplicate targets with id and title, affected edit links, event
 * details and, for an owner on an open issue, the verdict form.
 */

/**
 * Props of {@link IssueRow}.
 */
export interface IssueRowProps {
  /** The issue card to render. */
  issue: IssueView;
  /** Every issue loaded on the page, to resolve near-duplicate targets. */
  allIssues: readonly IssueView[];
  /** Issues allowed as the primary of a duplicate verdict. */
  duplicateCandidates: readonly IssueView[];
  /** The signed-in user's role. */
  role: ProjectRole;
  /** The interface language. */
  language: AppLanguage;
  /** Moves the shell to an edit page, when present. */
  navigate?: ((path: string) => void) | undefined;
  /** The current verdict draft of this issue. */
  draft: IssueVerdictDraft;
  /** The form validation error key, when present. */
  formError?: IssuesMessageKey | undefined;
  /** Whether this issue's last verdict save succeeded. */
  saved: boolean;
  /** Whether any verdict is currently saving. */
  saving: boolean;
  /** Changes one draft field of one issue. */
  onDraftChange: (issueId: string, patch: Partial<IssueVerdictDraft>) => void;
  /** Records the verdict of one issue. */
  onRecordVerdict: (issue: IssueView, event: { preventDefault: () => void }) => void;
}

/**
 * Renders one issue card with its detail and owner verdict form.
 *
 * @param props - Issue, page context, draft, status and callbacks.
 * @returns The issue list item.
 */
export function IssueRow(props: IssueRowProps) {
  const {
    issue,
    allIssues,
    duplicateCandidates,
    role,
    language,
    navigate,
    draft,
    formError,
    saved,
    saving,
    onDraftChange,
    onRecordVerdict,
  } = props;
  const ti = (key: IssuesMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateIssues(language, key, slots);
  const stills = issueStills(issue);
  const affectedEdits = issueAffectedEditIds(issue);
  const canSelectDuplicate = canVerdictIssue(role, issue.state);

  return (
    <li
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
        <span className="latin-island issue-id" data-testid="issue-id">
          {issue.id}
        </span>{' '}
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
          {issue.nearDuplicates.map((pair) => {
            const target = issueNearDuplicateTarget(issue, pair.fingerprint, allIssues);
            const selectable =
              canSelectDuplicate &&
              target !== undefined &&
              duplicateCandidates.some((candidate) => candidate.id === target.id);
            return (
              <li
                key={pair.fingerprint}
                data-testid="issue-near-duplicate"
                data-fingerprint={pair.fingerprint}
              >
                {ti('issues.nearDuplicate', {
                  fingerprint: issueFingerprintShort(pair.fingerprint),
                  percent: issueNearDuplicatePercent(pair.ratio, language),
                })}
                {target === undefined ? null : (
                  <>
                    {' '}
                    <span className="latin-island" data-testid="issue-near-duplicate-id">
                      {target.id}
                    </span>{' '}
                    <span data-testid="issue-near-duplicate-title">{target.title}</span>
                  </>
                )}
                {selectable ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="issue-select-primary"
                      data-testid="issue-near-duplicate-select"
                      data-target-id={target.id}
                      onClick={() => {
                        onDraftChange(issue.id, {
                          verdict: 'duplicate',
                          duplicateOf: target.id,
                        });
                      }}
                    >
                      {ti('issues.selectPrimary')}
                    </button>
                  </>
                ) : null}
              </li>
            );
          })}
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
                  {frameText === null ? null : <span className="issue-meta"> ({frameText})</span>}
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {canVerdictIssue(role, issue.state) ? (
        <IssueVerdictForm
          issue={issue}
          candidates={duplicateCandidates}
          draft={draft}
          formError={formError}
          saved={saved}
          saving={saving}
          language={language}
          onDraftChange={onDraftChange}
          onRecordVerdict={onRecordVerdict}
        />
      ) : null}
    </li>
  );
}
