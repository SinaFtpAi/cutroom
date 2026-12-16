import type { AppLanguage } from '../i18n/messages.js';

import { issueVerdictOptions, verdictLabelKey } from './issues.js';
import { translateIssues } from './messages.js';
import type { IssuesMessageKey } from './messages.js';
import type { IssueVerdict, IssueVerdictDraft, IssueView } from './types.js';

/**
 * The owner verdict form of one issue row (task P13.09): verdict choice,
 * note, and a picker of the loaded primary issues for a duplicate verdict
 * so the owner never has to type an id the page does not show.
 */

/**
 * Props of {@link IssueVerdictForm}.
 */
export interface IssueVerdictFormProps {
  /** The issue receiving the verdict. */
  issue: IssueView;
  /** Issues that can be the primary of a duplicate verdict. */
  candidates: readonly IssueView[];
  /** The current verdict draft. */
  draft: IssueVerdictDraft;
  /** The form validation error key, when present. */
  formError?: IssuesMessageKey | undefined;
  /** Whether the last save of this issue succeeded. */
  saved: boolean;
  /** Whether any verdict is currently saving. */
  saving: boolean;
  /** The interface language. */
  language: AppLanguage;
  /** Changes one field of the draft. */
  onDraftChange: (issueId: string, patch: Partial<IssueVerdictDraft>) => void;
  /** Records the verdict on submit. */
  onRecordVerdict: (issue: IssueView, event: { preventDefault: () => void }) => void;
}

/**
 * The verdict form of one issue: verdict select, note, duplicate picker,
 * form error, saved status and submit button.
 *
 * @param props - Issue, candidates, draft, status and callbacks.
 * @returns The form.
 */
export function IssueVerdictForm(props: IssueVerdictFormProps) {
  const { issue, candidates, draft, formError, saved, saving, language, onDraftChange } = props;
  const ti = (key: IssuesMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateIssues(language, key, slots);
  const selectedCandidate =
    draft.duplicateOf === undefined || draft.duplicateOf === '' ? '' : draft.duplicateOf;

  return (
    <form
      className="issue-verdict-form"
      data-testid={`issue-verdict-form-${issue.id}`}
      onSubmit={(event) => {
        props.onRecordVerdict(issue, event);
      }}
    >
      <h3>{ti('issues.verdictTitle')}</h3>
      <label>
        {ti('issues.verdictTitle')}
        <select
          data-testid={`issue-verdict-select-${issue.id}`}
          value={draft.verdict}
          onChange={(event) => {
            onDraftChange(issue.id, { verdict: event.target.value as IssueVerdict });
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
            onDraftChange(issue.id, { note: event.target.value });
          }}
        />
      </label>
      <label>
        {ti('issues.duplicateOfLabel')}
        <select
          data-testid={`issue-duplicate-${issue.id}`}
          value={selectedCandidate}
          onChange={(event) => {
            onDraftChange(issue.id, { duplicateOf: event.target.value });
          }}
        >
          <option value="">{ti('issues.duplicatePickOption')}</option>
          {candidates.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {`${candidate.id}: ${candidate.title}`}
            </option>
          ))}
        </select>
      </label>
      {formError === undefined ? null : (
        <p role="alert" data-testid={`issue-form-error-${issue.id}`}>
          {ti(formError)}
        </p>
      )}
      {saved ? (
        <p role="status" data-testid={`issue-saved-${issue.id}`}>
          {ti('issues.verdictSaved')}
        </p>
      ) : null}
      <button type="submit" data-testid={`issue-verdict-submit-${issue.id}`} disabled={saving}>
        {ti('issues.applyVerdict')}
      </button>
    </form>
  );
}
