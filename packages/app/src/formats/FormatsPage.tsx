import { useEffect, useState } from 'react';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import { formatLabel } from '../edits/edits.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import './formats.css';

import type { FormatsApi } from './api.js';
import { formatPath, sortFormats } from './formats.js';
import { translateFormats } from './messages.js';
import type { FormatView } from './types.js';

/**
 * The formats list page (task P10.14, design spec section 11): every
 * format with its creator, linking to its page where the preset,
 * playbook, rubric, stations, golden set and version history live.
 * Loading, empty, error-with-retry and success states follow the app
 * design rules.
 */

/**
 * Props of {@link FormatsPage}.
 */
export interface FormatsPageProps {
  /** The formats API the page loads through. */
  api: FormatsApi;
  /** The interface language. */
  language: AppLanguage;
  /** Moves the shell to another path, when links are clicked. */
  navigate?: ((path: string) => void) | undefined;
  /** Preloaded formats for first paint (tests and static render). */
  initialFormats?: readonly FormatView[] | undefined;
}

/**
 * The formats list page.
 *
 * @param props - API, language and optional navigation and preloaded rows.
 * @returns The formats list page.
 */
export function FormatsPage(props: FormatsPageProps) {
  const { api, language, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const tf = (key: Parameters<typeof translateFormats>[1]): string =>
    translateFormats(language, key);
  const [formats, setFormats] = useState<FormatView[] | undefined>(() =>
    props.initialFormats === undefined ? undefined : sortFormats(props.initialFormats),
  );
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void api
      .listFormats()
      .then((loaded) => {
        if (cancelled) {
          return;
        }
        setFormats(sortFormats(loaded));
        setFindings([]);
        setLoadFailed(false);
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

  return (
    <section data-testid="formats-page">
      <h1>{tf('formats.title')}</h1>
      <p className="format-meta">{tf('formats.subtitle')}</p>
      <FindingList findings={findings} />
      {loadFailed ? (
        <div data-testid="formats-error">
          <h2>{tf('formats.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="formats-retry"
            onClick={() => {
              setAttempt((count) => count + 1);
            }}
          >
            {t('common.retry')}
          </button>
        </div>
      ) : formats === undefined ? (
        <p role="status">{t('common.loading')}</p>
      ) : formats.length === 0 ? (
        <div data-testid="formats-empty">
          <p>{tf('formats.emptyTitle')}</p>
        </div>
      ) : (
        <ul className="format-list" data-testid="formats-list">
          {formats.map((format) => {
            const path = formatPath(format.id);
            return (
              <li key={format.id}>
                <a
                  href={path}
                  data-testid="format-link"
                  onClick={(event) => {
                    if (navigate !== undefined) {
                      event.preventDefault();
                      navigate(path);
                    }
                  }}
                >
                  {formatLabel(format, language)}
                </a>{' '}
                <span className="format-meta" data-testid="format-creator">
                  {format.creatorDisplayName ?? format.creatorSlug ?? format.creatorId}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
