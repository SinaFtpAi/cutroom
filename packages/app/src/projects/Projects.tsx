import { useEffect, useState } from 'react';

import type { ProjectPriority, ProjectRole } from '@cutwright/schema';

import type { ApiClient, ProjectDetail, ProjectSummary } from '../api/client.js';
import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { formatDeadlineText } from '../inbox/inbox.js';

import {
  canAddMembers,
  canEditProject,
  isDeadlineOverdue,
  memberInputError,
  mergeProjectUpdate,
  priorityLabelKey,
  projectInputError,
  roleLabelKey,
  sortProjectsByPriority,
} from './projects.js';

/**
 * The project pages (task P10.02): the project list with a new-project
 * form, and one project with its members, its edits and their
 * deadlines. Only the project owner sees the edit and add-member
 * forms (`plan/factory.md` section 4a); the server enforces the same
 * role, and the page says so instead of offering controls that would
 * fail.
 */

/** The priorities a person can pick, most urgent first. */
const PRIORITY_CHOICES: readonly ProjectPriority[] = ['urgent', 'high', 'normal', 'low'];

/** The roles a person can give a new member. */
const ROLE_CHOICES: readonly ProjectRole[] = ['owner', 'approver', 'operator', 'viewer'];

/**
 * Props of the project list page.
 */
export interface ProjectsPageProps {
  api: ApiClient;
  language: AppLanguage;
  navigate: (path: string) => void;
}

/**
 * The project list page: projects urgent first, each linking to its
 * page, plus the new-project form.
 *
 * @param props - API client, language and navigation.
 * @returns The projects page.
 */
