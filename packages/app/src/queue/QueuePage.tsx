import { useEffect, useRef, useState } from 'react';
import type { ProjectRole } from '@cutwright/schema';

import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { translateProgress } from '../progress/messages.js';
import { parseProgressStreamEvent, parseProgressStreamText } from '../progress/stream.js';
import type { ProgressStreamEventView } from '../progress/stream.js';
import { ProgressBar } from '../progress/ProgressBar.js';
import { stateLabelKey } from '../progress/progress.js';
import type { ProgressSnapshot, ProgressState } from '../progress/types.js';

import type { QueueApi } from './api.js';
import { translateQueue } from './messages.js';
import type { QueueMessageKey } from './messages.js';
import {
  applyJobStreamEvent,
  canCancelJob,
  groupJobsByPool,
  jobEtaText,
  jobPriorityText,
  poolLabelKey,
  queuePositionText,
} from './queue.js';
import type { QueueJob } from './types.js';

/**
 * The Queue page (task P10.11, `plan/factory.md` sections 3.3
 * and 4a): every running and waiting job grouped by pool, with
 * its project, priority position, ETA and, for roles that may
 * cancel, the cancel action. Jobs and the live stream arrive
 * through props the way the station frame receives them: the
 * page folds stream payloads in arrival order, so a cancel from
 * another browser or an owner action reflects without a reload.
 */

/**
 * Props of {@link QueuePage}.
 */
export interface QueuePageProps {
  /** The jobs API the page loads and cancels through. */
  api: QueueApi;
  /** The interface language. */
  language: AppLanguage;
  /** The viewer's project role; absent reads as viewer. */
  role?: ProjectRole | undefined;
  /** Jobs already loaded, for the first paint. */
  initialJobs?: readonly QueueJob[] | undefined;
  /** Stream payloads in arrival order (raw text or decoded). */
  streamEvents?: readonly unknown[] | undefined;
  /** Live progress snapshots, one bar per running job. */
  progressSnapshots?: readonly ProgressSnapshot[] | undefined;
  /** Moves the shell to another path, when rows link out. */
  navigate?: ((path: string) => void) | undefined;
}

/**
 * Parses one stream payload prop, raw text or decoded JSON.
 *
 * @param value - The payload.
 * @returns The typed event, or undefined when it is not one.
 */
function toStreamEvent(value: unknown): ProgressStreamEventView | undefined {
  return typeof value === 'string'
    ? parseProgressStreamText(value)
    : parseProgressStreamEvent(value);
}

/**
 * Folds every stream payload of the props into a job list, for
 * the first paint.
 *
 * @param jobs - The loaded jobs.
 * @param values - The payloads in arrival order.
 * @returns The jobs with live states applied.
 */
function applyStreamValues(jobs: readonly QueueJob[], values: readonly unknown[]): QueueJob[] {
  let next = [...jobs];
  for (const value of values) {
    const event = toStreamEvent(value);
    if (event !== undefined) {
      next = applyJobStreamEvent(next, event);
    }
  }
  return next;
}

/**
 * The bar state of one job state: a leased job reads as running.
 *
 * @param job - The job to show.
 * @returns Its bar state.
 */
function barStateForJob(job: QueueJob): ProgressState {
  return job.state === 'leased' ? 'running' : job.state;
}

/**
 * Merges a cancel reply into the row it cancelled. The reply
 * row can be the narrow P9.04 shape whose queue fields are
 * null; those nulls must not wipe the project and position the
 * page already shows, so only non-null reply fields win, and
 * the state always does.
 *
 * @param current - The row on the page.
 * @param cancelled - The row the server answered with.
 * @returns The merged row.
 */
function mergeCancelledJob(current: QueueJob, cancelled: QueueJob): QueueJob {
  return {
    ...current,
    state: cancelled.state,
    attempts: cancelled.attempts,
    kind: cancelled.kind,
    pool: cancelled.pool,
    ...(cancelled.projectId === null ? {} : { projectId: cancelled.projectId }),
    ...(cancelled.projectName === null ? {} : { projectName: cancelled.projectName }),
    ...(cancelled.editId === null ? {} : { editId: cancelled.editId }),
    ...(cancelled.editTitle === null ? {} : { editTitle: cancelled.editTitle }),
    ...(cancelled.priority === null ? {} : { priority: cancelled.priority }),
    ...(cancelled.etaSeconds === null ? {} : { etaSeconds: cancelled.etaSeconds }),
  };
}

/**
 * The Queue page: pools, positions, ETAs and owner actions.
 *
 * @param props - API, language, role, jobs, stream and snapshots.
 * @returns The Queue page.
 */
