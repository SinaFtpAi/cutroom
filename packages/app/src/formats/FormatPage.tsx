import { useEffect, useRef, useState } from 'react';
import type { ProjectRole } from '@cutwright/schema';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import { formatKindLabelKey } from '../edits/edits.js';
import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import './formats.css';

import type { FormatsApi } from './api.js';
import { FormatContent } from './FormatContent.js';
import { FormatEditor } from './FormatEditor.js';
import {
  applyVersion,
  buildUndoDraft,
  canEditFormat,
  draftFromVersion,
  emptyVersionDraft,
  formatDraftSourceKey,
  formatsPath,
  latestFormatVersion,
  parentVersion,
  validateVersionDraft,
  versionNumber,
} from './formats.js';
import { translateFormats } from './messages.js';
import type { FormatsMessageKey } from './messages.js';
import type { FormatVersionDraft, FormatVersionView, FormatView } from './types.js';
import { VersionHistory } from './VersionHistory.js';

/**
 * One format page (task P10.14, design spec section 11): the format
 * head (kind and creator), preset summary, playbook, rubric,
 * stations, golden set, owner-only hand editor and the full version
 * history with newest-first rows, diffs against the parent and undo
 * that appends a restoring version. The format row is found in the
 * frozen formats list route because section 12 has no read-one-format
 * route; versions come from `/api/formats/:id/versions`.
 */

/**
 * Props of {@link FormatPage}.
 */
export interface FormatPageProps {
  /** The formats API the page loads and publishes through. */
  api: FormatsApi;
  /** The interface language. */
  language: AppLanguage;
  /** The format to show. */
  formatId: string;
  /** The viewer's role; absent reads as viewer (no edit controls). */
  role?: ProjectRole | undefined;
  /** Moves the shell to another path, when links are clicked. */
  navigate?: ((path: string) => void) | undefined;
  /**
   * Opens the agent action that proposes a format change (P12.09).
   * When absent, no ask-agent button is shown; the hand editor stays.
   */
  onAskAgent?: ((format: FormatView) => void) | undefined;
  /** Preloaded format for first paint (tests and static render). */
  initialFormat?: FormatView | undefined;
  /** Preloaded versions in write order (tests and static render). */
  initialVersions?: readonly FormatVersionView[] | undefined;
}

/**
 * The draft for the loaded format: the latest version's content or an
 * empty draft of the format's kind before the first version.
 *
 * @param format - The loaded format.
 * @param versions - The format's versions in write order.
 * @returns The starting draft.
 */
function initialDraftFor(
  format: FormatView,
  versions: readonly FormatVersionView[],
): FormatVersionDraft {
  const latest = latestFormatVersion(versions);
  return latest === undefined
    ? emptyVersionDraft(format.kind)
    : draftFromVersion(latest, format.kind);
}

/**
 * One format page: loading, retry, not-found, or the content, owner
 * editor and version history.
 *
 * @param props - API, language, format id, role and optional hooks.
 * @returns The format page.
 */
