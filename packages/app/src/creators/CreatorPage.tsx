import { useEffect, useState } from 'react';

import type { DisplayFinding } from '../api/findings.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { FormatsApi } from '../formats/api.js';
import { formatPath } from '../formats/formats.js';
import { formatLabel } from '../edits/edits.js';
import type { FormatView } from '../formats/types.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import '../formats/formats.css';

import { creatorDisplayName, creatorsPath, groupCreators } from './creators.js';
import { translateCreators } from './messages.js';

/**
 * One creator page (task P10.14, design spec section 11): display
 * name, handle (a Latin island), profile text and the creator's
 * formats, each linking to its format page. Creator details are read
 * from the formats list because the frozen API has no creators route
 * and no profile write route; loading, empty, not-found, error and
 * success states follow the app design rules.
 */

/**
 * Props of {@link CreatorPage}.
 */
export interface CreatorPageProps {
  /** The formats API the page loads through. */
  api: FormatsApi;
  /** The interface language. */
  language: AppLanguage;
  /** The creator to show. */
  creatorId: string;
  /** Moves the shell to another path, when links are clicked. */
  navigate?: ((path: string) => void) | undefined;
  /** Preloaded formats for first paint (tests and static render). */
  initialFormats?: readonly FormatView[] | undefined;
}

/**
 * One creator page: profile and formats.
 *
 * @param props - API, language, creator id and optional hooks.
 * @returns The creator page.
 */
export function CreatorPage(props: CreatorPageProps) {
  const { api, language, creatorId, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const tc = (key: Parameters<typeof translateCreators>[1]): string =>
    translateCreators(language, key);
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

  if (loadFailed) {
    return (
      <section>
        <FindingList findings={findings} />
        <div data-testid="creator-error">
          <h2>{tc('creators.creatorLoadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="creator-retry"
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
  if (formats === undefined) {
    return (
      <section>
        <p role="status">{t('common.loading')}</p>
      </section>
    );
  }

  const creator = groupCreators(formats).find((candidate) => candidate.id === creatorId);
  if (creator === undefined) {
    return (
      <section data-testid="creator-not-found">
        <h1>{tc('creators.title')}</h1>
        <p>{tc('creators.notFoundTitle')}</p>
        <a
          href={creatorsPath()}
          onClick={(event) => {
            if (navigate !== undefined) {
              event.preventDefault();
              navigate(creatorsPath());
            }
          }}
        >
          {tc('creators.backToCreators')}
        </a>
      </section>
    );
  }

  return (
    <section data-testid="creator-page">
      <p>
        <a
          href={creatorsPath()}
          onClick={(event) => {
            if (navigate !== undefined) {
              event.preventDefault();
              navigate(creatorsPath());
            }
          }}
        >
          {tc('creators.backToCreators')}
        </a>
      </p>
      <h1>{creatorDisplayName(creator)}</h1>
      {creator.handle !== null ? (
        <p className="format-meta">
          <span data-testid="creator-handle" dir="ltr" className="latin-island">
            {creator.handle}
          </span>
        </p>
      ) : null}
      <section className="format-card" aria-labelledby="creator-profile-title">
        <h2 id="creator-profile-title">{tc('creators.profileTitle')}</h2>
        {creator.profile === null || creator.profile.trim() === '' ? (
          <p className="format-meta" data-testid="creator-profile-empty">
            {tc('creators.profileEmpty')}
          </p>
        ) : (
          <p className="format-text" data-testid="creator-profile">
            {creator.profile}
          </p>
        )}
      </section>
      <section className="format-card" aria-labelledby="creator-formats-title">
        <h2 id="creator-formats-title">{tc('creators.formatsTitle')}</h2>
        {creator.formats.length === 0 ? (
          <p className="format-meta" data-testid="creator-formats-empty">
            {tc('creators.formatsEmpty')}
          </p>
        ) : (
          <ul className="format-list" data-testid="creator-formats">
            {creator.formats.map((format) => {
              const path = formatPath(format.id);
              return (
                <li key={format.id}>
                  <a
                    href={path}
                    data-testid="creator-format-link"
                    onClick={(event) => {
                      if (navigate !== undefined) {
                        event.preventDefault();
                        navigate(path);
                      }
                    }}
                  >
                    {formatLabel(format, language)}
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </section>
  );
}
