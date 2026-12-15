import { formatDate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import {
  diffFormatVersions,
  formatDiffValue,
  formatVersionAuthorText,
  latestFormatVersion,
  parentVersion,
  versionHistory,
  versionLabel,
  versionNumber,
} from './formats.js';
import { translateFormats } from './messages.js';
import type { FormatsMessageKey } from './messages.js';
import type { FormatVersionChange, FormatVersionView } from './types.js';

/**
 * The version history of one format (task P10.14): newest first, each
 * row with its version number, author, reason and date, a view-diff
 * toggle against its parent and, for owners, undo that writes a new
 * version restoring the parent's values. History is never rewritten:
 * undo appends, never deletes (`plan/factory.md` section 2).
 */

/**
 * Props of {@link VersionHistory}.
 */
export interface VersionHistoryProps {
  /** The format's versions in write order (oldest first). */
  versions: readonly FormatVersionView[];
  /** Newest version id the format points at, or null before the first. */
  currentVersionId: string | null;
  /** The interface language. */
  language: AppLanguage;
  /** Whether the viewer may undo a version (owner only). */
  canEdit: boolean;
  /** The version whose diff panel is open, or null. */
  openDiffId: string | null;
  /** The version whose undo is in flight, or null. */
  undoingId: string | null;
  /** Toggles the diff panel of one version. */
  onToggleDiff: (versionId: string) => void;
  /** Publishes an undo of one version. */
  onUndo: (versionId: string) => void;
}

/**
 * A stored version date as display text, falling back to the raw
 * value when it does not parse so the page never throws while
 * rendering a malformed row.
 *
 * @param createdAt - ISO 8601 version time.
 * @param language - The language to format in.
 * @returns The display text.
 */
function versionDateText(createdAt: string, language: AppLanguage): string {
  const timeMs = Date.parse(createdAt);
  return Number.isNaN(timeMs) ? createdAt : formatDate(new Date(timeMs), language);
}

/**
 * The catalogue key naming one diff change kind.
 *
 * @param kind - The change kind.
 * @returns Its message key.
 */
function diffKindKey(kind: FormatVersionChange['kind']): FormatsMessageKey {
  switch (kind) {
    case 'added':
      return 'formats.diffKindAdded';
    case 'removed':
      return 'formats.diffKindRemoved';
    case 'changed':
      return 'formats.diffKindChanged';
  }
}

/**
 * Props of the diff panel between a version and its parent.
 */
interface VersionDiffProps {
  /** Versions in write order, to read the parent version label. */
  versions: readonly FormatVersionView[];
  /** Earlier version. */
  from: FormatVersionView;
  /** Later version. */
  to: FormatVersionView;
  /** The interface language. */
  language: AppLanguage;
}

/**
 * The diff panel of one version compared with its parent: each change
 * with its path, kind and the values on each side.
 *
 * @param props - Versions, the two versions and the language.
 * @returns The diff panel.
 */
function VersionDiff(props: VersionDiffProps) {
  const { versions, from, to, language } = props;
  const t = (
    key: Parameters<typeof translateFormats>[1],
    slots?: Readonly<Record<string, string>>,
  ): string => translateFormats(language, key, slots);
  const diff = diffFormatVersions(from, to);
  const parentNumber = versionNumber(versions, from.id) ?? 0;

  return (
    <div className="format-diff-panel" data-testid="version-diff">
      <h3>{t('formats.diffTitle', { version: versionLabel(parentNumber, language) })}</h3>
      {diff.changes.length === 0 ? (
        <p className="format-meta">{t('formats.diffEmpty')}</p>
      ) : (
        <ul className="format-diff-list">
          {diff.changes.map((change, index) => (
            <li key={`${change.path}-${String(index)}`} data-testid="diff-change">
              <p>
                <code className="latin-island">{change.path}</code>:{' '}
                <strong>{t(diffKindKey(change.kind))}</strong>
              </p>
              {change.kind !== 'added' ? (
                <p className="format-text">
                  {t('formats.diffBefore')}: {formatDiffValue(change.before)}
                </p>
              ) : null}
              {change.kind !== 'removed' ? (
                <p className="format-text">
                  {t('formats.diffAfter')}: {formatDiffValue(change.after)}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The version history list with its diff panels and undo controls.
 *
 * @param props - Versions, current id, language and handlers.
 * @returns The history section.
 */
export function VersionHistory(props: VersionHistoryProps) {
  const {
    versions,
    currentVersionId,
    language,
    canEdit,
    openDiffId,
    undoingId,
    onToggleDiff,
    onUndo,
  } = props;
  const t = (
    key: Parameters<typeof translateFormats>[1],
    slots?: Readonly<Record<string, string>>,
  ): string => translateFormats(language, key, slots);
  const entries = versionHistory(versions);
  const currentId = currentVersionId ?? latestFormatVersion(versions)?.id ?? null;

  return (
    <section className="format-card" aria-labelledby="format-versions-title">
      <h2 id="format-versions-title">{t('formats.versionsTitle')}</h2>
      <p className="format-meta">{t('formats.undoNote')}</p>
      {entries.length === 0 ? (
        <p className="format-meta" data-testid="format-versions-empty">
          {t('formats.versionsEmpty')}
        </p>
      ) : (
        <ol className="format-version-list" data-testid="format-versions">
          {entries.map((entry) => {
            const version = entry.version;
            const parent = parentVersion(versions, version);
            const label = versionLabel(entry.number, language);
            const diffOpen = openDiffId === version.id;
            const authorText = formatVersionAuthorText(version.author, language);
            return (
              <li key={version.id} data-testid="version-row" data-version-id={version.id}>
                <p>
                  <strong data-testid="version-label" className="latin-island">
                    {label}
                  </strong>{' '}
                  · <span data-testid="version-reason">{version.reason}</span>{' '}
                  {version.id === currentId ? (
                    <span data-testid="version-current">{t('formats.currentBadge')}</span>
                  ) : null}
                </p>
                <p className="format-meta" data-testid="version-meta">
                  {version.author !== null ? (
                    <span data-testid="version-author" dir="ltr" className="latin-island">
                      {authorText}
                    </span>
                  ) : (
                    <span data-testid="version-author">{authorText}</span>
                  )}{' '}
                  ·{' '}
                  <span data-testid="version-date">
                    {versionDateText(version.createdAt, language)}
                  </span>
                </p>
                {parent !== undefined ? (
                  <>
                    <div className="format-version-actions">
                      <button
                        type="button"
                        data-testid={`version-diff-${version.id}`}
                        aria-expanded={diffOpen}
                        aria-label={t('formats.viewDiffAria', { version: label })}
                        onClick={() => {
                          onToggleDiff(version.id);
                        }}
                      >
                        {diffOpen ? t('formats.hideDiff') : t('formats.viewDiff')}
                      </button>
                      {canEdit ? (
                        <button
                          type="button"
                          data-testid={`version-undo-${version.id}`}
                          aria-label={t('formats.undoVersionAria', { version: label })}
                          disabled={undoingId === version.id}
                          onClick={() => {
                            onUndo(version.id);
                          }}
                        >
                          {t('formats.undoVersion')}
                        </button>
                      ) : null}
                    </div>
                    {diffOpen ? (
                      <VersionDiff
                        versions={versions}
                        from={parent}
                        to={version}
                        language={language}
                      />
                    ) : null}
                  </>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
