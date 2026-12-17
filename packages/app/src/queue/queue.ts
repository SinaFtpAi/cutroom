import type { ProjectRole } from '@cutwright/schema';

import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { formatDurationSeconds, priorityRank } from '../inbox/inbox.js';
import { priorityLabelKey } from '../projects/projects.js';
import { progressStateForJobState } from '../progress/progress.js';
import type { ProgressStreamEventView } from '../progress/stream.js';

import { translateQueue } from './messages.js';
import type { QueueMessageKey } from './messages.js';
import { JOB_POOLS } from './types.js';
import type { JobPool, JobState, QueueJob } from './types.js';

/**
 * The pure queue rules (task P10.11): pools in scheduler order,
 * the order jobs are listed in, position and ETA words, who may
 * cancel, and how a live job event lands on the list. The page
 * stays thin over these rules, and every rule is pinned here.
 */

/**
 * One pool section of the Queue page: its pool and its jobs.
 */
export interface QueuePoolGroup {
  pool: JobPool;
  jobs: QueueJob[];
}

/**
 * The message key naming one pool.
 *
 * @param pool - The pool.
 * @returns Its catalogue key.
 */
export function poolLabelKey(pool: JobPool): QueueMessageKey {
  switch (pool) {
    case 'heavy':
      return 'queue.pool.heavy';
    case 'render':
      return 'queue.pool.render';
    case 'light':
      return 'queue.pool.light';
    case 'agent':
      return 'queue.pool.agent';
  }
}

/**
 * The rank of one job state for listing: running jobs first,
 * then queued, then finished ones. The list leads with work in
 * motion, which is what an owner watching the queue wants.
 *
 * @param state - The job state.
 * @returns Its rank; lower lists earlier.
 */
function stateRank(state: JobState): number {
  switch (state) {
    case 'leased':
      return 0;
    case 'queued':
      return 1;
    case 'failed':
      return 2;
    case 'done':
      return 3;
    case 'cancelled':
      return 4;
  }
}

/**
 * Orders jobs inside one pool: running first, then queue
 * position (jobs the scheduler has not placed last), then
 * priority (urgent first, reusing the inbox rank so both lists
 * agree), then id for a stable order. The input is not mutated.
 *
 * @param jobs - The jobs to order.
 * @returns A new ordered array.
 */
export function sortQueueJobs(jobs: readonly QueueJob[]): QueueJob[] {
  return [...jobs].sort((first, second) => {
    const byState = stateRank(first.state) - stateRank(second.state);
    if (byState !== 0) {
      return byState;
    }
    const firstPosition = first.position ?? Number.MAX_SAFE_INTEGER;
    const secondPosition = second.position ?? Number.MAX_SAFE_INTEGER;
    if (firstPosition !== secondPosition) {
      return firstPosition - secondPosition;
    }
    const byPriority =
      (second.priority === null ? 0 : priorityRank(second.priority)) -
      (first.priority === null ? 0 : priorityRank(first.priority));
    if (byPriority !== 0) {
      return byPriority;
    }
    return first.id.localeCompare(second.id);
  });
}

/**
 * Groups jobs by pool in the frozen pool order, omitting pools
 * with no jobs: an empty pool section would only push the work
 * down the page.
 *
 * @param jobs - The jobs to group.
 * @returns The pool sections in order.
 */
export function groupJobsByPool(jobs: readonly QueueJob[]): QueuePoolGroup[] {
  return JOB_POOLS.flatMap((pool) => {
    const poolJobs = sortQueueJobs(jobs.filter((job) => job.pool === pool));
    return poolJobs.length === 0 ? [] : [{ pool, jobs: poolJobs }];
  });
}

/**
 * The queue position words of one job, or null when the
 * scheduler has not placed it in a queue.
 *
 * @param job - The job to describe.
 * @param language - The language to write in.
 * @returns The words, for example `Queue position 2`.
 */
export function queuePositionText(job: QueueJob, language: AppLanguage): string | null {
  if (job.position === null) {
    return null;
  }
  return translateQueue(language, 'queue.position', {
    position: formatNumber(job.position, language),
  });
}

/**
 * The ETA words of one job, or null when the scheduler sent no
 * estimate.
 *
 * @param job - The job to describe.
 * @param language - The language to write in.
 * @returns The words, for example `about 3 minutes`.
 */
export function jobEtaText(job: QueueJob, language: AppLanguage): string | null {
  if (job.etaSeconds === null) {
    return null;
  }
  return translateQueue(language, 'queue.eta', {
    duration: formatDurationSeconds(job.etaSeconds, language),
  });
}

/**
 * The priority words of one job, or null when the scheduler sent
 * no priority. The words reuse the shell `projects.priority*`
 * catalogue through {@link priorityLabelKey}, so a project and
 * its jobs read the same priority on every screen.
 *
 * @param job - The job to describe.
 * @param language - The language to write in.
 * @returns The words, for example `Priority: High`.
 */
export function jobPriorityText(job: QueueJob, language: AppLanguage): string | null {
  if (job.priority === null) {
    return null;
  }
  return `${translate(language, 'projects.priority')}: ${translate(
    language,
    priorityLabelKey(job.priority),
  )}`;
}

/**
 * Whether a role may cancel one job: operators and above (the
 * route minimum is `operator`, section 12), and only while the
 * job waits or runs. A missing role is the least power, viewer:
 * the server still refuses, but the button never shows.
 *
 * @param role - The viewer's project role, if known.
 * @param state - The job state.
 * @returns True when the cancel action may show.
 */
export function canCancelJob(role: ProjectRole | undefined, state: JobState): boolean {
  if (role === undefined || role === 'viewer') {
    return false;
  }
  return state === 'queued' || state === 'leased';
}

/**
 * Maps a job end state word onto a scheduler job state, reusing
 * the progress mapping so both surfaces agree on the words.
 *
 * @param state - The end state word from the stream.
 * @returns The job state, or null when the word is not recognised.
 */
export function jobStateForStreamState(state: string): JobState | null {
  const mapped = progressStateForJobState(state);
  if (mapped === null) {
    return null;
  }
  return mapped === 'running' ? 'leased' : mapped;
}

/**
 * Applies one parsed stream event to the job list and returns
 * the next list: a job end or a scheduler cancellation updates
 * its job's state at once, so a cancel reflects on the page
 * without a reload. Progress reports and other jobs' events
 * leave the list untouched; the input is not mutated.
 *
 * @param jobs - The current jobs.
 * @param event - The parsed stream event.
 * @returns The next jobs.
 */
export function applyJobStreamEvent(
  jobs: readonly QueueJob[],
  event: ProgressStreamEventView,
): QueueJob[] {
  if (event.type === 'progress') {
    return [...jobs];
  }
  if (event.type === 'job') {
    const state = jobStateForStreamState(event.state);
    if (state === null) {
      return [...jobs];
    }
    return jobs.map((job) => (job.id === event.job ? { ...job, state } : job));
  }
  return jobs.map((job) => (job.id === event.jobId ? { ...job, state: 'cancelled' } : job));
}
