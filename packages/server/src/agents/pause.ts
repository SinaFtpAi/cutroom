import type { AgentRole } from '@cutwright/core';

/**
 * Agent-job pauses for the scheduler (P12.04, F-121): when a role's
 * provider ladder is fully exhausted, that role's agent jobs wait with a
 * visible reason and the first reset as ETA, and owners are notified.
 * Render, heavy and light jobs are never paused by an agent pause, so a
 * paused ladder cannot stall work a person is waiting to watch.
 *
 * This module defines the server's own structural view of the pause the
 * agents package decides (`@cutwright/agents` ladder and budget). The
 * server package does not depend on `@cutwright/agents` yet, so the reason
 * strings mirror its `AgentPauseReason` and the wiring caller maps one
 * to the other; the shapes stay assignable on purpose.
 */

/**
 * The job pools of the `jobs` table, mirrored here so the pause planner
 * runs before the server queue exists. Only `agent` jobs can pause.
 */
export type JobPoolKind = 'heavy' | 'render' | 'light' | 'agent';

/**
 * Why an agent job may not start now, mirroring `@cutwright/agents`
 * `AgentPauseReason`: a fully exhausted ladder, or a run budget (per
 * edit, or per day across the instance).
 */
export type AgentJobPauseReason = 'ladder-exhausted' | 'per-edit-budget' | 'per-day-budget';

/**
 * One queued job as the pause planner sees it: its pool, and for agent
 * jobs the role and edit they belong to, read from the job payload by
 * the caller. A role-less agent job is tied to no ladder, so a role
 * pause never catches it.
 */
export interface PausableJob {
  /** The `jobs` row id. */
  id: string;
  /** Pool the job runs in. */
  pool: JobPoolKind;
  /** Agent role of the job; set for agent-pool jobs that name one. */
  role?: AgentRole;
  /** Edit the job belongs to; set when the job is for one edit. */
  editId?: string;
}

/**
 * One pause in force. How it matches is fixed by `reason`:
 * `ladder-exhausted` needs `role`, `per-edit-budget` needs `editId`, and
 * `per-day-budget` needs neither. A pause missing its key matches no job
 * rather than pausing jobs it was never meant to stop.
 */
export interface AgentPause {
  /** Why matching agent jobs may not start. */
  reason: AgentJobPauseReason;
  /** Role whose ladder is exhausted; for `ladder-exhausted` pauses. */
  role?: AgentRole;
  /** Edit whose run budget is reached; for `per-edit-budget` pauses. */
  editId?: string;
  /**
   * When matching jobs may run again (the first ladder reset, or the
   * next day for a per-day budget), shown to owners as the ETA.
   */
  resumeAt?: string;
}

/**
 * One job held by a pause, with the reason text the queue page shows.
 */
export interface PausedJob {
  /** The held job. */
  job: PausableJob;
  /** The pause that holds it. */
  pause: AgentPause;
  /** Visible one-sentence reason, with the ETA when one is known. */
  reasonText: string;
}

/**
 * One owner notification for a pause that holds at least one job:
 * exactly one per distinct pause, however many jobs it holds.
 */
export interface PauseNotification {
  /** Always `agent-paused`: the only kind this planner emits. */
  kind: 'agent-paused';
  /** Paused role, when the pause is role-scoped. */
  role?: AgentRole;
  /** Paused edit, when the pause is edit-scoped. */
  editId?: string;
  /** Why the jobs are paused. */
  reason: AgentJobPauseReason;
  /** When matching jobs may run again, when known. */
  resumeAt?: string;
  /** Visible text naming the pause and its ETA. */
  text: string;
}

/**
 * The outcome of applying pauses to the queued jobs: what may run, what
 * waits and why, and the owner notifications to send. The scheduler
 * claims only `runnable` jobs; the paused list is what the queue page
 * shows (section 13 pressure reasons follow the same pattern).
 */
export interface AgentPausePlan {
  /** Jobs no pause holds, in input order. */
  runnable: PausableJob[];
  /** Jobs held by a pause, in input order. */
  paused: PausedJob[];
  /** One notification per pause that holds at least one job. */
  notifications: PauseNotification[];
}

/**
 * The visible reason for one pause, naming its scope and, when known,
 * when matching jobs may run again. The resume time is stated only when
 * the caller computed one, so the text never invents an ETA.
 *
 * @param pause - The pause to describe.
 * @returns One sentence for the queue page and owner notification.
 */
