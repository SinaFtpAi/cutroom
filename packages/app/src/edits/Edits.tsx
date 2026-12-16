import { useEffect, useState } from 'react';

import type {
  ApiClient,
  EditSummary,
  FormatSummary,
  ProjectSummary,
  StationSummary,
} from '../api/client.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { formatDeadlineText } from '../inbox/inbox.js';
import { stationPath } from '../router/router.js';

import {
  currentStation,
  deadlineFromDateInput,
  editStateLabelKey,
  formatLabel,
  queueText,
  sortStationsByOrdinal,
  stationNameLabelKey,
  stationStateLabelKey,
  validateNewEditInput,
} from './edits.js';
import type { NewEditField } from './edits.js';

/**
 * The edit pages (task P10.02): one edit with its station strip,
 * queue position and ETA per waiting station, and the new-edit form
 * that starts an edit from a format. Station work itself lives on
 * the station page (`/stations/:id`, task P10.03); this page is the
 * map of the line, with a link to each station, and the way to its
 * upload page.
 */

/**
 * Props of one edit page.
 */
export interface EditPageProps {
  api: ApiClient;
  language: AppLanguage;
  editId: string;
  navigate: (path: string) => void;
}

/**
 * One edit page: title, state and deadline, the station strip in
 * line order with the queue text of each waiting station, and the
 * upload action for intake.
 *
 * @param props - API client, language, edit id and navigation.
 * @returns The edit page.
 */