export function FormatPage(props: FormatPageProps) {
  const { api, language, formatId, role = 'viewer', navigate, onAskAgent } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const tf = (key: FormatsMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateFormats(language, key, slots);
  const [format, setFormat] = useState<FormatView | undefined>(props.initialFormat);
  const [versions, setVersions] = useState<FormatVersionView[]>(() => [
    ...(props.initialVersions ?? []),
  ]);
  const [loaded, setLoaded] = useState(
    props.initialFormat !== undefined && props.initialVersions !== undefined,
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<FormatVersionDraft | undefined>(() =>
    props.initialFormat !== undefined && props.initialVersions !== undefined
      ? initialDraftFor(props.initialFormat, props.initialVersions)
      : undefined,
  );
  // Source of the current draft: a reload caused by a language or API
  // change with the same format and latest version keeps unsaved edits.
  const draftSourceRef = useRef<string | null>(
    props.initialFormat !== undefined && props.initialVersions !== undefined
      ? formatDraftSourceKey(props.initialFormat.id, props.initialVersions)
      : null,
  );
  const [saving, setSaving] = useState(false);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [formError, setFormError] = useState<FormatsMessageKey | null>(null);
  const [openDiffId, setOpenDiffId] = useState<string | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Read through a helper so the cancellation set by the unmount
    // cleanup is re-checked after each await, without the type checker
    // narrowing the flag to false past its first test.
    const isCancelled = (): boolean => cancelled;
    async function load(): Promise<void> {
      try {
        const loadedFormats = await api.listFormats();
        if (isCancelled()) {
          return;
        }
        const found = loadedFormats.find((candidate) => candidate.id === formatId);
        if (found === undefined) {
          setNotFound(true);
          setLoaded(true);
          return;
        }
        const loadedVersions = await api.listVersions(formatId);
        if (isCancelled()) {
          return;
        }
        setFormat(found);
        setVersions(loadedVersions);
        const nextDraftSource = formatDraftSourceKey(found.id, loadedVersions);
        if (draftSourceRef.current !== nextDraftSource) {
          draftSourceRef.current = nextDraftSource;
          setDraft(initialDraftFor(found, loadedVersions));
        }
        setFindings([]);
        setLoadFailed(false);
        setNotFound(false);
        setLoaded(true);
      } catch (caught: unknown) {
        if (isCancelled()) {
          return;
        }
        setLoadFailed(true);
        setLoaded(true);
        setFindings(
          displayFindingsForError(
            caught,
            language,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [api, attempt, formatId, language]);

  if (notFound) {
    return (
      <section data-testid="format-not-found">
        <h1>{tf('formats.title')}</h1>
        <p>{tf('formats.notFoundTitle')}</p>
        <a
          href={formatsPath()}
          onClick={(event) => {
            if (navigate !== undefined) {
              event.preventDefault();
              navigate(formatsPath());
            }
          }}
        >
          {tf('formats.backToFormats')}
        </a>
      </section>
    );
  }
  if (loadFailed) {
    return (
      <section>
        <FindingList findings={findings} />
        <div data-testid="format-error">
          <h2>{tf('formats.formatLoadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="format-retry"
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
  if (!loaded || format === undefined || draft === undefined) {
    return (
      <section>
        <p role="status">{t('common.loading')}</p>
      </section>
    );
  }

  const loadedFormat = format;
  const ownerCanEdit = canEditFormat(role);
  const latestVersion = latestFormatVersion(versions);
  const creatorText =
    loadedFormat.creatorDisplayName ?? loadedFormat.creatorSlug ?? loadedFormat.creatorId;

  /**
   * Publishes the draft as a new version after checking its required
   * fields, then resets the form to the stored version with a clear
   * reason field.
   *
   * @param event - The form submit event.
   */
  function onSave(event: { preventDefault: () => void }): void {
    event.preventDefault();
    if (draft === undefined) {
      return;
    }
    const inputError = validateVersionDraft(draft);
    if (inputError !== null) {
      setFormError(inputError);
      return;
    }
    setFormError(null);
    setFindings([]);
    setStatusText(null);
    setSaving(true);
    void api
      .publishVersion(loadedFormat.id, { ...draft, reason: draft.reason.trim() })
      .then((published) => {
        setVersions((current) => applyVersion(current, published));
        setFormat((current) =>
          current === undefined ? current : { ...current, currentVersionId: published.id },
        );
        draftSourceRef.current = formatDraftSourceKey(loadedFormat.id, [published]);
        setDraft(draftFromVersion(published, loadedFormat.kind));
        setStatusText(tf('formats.versionSaved'));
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
        setSaving(false);
      });
  }

  /**
   * Undoes one version by publishing a new version with its parent's
   * values and an undo reason; history keeps every earlier row.
   *
   * @param versionId - The version whose parent is restored.
   */
  function onUndo(versionId: string): void {
    const target = versions.find((candidate) => candidate.id === versionId);
    if (target === undefined) {
      return;
    }
    const parent = parentVersion(versions, target);
    if (parent === undefined) {
      return;
    }
    const parentNumber = versionNumber(versions, parent.id) ?? 0;
    const reason = tf('formats.undoReason', {
      version: formatNumber(parentNumber, language),
    });
    setFindings([]);
    setStatusText(null);
    setFormError(null);
    setUndoingId(versionId);
    void api
      .publishVersion(loadedFormat.id, buildUndoDraft(parent, reason, loadedFormat.kind))
      .then((published) => {
        setVersions((current) => applyVersion(current, published));
        setFormat((current) =>
          current === undefined ? current : { ...current, currentVersionId: published.id },
        );
        draftSourceRef.current = formatDraftSourceKey(loadedFormat.id, [published]);
        setDraft(draftFromVersion(published, loadedFormat.kind));
        setOpenDiffId((current) => (current === versionId ? null : current));
        setStatusText(tf('formats.versionSaved'));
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
        setUndoingId(null);
      });
  }

  return (
    <section data-testid="format-page">
      <p>
        <a
          href={formatsPath()}
          data-testid="format-back"
          onClick={(event) => {
            if (navigate !== undefined) {
              event.preventDefault();
              navigate(formatsPath());
            }
          }}
        >
          {tf('formats.backToFormats')}
        </a>
      </p>
      <div className="format-page-head">
        <div>
          <h1>
            {tf('formats.heading', {
              kind: t(formatKindLabelKey(loadedFormat.kind)),
            })}
          </h1>
          <p className="format-meta" data-testid="format-creator">
            {tf('formats.creatorLabel')}: {creatorText}
          </p>
        </div>
        {ownerCanEdit && onAskAgent !== undefined ? (
          <button
            type="button"
            data-testid="format-ask-agent"
            onClick={() => {
              onAskAgent(loadedFormat);
            }}
          >
            {tf('formats.askAgent')}
          </button>
        ) : null}
      </div>
      <FindingList findings={findings} />
      {statusText !== null ? (
        <p role="status" data-testid="format-status">
          {statusText}
        </p>
      ) : null}
      <FormatContent format={loadedFormat} version={latestVersion} language={language} />
      {ownerCanEdit ? (
        <FormatEditor
          language={language}
          draft={draft}
          saving={saving}
          error={formError}
          onDraftChange={(next) => {
            setDraft(next);
            setFormError(null);
            setStatusText(null);
          }}
          onSubmit={onSave}
        />
      ) : (
        <p className="format-meta" data-testid="format-owner-hint">
          {tf('formats.ownerOnlyHint')}
        </p>
      )}
      <VersionHistory
        versions={versions}
        currentVersionId={loadedFormat.currentVersionId}
        language={language}
        canEdit={ownerCanEdit}
        openDiffId={openDiffId}
        undoingId={undoingId}
        onToggleDiff={(versionId) => {
          setOpenDiffId((current) => (current === versionId ? null : versionId));
        }}
        onUndo={onUndo}
      />
    </section>
  );
}