export function pauseReasonText(pause: AgentPause): string {
  const eta = pause.resumeAt === undefined ? '' : ` First resets at ${pause.resumeAt}.`;
  switch (pause.reason) {
    case 'ladder-exhausted':
      return `Agent jobs paused for role ${pause.role ?? 'unknown'}: provider ladder exhausted.${eta}`;
    case 'per-edit-budget':
      return `Agent jobs paused for this edit: per-edit run budget reached.${eta}`;
    case 'per-day-budget':
      return `Agent jobs paused for all edits: per-day run budget reached.${eta}`;
  }
}

/**
 * Whether one pause holds one job. Only agent-pool jobs can be held, and
 * the pause matches by the key its reason needs (see {@link AgentPause}).
 *
 * @param job - The queued job being judged.
 * @param pause - The pause in force.
 * @returns True when the pause holds the job.
 */
function pauseHoldsJob(job: PausableJob, pause: AgentPause): boolean {
  if (job.pool !== 'agent') {
    return false;
  }
  switch (pause.reason) {
    case 'ladder-exhausted':
      return pause.role !== undefined && job.role === pause.role;
    case 'per-edit-budget':
      return pause.editId !== undefined && job.editId === pause.editId;
    case 'per-day-budget':
      return true;
  }
}

/**
 * The notification identity of a pause: reason plus its matching key, so
 * identical pauses raised twice notify once.
 *
 * @param pause - The pause to key.
 * @returns The dedupe key.
 */
function pauseKeyOf(pause: AgentPause): string {
  return `${pause.reason}|${pause.role ?? ''}|${pause.editId ?? ''}`;
}

/**
 * Applies the pauses in force to the queued jobs. The first pause (in
 * array order) that holds a job is the one shown for it, so the caller
 * orders pauses from most specific to widest. Notifications follow the
 * order pauses first hold a job; a pause holding no job notifies nobody.
 *
 * @param jobs - Queued jobs to judge, in claim order.
 * @param pauses - Pauses currently in force.
 * @returns Runnable jobs, paused jobs with reasons, and notifications.
 */
export function planAgentPauses(
  jobs: readonly PausableJob[],
  pauses: readonly AgentPause[],
): AgentPausePlan {
  const runnable: PausableJob[] = [];
  const paused: PausedJob[] = [];
  const notifications: PauseNotification[] = [];
  const notifiedKeys = new Set<string>();
  for (const job of jobs) {
    const pause = pauses.find((candidate) => pauseHoldsJob(job, candidate));
    if (pause === undefined) {
      runnable.push(job);
      continue;
    }
    const reasonText = pauseReasonText(pause);
    paused.push({ job, pause, reasonText });
    const key = pauseKeyOf(pause);
    if (!notifiedKeys.has(key)) {
      notifiedKeys.add(key);
      notifications.push({
        kind: 'agent-paused',
        ...(pause.role === undefined ? {} : { role: pause.role }),
        ...(pause.editId === undefined ? {} : { editId: pause.editId }),
        reason: pause.reason,
        ...(pause.resumeAt === undefined ? {} : { resumeAt: pause.resumeAt }),
        text: reasonText,
      });
    }
  }
  return { runnable, paused, notifications };
}

/**
 * The server side of owner notification, as the pause planner needs it:
 * one call per notification in the plan. The server implements it over
 * the `notifications` table (one row per owner); tests record the calls.
 */
export interface AgentPauseNotifier {
  /**
   * Delivers one pause notification to the owners.
   *
   * @param notification - The notification to deliver.
   */
  notify(notification: PauseNotification): Promise<void>;
}

/**
 * Delivers every notification of a pause plan, in plan order, and
 * returns how many were sent. A plan with no paused jobs sends nothing,
 * so calling this on every scheduler pass cannot spam owners.
 *
 * @param plan - The pause plan to announce.
 * @param notifier - The owner notification sink.
 * @returns The number of notifications delivered.
 */
export async function notifyAgentPauses(
  plan: AgentPausePlan,
  notifier: AgentPauseNotifier,
): Promise<number> {
  for (const notification of plan.notifications) {
    await notifier.notify(notification);
  }
  return plan.notifications.length;
}
