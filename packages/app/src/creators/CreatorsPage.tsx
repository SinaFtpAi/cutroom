import { useEffect, useState } from 'react';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { FormatsApi } from '../formats/api.js';
import type { FormatView } from '../formats/types.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import '../formats/formats.css';

import {
  creatorDisplayName,
  creatorFormatCountText,
  creatorPath,
  groupCreators,
} from './creators.js';
import { translateCreators } from './messages.js';

/**
 * The creators list page (task P10.14, design spec section 11): one
 * card per creator with display name, handle (a Latin island), format
 * count and the open-formats action. Creators are grouped from the
 * formats list because the frozen API has no creators route; loading,
 * empty, error-with-retry and success states follow the app rules.
 */

/**
 * Props of {@link CreatorsPage}.
 */
export interface CreatorsPageProps {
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
 * The creators list page.
 *
 * @param props - API, language and optional navigation and preloaded rows.
 * @returns The creators list page.
 */
export function CreatorsPage(props: CreatorsPageProps) {
  const { api, language, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const tc = (
    key: Parameters<typeof translateCreators>[1],
    slots?: Readonly<Record<string, string>>,
  ): string => translateCreators(language, key, slots);
  const [formats, setFormats] = useState<FormatView[] | undefined>(() =>
    props.initialFormats === undefined ? undefined : [...props.initialFormats],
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
        setFormats(loaded);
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

  const creators = formats === undefined ? undefined : groupCreators(formats);

  return (
    <section data-testid="creators-page">
      <h1>{tc('creators.title')}</h1>
      <p className="format-meta">{tc('creators.subtitle')}</p>
      <FindingList findings={findings} />
      {loadFailed ? (
        <div data-testid="creators-error">
          <h2>{tc('creators.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="creators-retry"
            onClick={() => {
              setAttempt((count) => count + 1);
            }}
          >
            {t('common.retry')}
          </button>
        </div>
      ) : creators === undefined ? (
        <p role="status">{t('common.loading')}</p>
      ) : creators.length === 0 ? (
        <div data-testid="creators-empty">
          <p>{tc('creators.emptyTitle')}</p>
        </div>
      ) : (
        <ul className="format-list" data-testid="creators-list">
          {creators.map((creator) => {
            const path = creatorPath(creator.id);
            return (
              <li key={creator.id} className="format-card" data-testid="creator-card">
                <h2>{creatorDisplayName(creator)}</h2>
                <p className="format-meta">
                  {creator.handle !== null ? (
                    <>
                      <span data-testid="creator-handle" dir="ltr" className="latin-island">
                        {creator.handle}
                      </span>{' '}
                      ·{' '}
                    </>
                  ) : null}
                  <span data-testid="creator-format-count">
                    {creatorFormatCountText(creator.formats.length, language)}
                  </span>
                </p>
                <a
                  href={path}
                  data-testid="creator-open-formats"
                  onClick={(event) => {
                    if (navigate !== undefined) {
                      event.preventDefault();
                      navigate(path);
                    }
                  }}
                >
                  {tc('creators.openFormats')}
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