export function EditPage(props: EditPageProps) {
  const { api, language, editId, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const [edit, setEdit] = useState<EditSummary | undefined>(undefined);
  const [stations, setStations] = useState<StationSummary[]>([]);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([api.edit(editId), api.editStations(editId)])
      .then(([loadedEdit, loadedStations]) => {
        if (cancelled) {
          return;
        }
        setEdit(loadedEdit);
        setStations(sortStationsByOrdinal(loadedStations));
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
  }, [api, attempt, editId, language]);

  if (loadFailed) {
    return (
      <section>
        <h1>{t('edits.title')}</h1>
        <FindingList findings={findings} />
        <div data-testid="edit-error">
          <h2>{t('edits.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="edit-retry"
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
  if (edit === undefined) {
    return (
      <section>
        <h1>{t('edits.title')}</h1>
        <p className="loading-state" data-testid="edit-loading" role="status">
          {t('common.loading')}
        </p>
      </section>
    );
  }

  const current = currentStation(stations);
  const deadlineText = formatDeadlineText(edit.deadline, language);
  const uploadPath = `/edits/${encodeURIComponent(edit.id)}/upload`;

  return (
    <section>
      <h1>{edit.title}</h1>
      <p data-testid="edit-state">{t(editStateLabelKey(edit.state))}</p>
      {deadlineText !== null ? (
        <p data-testid="edit-deadline">
          {t('projects.deadline')}: {deadlineText}
        </p>
      ) : null}
      <p>
        <a
          href={uploadPath}
          data-testid="edit-upload-link"
          onClick={(event) => {
            event.preventDefault();
            navigate(uploadPath);
          }}
        >
          {t('edits.uploadButton')}
        </a>
      </p>
      <h2>{t('edits.stationsTitle')}</h2>
      <ol data-testid="station-strip">
        {sortStationsByOrdinal(stations).map((station) => {
          const waitingText = queueText(station, language);
          const isCurrent = current?.id === station.id;
          const linkPath = stationPath(station.id, edit.id);
          return (
            <li
              key={station.id}
              data-testid="station-item"
              aria-current={isCurrent ? 'step' : undefined}
            >
              <a
                href={linkPath}
                data-testid="station-link"
                onClick={(event) => {
                  event.preventDefault();
                  navigate(linkPath);
                }}
              >
                <strong>{t(stationNameLabelKey(station.name))}</strong>
              </a>
              : <span data-testid="station-state">{t(stationStateLabelKey(station.state))}</span>
              {waitingText !== null ? (
                <span data-testid="station-queue"> ({waitingText})</span>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * Props of the new-edit page.
 */
export interface NewEditPageProps {
  api: ApiClient;
  language: AppLanguage;
  navigate: (path: string) => void;
}

/**
 * The new-edit page: a title, its project, its format and an
 * optional deadline. Creating the edit opens its page, where the
 * upload action starts intake.
 *
 * @param props - API client, language and navigation.
 * @returns The new-edit page.
 */
export function NewEditPage(props: NewEditPageProps) {
  const { api, language, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [formats, setFormats] = useState<FormatSummary[]>([]);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [title, setTitle] = useState('');
  const [projectId, setProjectId] = useState('');
  const [formatId, setFormatId] = useState('');
  const [deadline, setDeadline] = useState('');
  // The error carries its field so only the failing control is
  // marked invalid; a project or format problem must not announce a
  // valid title as invalid (task P10.10 fix round).
  const [formError, setFormError] = useState<{ field: NewEditField; message: string } | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([api.projects(), api.formats()])
      .then(([loadedProjects, loadedFormats]) => {
        if (cancelled) {
          return;
        }
        setProjects(loadedProjects);
        setFormats(loadedFormats);
        setProjectId((current) => (current === '' ? (loadedProjects[0]?.id ?? '') : current));
        setFormatId((current) => (current === '' ? (loadedFormats[0]?.id ?? '') : current));
        setLoaded(true);
        setLoadFailed(false);
        setFindings([]);
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        setLoaded(true);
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
   * Creates the edit from the form and opens its page.
   *
   * @param event - The form submit event.
   */
  function onCreate(event: { preventDefault: () => void }): void {
    event.preventDefault();
    const inputError = validateNewEditInput({ title, projectId, formatId });
    if (inputError !== null) {
      setFormError({ field: inputError.field, message: t(inputError.message) });
      return;
    }
    setFormError(null);
    setCreating(true);
    const deadlineIso = deadlineFromDateInput(deadline);
    void api
      .createEdit({
        projectId,
        formatId,
        title: title.trim(),
        ...(deadlineIso === undefined ? {} : { deadline: deadlineIso }),
      })
      .then((created) => {
        navigate(`/edits/${encodeURIComponent(created.id)}`);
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
        setCreating(false);
      });
  }

  if (loadFailed) {
    return (
      <section>
        <h1>{t('edits.newTitle')}</h1>
        <FindingList findings={findings} />
        <div data-testid="new-edit-error">
          <h2>{t('edits.newLoadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="new-edit-retry"
            onClick={() => {
              setLoadFailed(false);
              setLoaded(false);
              setFindings([]);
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
        <h1>{t('edits.newTitle')}</h1>
        <p className="loading-state" data-testid="new-edit-loading" role="status">
          {t('common.loading')}
        </p>
      </section>
    );
  }

  return (
    <section>
      <h1>{t('edits.newTitle')}</h1>
      <FindingList findings={findings} />
      <form onSubmit={onCreate}>
        {formError !== null ? (
          <p role="alert" id="edit-form-error" data-testid="edit-form-error">
            {formError.message}
          </p>
        ) : null}
        <label>
          {t('edits.fieldTitle')}{' '}
          <input
            name="editTitle"
            value={title}
            aria-invalid={formError?.field === 'title'}
            aria-describedby={formError?.field === 'title' ? 'edit-form-error' : undefined}
            onChange={(event) => {
              setTitle(event.target.value);
            }}
          />
        </label>{' '}
        <label>
          {t('edits.project')}{' '}
          <select
            name="editProject"
            value={projectId}
            aria-invalid={formError?.field === 'project'}
            aria-describedby={formError?.field === 'project' ? 'edit-form-error' : undefined}
            onChange={(event) => {
              setProjectId(event.target.value);
            }}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          {t('edits.format')}{' '}
          <select
            name="editFormat"
            value={formatId}
            aria-invalid={formError?.field === 'format'}
            aria-describedby={formError?.field === 'format' ? 'edit-form-error' : undefined}
            onChange={(event) => {
              setFormatId(event.target.value);
            }}
          >
            {formats.map((format) => (
              <option key={format.id} value={format.id}>
                {formatLabel(format, language)}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          {t('edits.deadline')}{' '}
          <input
            name="editDeadline"
            type="date"
            value={deadline}
            onChange={(event) => {
              setDeadline(event.target.value);
            }}
          />
        </label>{' '}
        <button type="submit" data-testid="edit-create" disabled={creating}>
          {t('edits.create')}
        </button>
      </form>
    </section>
  );
}