export function QueuePage(props: QueuePageProps) {
  const { api, language, role } = props;
  const t = (key: QueueMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateQueue(language, key, slots);
  const shellT = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const [jobs, setJobs] = useState<QueueJob[]>(() =>
    applyStreamValues(props.initialJobs ?? [], props.streamEvents ?? []),
  );
  const [loaded, setLoaded] = useState(props.initialJobs !== undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const appliedStreamCountRef = useRef((props.streamEvents ?? []).length);
  // The latest stream payloads, mirrored into a ref so the load
  // completion below can fold what arrived while it fetched
  // without the load effect depending on the stream array (every
  // payload would otherwise re-run `GET /api/jobs`, up to four
  // times a second, and a late fetch could flap a cancelled row
  // back).
  const streamEventsRef = useRef(props.streamEvents ?? []);

  // Load the queue once per mount or retry, unless the caller
  // already handed over the first paint. Stream payloads are
  // deliberately not a dependency; the completion handler reads
  // the latest ones from the ref above.
  useEffect(() => {
    if (props.initialJobs !== undefined && attempt === 0) {
      return undefined;
    }
    let cancelled = false;
    void api
      .listJobs()
      .then((loadedJobs) => {
        if (cancelled) {
          return;
        }
        setJobs(
          applyStreamValues(
            loadedJobs,
            streamEventsRef.current.slice(0, appliedStreamCountRef.current),
          ),
        );
        setLoaded(true);
        setLoadFailed(false);
        setFindings([]);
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
  }, [api, attempt, language, props.initialJobs]);

  // Apply stream payloads appended after the first paint, in
  // order, so a cancellation in another browser lands at once.
  // The ref mirror updates here too, keeping the load completion
  // handler's view of the stream current.
  const streamEvents = props.streamEvents ?? [];
  useEffect(() => {
    streamEventsRef.current = streamEvents;
    const fromIndex = appliedStreamCountRef.current;
    if (fromIndex >= streamEvents.length) {
      return;
    }
    setJobs((current) => applyStreamValues(current, streamEvents.slice(fromIndex)));
    appliedStreamCountRef.current = streamEvents.length;
  }, [streamEvents]);

  /**
   * Cancels one job and merges the reply into its row at once;
   * the stream event for the same cancel then confirms the same
   * state, so the row never flashes back.
   *
   * @param job - The job to cancel.
   */
  function onCancel(job: QueueJob): void {
    if (cancellingId !== null) {
      return;
    }
    setCancellingId(job.id);
    void api
      .cancelJob(job.id)
      .then((cancelled) => {
        setJobs((current) =>
          current.map((row) => (row.id === job.id ? mergeCancelledJob(row, cancelled) : row)),
        );
        setFindings([]);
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
        setCancellingId(null);
      });
  }

  if (loadFailed) {
    return (
      <section>
        <h1>{t('queue.title')}</h1>
        <FindingList findings={findings} />
        <div data-testid="queue-error">
          <h2>{t('queue.failedTitle')}</h2>
          <button
            type="button"
            data-testid="queue-retry"
            onClick={() => {
              setAttempt((count) => count + 1);
            }}
          >
            {shellT('common.retry')}
          </button>
        </div>
      </section>
    );
  }
  if (!loaded) {
    return (
      <section>
        <h1>{t('queue.title')}</h1>
        <p className="loading-state" data-testid="queue-loading" role="status">
          {shellT('common.loading')}
        </p>
      </section>
    );
  }

  const groups = groupJobsByPool(jobs);

  return (
    <section data-testid="queue-page">
      <h1>{t('queue.title')}</h1>
      <FindingList findings={findings} />
      {groups.length === 0 ? (
        <p data-testid="queue-empty">{t('queue.empty')}</p>
      ) : (
        groups.map((group) => (
          <section
            key={group.pool}
            data-testid="queue-pool"
            data-pool={group.pool}
            aria-label={t(poolLabelKey(group.pool))}
          >
            <h2>{t(poolLabelKey(group.pool))}</h2>
            <ul>
              {group.jobs.map((job) => {
                const snapshot = (props.progressSnapshots ?? []).find(
                  (candidate) => candidate.jobId === job.id,
                );
                const positionText = queuePositionText(job, language);
                const eta = jobEtaText(job, language);
                const priorityText = jobPriorityText(job, language);
                const stateWord = translateProgress(language, stateLabelKey(barStateForJob(job)));
                const place = job.projectName ?? job.projectId ?? '';
                return (
                  <li key={job.id} data-testid="queue-job-row">
                    <span data-testid="job-kind">{job.kind}</span>
                    {place !== '' ? <span data-testid="job-project"> {place}</span> : null}
                    {job.editTitle !== null && job.editTitle !== place ? (
                      <span data-testid="job-edit"> {job.editTitle}</span>
                    ) : null}
                    {priorityText !== null ? (
                      <span data-testid="job-priority"> {priorityText}</span>
                    ) : null}
                    {': '}
                    <span data-testid="job-state">{stateWord}</span>
                    {positionText !== null ? (
                      <span data-testid="job-position"> ({positionText})</span>
                    ) : null}
                    {eta !== null ? <span data-testid="job-eta"> ({eta})</span> : null}
                    {job.attempts > 0 ? (
                      <span data-testid="job-attempts">
                        {' '}
                        {t('queue.attempts', { count: formatNumber(job.attempts, language) })}
                      </span>
                    ) : null}
                    {job.background ? <span> {t('queue.background')}</span> : null}
                    {snapshot !== undefined ? (
                      <>
                        {' '}
                        <ProgressBar
                          label={snapshot.layer ?? snapshot.node}
                          language={language}
                          state={snapshot.state}
                          done={snapshot.done}
                          total={snapshot.total}
                          unit={snapshot.unit}
                          etaSeconds={snapshot.etaSeconds}
                        />
                      </>
                    ) : null}
                    {canCancelJob(role, job.state) ? (
                      <>
                        {' '}
                        <button
                          type="button"
                          data-testid="job-cancel"
                          disabled={cancellingId !== null}
                          onClick={() => {
                            onCancel(job);
                          }}
                        >
                          {cancellingId === job.id ? t('queue.cancelling') : t('queue.cancel')}
                        </button>
                      </>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </section>
  );
}
