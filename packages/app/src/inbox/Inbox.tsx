import type { InboxItem } from '../api/client.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { priorityLabelKey } from '../projects/projects.js';

import { formatDeadlineText, orderInboxItems, reviewEstimateText, waitingText } from './inbox.js';

/**
 * The inbox list (task P10.02): every station waiting for this person
 * across all projects, ordered as `plan/factory.md` section 4a says
 * (priority, then deadline, then waiting time), each with the
 * estimated review time. Fetching and its error state stay in the
 * shell, which already refreshes this list on station events; this
 * component only orders and presents what it is given.
 */

/**
 * Props of the inbox list.
 */
export interface InboxListProps {
  /** The inbox rows as the server sent them. */
  items: readonly InboxItem[];
  /** The language to show. */
  language: AppLanguage;
  /** The current time in milliseconds, for the waiting text. */
  nowMs: number;
  /**
   * Opens one edit page without a browser reload.
   *
   * @param path - The page path to open.
   */
  navigate: (path: string) => void;
}

/**
 * The ordered inbox rows with links to their edit pages.
 *
 * @param props - Items, language, clock and navigation.
 * @returns The inbox list.
 */
export function InboxList(props: InboxListProps) {
  const { items, language, nowMs, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const ordered = orderInboxItems(items);
  return (
    <ul data-testid="inbox-list">
      {ordered.map((item) => {
        const estimateText = reviewEstimateText(item, language);
        const waitedText = waitingText(item, language, nowMs);
        const deadlineText = formatDeadlineText(item.deadline, language);
        return (
          <li key={item.id} data-testid="inbox-item">
            <a
              href={`/edits/${encodeURIComponent(item.editId)}`}
              onClick={(event) => {
                event.preventDefault();
                navigate(`/edits/${encodeURIComponent(item.editId)}`);
              }}
            >
              {item.title}
            </a>{' '}
            <span data-testid="inbox-priority">{t(priorityLabelKey(item.priority))}</span>
            {item.projectName !== null ? <span> ({item.projectName})</span> : null}
            {deadlineText !== null ? (
              <span data-testid="inbox-deadline">
                {' '}
                {t('inbox.deadline')}: {deadlineText}
              </span>
            ) : null}
            {waitedText !== null ? (
              <span data-testid="inbox-waiting">
                {' '}
                {t('inbox.waiting')}: {waitedText}
              </span>
            ) : null}
            {estimateText !== null ? (
              <span data-testid="inbox-estimate">
                {' '}
                {t('inbox.reviewEstimate')}: {estimateText}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