export function ProjectsPage(props: ProjectsPageProps) {
  const { api, language, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [name, setName] = useState('');
  const [priority, setPriority] = useState<ProjectPriority>('normal');
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api
      .projects()
      .then((loaded) => {
        if (cancelled) {
          return;
        }
        setProjects(sortProjectsByPriority(loaded));
        setLoaded(true);
        setFindings([]);
        setLoadFailed(false);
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
   * Creates the project from the form and opens its page.
   *
   * @param event - The form submit event.
   */
  function onCreate(event: { preventDefault: () => void }): void {
    event.preventDefault();
    const inputError = projectInputError(name);
    if (inputError !== null) {
      setFormError(t(inputError));
      return;
    }
    setFormError(null);
    setCreating(true);
    void api
      .createProject({ name: name.trim(), priority })
      .then((project) => {
        navigate(`/projects/${encodeURIComponent(project.id)}`);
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

  return (
    <section>
      <h1>{t('projects.title')}</h1>
      <FindingList findings={findings} />
      {loadFailed ? (
        <div data-testid="projects-error">
          <h2>{t('projects.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="projects-retry"
            onClick={() => {
              setAttempt((count) => count + 1);
            }}
          >
            {t('common.retry')}
          </button>
        </div>
      ) : !loaded ? (
        <p className="loading-state" data-testid="projects-loading" role="status">
          {t('common.loading')}
        </p>
      ) : projects.length === 0 ? (
        <div data-testid="projects-empty">
          <p>{t('projects.emptyTitle')}</p>
        </div>
      ) : (
        <ul data-testid="projects-list">
          {projects.map((project) => (
            <li key={project.id}>
              <a
                href={`/projects/${encodeURIComponent(project.id)}`}
                onClick={(event) => {
                  event.preventDefault();
                  navigate(`/projects/${encodeURIComponent(project.id)}`);
                }}
              >
                {project.name}
              </a>{' '}
              <span data-testid="project-priority">{t(priorityLabelKey(project.priority))}</span>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={onCreate}>
        <h2>{t('projects.newTitle')}</h2>
        {formError !== null ? (
          <p role="alert" id="project-create-error" data-testid="project-form-error">
            {formError}
          </p>
        ) : null}
        <label>
          {t('projects.name')}{' '}
          <input
            name="projectName"
            value={name}
            aria-invalid={formError !== null}
            aria-describedby={formError === null ? undefined : 'project-create-error'}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
        </label>{' '}
        <label>
          {t('projects.priority')}{' '}
          <select
            name="projectPriority"
            value={priority}
            onChange={(event) => {
              setPriority(event.target.value as ProjectPriority);
            }}
          >
            {PRIORITY_CHOICES.map((choice) => (
              <option key={choice} value={choice}>
                {t(priorityLabelKey(choice))}
              </option>
            ))}
          </select>
        </label>{' '}
        <button type="submit" data-testid="project-create" disabled={creating}>
          {t('projects.create')}
        </button>
      </form>
    </section>
  );
}

/**
 * Props of one project page.
 */
export interface ProjectPageProps {
  api: ApiClient;
  language: AppLanguage;
  projectId: string;
  navigate: (path: string) => void;
}

/**
 * One project page: name, priority, the signed-in user's role, the
 * members, and the edits with their deadlines. The owner also gets
 * the edit form (name and priority) and the add-member form; nobody
 * else sees controls, only the hint that the owner edits.
 *
 * @param props - API client, language, project id and navigation.
 * @returns The project page.
 */
export function ProjectPage(props: ProjectPageProps) {
  const { api, language, projectId, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const [project, setProject] = useState<ProjectDetail | undefined>(undefined);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The edit form edits a copy; the loaded project stays untouched
  // until the server confirms the save.
  const [draftName, setDraftName] = useState('');
  const [draftPriority, setDraftPriority] = useState<ProjectPriority>('normal');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // The add-member form has its own error state: the edit form's
  // error renders inside that form only, so sharing it would make
  // an empty user ID a silent no-op in the member form.
  const [memberFormError, setMemberFormError] = useState<string | null>(null);
  const [memberUserId, setMemberUserId] = useState('');
  const [memberRole, setMemberRole] = useState<ProjectRole>('operator');
  const nowMs = Date.now();

  useEffect(() => {
    let cancelled = false;
    void api
      .project(projectId)
      .then((loaded) => {
        if (cancelled) {
          return;
        }
        setProject(loaded);
        setDraftName(loaded.name);
        setDraftPriority(loaded.priority);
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
  }, [api, attempt, language, projectId]);

  if (loadFailed) {
    return (
      <section>
        <h1>{t('projects.title')}</h1>
        <FindingList findings={findings} />
        <div data-testid="project-error">
          <h2>{t('projects.loadFailedTitle')}</h2>
          <button
            type="button"
            data-testid="project-retry"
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
  if (project === undefined) {
    return (
      <section>
        <h1>{t('projects.title')}</h1>
        <p className="loading-state" data-testid="project-loading" role="status">
          {t('common.loading')}
        </p>
      </section>
    );
  }

  // The loaded project under a name the handlers below can close
  // over: the guard above narrowed `project`, but a closure created
  // later in the component does not inherit that narrowing.
  const loadedProject = project;
  const ownerCanEdit = canEditProject(project.role) && canAddMembers(project.role);

  /**
   * Saves the owner's project edit.
   *
   * @param event - The form submit event.
   */
  function onSave(event: { preventDefault: () => void }): void {
    event.preventDefault();
    const inputError = projectInputError(draftName);
    if (inputError !== null) {
      setFormError(t(inputError));
      return;
    }
    setFormError(null);
    setSaving(true);
    void api
      .updateProject(loadedProject.id, { name: draftName.trim(), priority: draftPriority })
      .then((updated) => {
        setProject(mergeProjectUpdate(loadedProject, updated));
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
   * Adds one member from the typed user ID and role.
   *
   * @param event - The form submit event.
   */
  function onAddMember(event: { preventDefault: () => void }): void {
    event.preventDefault();
    const inputError = memberInputError(memberUserId);
    if (inputError !== null) {
      setMemberFormError(t(inputError));
      return;
    }
    setMemberFormError(null);
    void api
      .addProjectMember(loadedProject.id, { userId: memberUserId.trim(), role: memberRole })
      .then((member) => {
        setProject({
          ...loadedProject,
          members: [...loadedProject.members, member],
          memberCount: loadedProject.memberCount + 1,
        });
        setMemberUserId('');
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
      });
  }

  return (
    <section>
      <h1>{project.name}</h1>
      <FindingList findings={findings} />
      <p data-testid="project-role">
        {t('projects.yourRole')}: {t(roleLabelKey(project.role))}
      </p>
      <p data-testid="project-priority">{t(priorityLabelKey(project.priority))}</p>
      {ownerCanEdit ? (
        <form onSubmit={onSave}>
          <h2>{t('projects.editTitle')}</h2>
          {formError !== null ? (
            <p role="alert" id="project-edit-error" data-testid="project-form-error">
              {formError}
            </p>
          ) : null}
          <label>
            {t('projects.name')}{' '}
            <input
              name="projectName"
              value={draftName}
              aria-invalid={formError !== null}
              aria-describedby={formError === null ? undefined : 'project-edit-error'}
              onChange={(event) => {
                setDraftName(event.target.value);
              }}
            />
          </label>{' '}
          <label>
            {t('projects.priority')}{' '}
            <select
              name="projectPriority"
              value={draftPriority}
              onChange={(event) => {
                setDraftPriority(event.target.value as ProjectPriority);
              }}
            >
              {PRIORITY_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {t(priorityLabelKey(choice))}
                </option>
              ))}
            </select>
          </label>{' '}
          <button type="submit" data-testid="project-save" disabled={saving}>
            {t('projects.save')}
          </button>
        </form>
      ) : (
        <p data-testid="project-owner-hint">{t('projects.ownerOnlyHint')}</p>
      )}
      <h2>{t('projects.membersTitle')}</h2>
      <ul data-testid="project-members">
        {project.members.map((member) => (
          <li key={member.userId}>
            {member.name} ({t(roleLabelKey(member.role))})
          </li>
        ))}
      </ul>
      {ownerCanEdit ? (
        <form onSubmit={onAddMember}>
          <h3>{t('projects.addMemberTitle')}</h3>
          {memberFormError !== null ? (
            <p role="alert" id="project-member-error" data-testid="project-member-form-error">
              {memberFormError}
            </p>
          ) : null}
          <label>
            {t('projects.memberUserId')}{' '}
            <input
              name="memberUserId"
              value={memberUserId}
              aria-invalid={memberFormError !== null}
              aria-describedby={memberFormError === null ? undefined : 'project-member-error'}
              onChange={(event) => {
                setMemberUserId(event.target.value);
              }}
            />
          </label>{' '}
          <label>
            {t('projects.memberRole')}{' '}
            <select
              name="memberRole"
              value={memberRole}
              onChange={(event) => {
                setMemberRole(event.target.value as ProjectRole);
              }}
            >
              {ROLE_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {t(roleLabelKey(choice))}
                </option>
              ))}
            </select>
          </label>{' '}
          <button type="submit" data-testid="project-add-member">
            {t('projects.addMember')}
          </button>
        </form>
      ) : null}
      <h2>{t('projects.editsTitle')}</h2>
      <ul data-testid="project-edits">
        {project.edits.map((edit) => {
          const deadlineText = formatDeadlineText(edit.deadline, language);
          return (
            <li key={edit.id}>
              <a
                href={`/edits/${encodeURIComponent(edit.id)}`}
                onClick={(event) => {
                  event.preventDefault();
                  navigate(`/edits/${encodeURIComponent(edit.id)}`);
                }}
              >
                {edit.title}
              </a>{' '}
              {deadlineText === null ? (
                <span>{t('projects.noDeadline')}</span>
              ) : (
                <span data-testid="project-edit-deadline">
                  {t('projects.deadline')}: {deadlineText}
                  {isDeadlineOverdue(edit.deadline, nowMs) ? ` (${t('projects.overdue')})` : ''}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
