import { PROJECT_PRIORITY_RANK, sortQueueJobs } from '@cutwright/db';
import type { JobPool, QueueJobView } from '@cutwright/db';
import type { ProjectPriority } from '@cutwright/schema';

import type { AppNotification } from '../events/types.js';
import type { NotifyInput } from '../notifications/service.js';
import { computeQueueEtas } from '../scheduler/eta.js';
import type { ProjectService } from '../projects/service.js';
import type { ProjectEditRecord, ProjectRecord } from '../projects/store.js';
import type {
  StationEventRecord,
  StationHoldHistoryRecord,
  StationRecord,
} from '../stations/store.js';

/**
 * Review-time estimate shown in the inbox when a station name has no
 * past completed hold to learn from: ten minutes, the same span a
 * station hold idles before it expires (factory section 4a), so a first
 * review reads as one careful pass rather than an instant click.
 */
export const DEFAULT_REVIEW_ESTIMATE_SECONDS = 600;

/**
 * The slice of the station service the inbox reads (P9.11): every
 * station in the line, one station's recorded transitions (the
 * awaiting-since stamp lives there), and the completed hold history
 * (review-time samples).
 */
export interface InboxStationSource {
  /** Lists every station in every edit, any order. */
  listAllStations(): Promise<StationRecord[]>;
  /** Lists one station's recorded transitions in append order. */
  listEvents(stationId: string): Promise<StationEventRecord[]>;
  /** Lists every finished hold (released, expired, taken over). */
  listHoldHistory(): Promise<StationHoldHistoryRecord[]>;
}

/**
 * The slice of the notification service deadline risks publish through.
 */
export interface InboxNotifier {
  /** Stores one notification and streams it to its recipient. */
  notify(input: NotifyInput): Promise<AppNotification>;
  /**
   * Lists one user's notifications, newest first, when the sink can
   * answer it (the durable dedup read); tests and simple sinks may omit it.
   */
  listForUser?(userId: string): Promise<AppNotification[]>;
}

/**
 * Knobs for {@link InboxService}: the project service (memberships,
 * edits, priorities), the station source, the optional notifier and the
 * clock. Deadline checks without a notifier still return the risks.
 */
export interface InboxServiceOptions {
  /** Projects, members, edits and priorities. */
  projects: ProjectService;
  /** Stations and their transition history. */
  stations: InboxStationSource;
  /** Notification sink for deadline-at-risk warnings; silent when unset. */
  notifications?: InboxNotifier;
  /** Clock, injectable so waiting-time tests stay fast. */
  now?: () => Date;
}

/**
 * One inbox row: a station waiting for this person's approval, with the
 * project priority, edit deadline, waiting time and review-time estimate
 * the home page sorts and shows (factory section 4a).
 */
export interface InboxItem {
  /** Station id (the same id the station routes take). */
  id: string;
  /** Owning edit id. */
  editId: string;
  /** Owning project id. */
  projectId: string;
  /** Station name (`script`, `captions`, ...). */
  name: StationRecord['name'];
  /** Station state; always `awaiting-approval` in an inbox. */
  state: StationRecord['state'];
  /** Assigned person id, or null when any approver may take it. */
  assigneeId: string | null;
  /** Automatic fix rounds spent on the current draft. */
  rounds: number;
  /** Project priority, the first sort key of the inbox. */
  priority: ProjectPriority;
  /** Edit deadline (ISO 8601), or null when the edit has none. */
  deadline: string | null;
  /** When the station entered `awaiting-approval` (ISO 8601). */
  waitingSince: string;
  /** Seconds waited so far at the service clock. */
  waitingSeconds: number;
  /** Estimated review time in seconds, from past holds of this station. */
  estimatedReviewSeconds: number;
}

/**
 * One queued job as the deadline check sees it: the queue ordering view
 * plus its owning edit (the `jobs.edit_id` column the ordering view
 * leaves out).
 */
export interface DeadlineCheckJob extends QueueJobView {
  /** Owning edit id, or null for a project-wide job. */
  editId: string | null;
}

/**
 * Input for {@link InboxService.checkDeadlinesAtRisk}.
 */
export interface DeadlineRiskInput {
  /** Queued jobs to weigh (any pool; leased and done jobs are ignored). */
  jobs: readonly DeadlineCheckJob[];
  /** Slots per pool, dividing the estimates ahead (section 13 ETA). */
  slotsByPool: Partial<Record<JobPool, number>>;
  /** Run-time estimate in seconds per job. */
  estimateForJob: (job: DeadlineCheckJob) => number;
}

/**
 * One edit whose queued work is estimated to finish past its deadline.
 */
export interface DeadlineRisk {
  /** The at-risk edit id. */
  editId: string;
  /** Owning project id. */
  projectId: string;
  /** The edit deadline (ISO 8601) the estimate passes. */
  deadline: string;
  /** Estimated finish of the edit's last queued job (ISO 8601). */
  estimatedFinishAt: string;
  /** Seconds past the deadline the estimate lands. */
  overdueBySeconds: number;
}

/**
 * The one inbox per person (P9.11, `plan/factory.md` section 4a): every
 * station waiting for that person's approval across all their projects,
 * ordered by project priority, then edit deadline, then waiting time.
 * Review-time estimates come from the completed holds of the same
 * station name — their acquired-to-ended durations — with a ten-minute
 * default before any exist.
 */
export class InboxService {
  /** Projects, members, edits and priorities. */
  readonly #projects: ProjectService;
  /** Stations, transition history and completed holds. */
  readonly #stations: InboxStationSource;
  /** Deadline-risk notifier, when wired. */
  readonly #notifications: InboxNotifier | undefined;
  /** Clock used for waiting times and deadline math. */
  readonly #now: () => Date;
  /** In-process fallback dedup when the notifier cannot list notifications. */
  readonly #notifiedDeadlineRisks = new Set<string>();

  /**
   * @param options - Project and station sources, notifier and clock.
   */
  constructor(options: InboxServiceOptions) {
    this.#projects = options.projects;
    this.#stations = options.stations;
    this.#notifications = options.notifications;
    this.#now = options.now ?? ((): Date => new Date());
  }

  /**
   * The stamp one station entered `awaiting-approval` most recently, or
   * its creation stamp when history is missing (a seeded station).
   *
   * @param station - The station to read.
   * @returns The awaiting-since ISO stamp.
   */
  async #waitingSince(station: StationRecord): Promise<string> {
    const events = await this.#stations.listEvents(station.id);
    const entered = [...events].reverse().find((event) => event.toState === 'awaiting-approval');
    return entered?.at ?? station.createdAt;
  }

  /**
   * Median past hold durations (seconds) per station name: each
   * completed hold — released, expired or taken over — is one sample of
   * how long a person actually held this station's review, unlike an
   * awaiting period which also includes idle queue time.
   *
   * @param stations - Every station, for its id-to-name mapping.
   * @returns Hold seconds by station name.
   */
  async #reviewEstimates(stations: readonly StationRecord[]): Promise<Map<string, number>> {
    const nameByStationId = new Map(stations.map((station) => [station.id, station.name] as const));
    const samplesByName = new Map<string, number[]>();
    for (const hold of await this.#stations.listHoldHistory()) {
      const name = nameByStationId.get(hold.stationId);
      if (name === undefined) {
        continue;
      }
      const sample = Math.max(
        0,
        Math.round((Date.parse(hold.endedAt) - Date.parse(hold.acquiredAt)) / 1000),
      );
      const samples = samplesByName.get(name) ?? [];
      samples.push(sample);
      samplesByName.set(name, samples);
    }
    const estimates = new Map<string, number>();
    for (const [name, samples] of samplesByName) {
      const sorted = [...samples].sort((first, second) => first - second);
      const middle = Math.floor(sorted.length / 2);
      const median =
        sorted.length % 2 === 1
          ? (sorted[middle] ?? 0)
          : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
      estimates.set(name, Math.round(median));
    }
    return estimates;
  }

  /**
   * Lists one person's inbox: the awaiting stations waiting on them,
   * ordered by project priority (urgent first), then edit deadline
   * (earliest first, none last), then waiting time (longest first).
   * An assigned station waits only in its assignee's inbox; an
   * unassigned one waits in every project approver's (and owner's).
   * Role limits apply to both: an assignee re-roled to operator or
   * viewer, or removed from the project, loses the row. Operators and
   * viewers approve nothing, so their inboxes are empty; admins pass
   * role checks and see unassigned stations everywhere plus their own
   * assigned. This query runs past the roughly 50-line guide on purpose: the
   * eligibility pass, the project/edit joins and the three-key ordering
   * are one read over the same station list, and splitting them would
   * re-list and re-join per key with no gain.
   *
   * @param userId - Account id whose inbox to list.
   * @param viewer - Role flags of the caller (admin passes role gates).
   * @returns The inbox rows in inbox order.
   */
  async inboxForUser(userId: string, viewer: { isAdmin: boolean }): Promise<InboxItem[]> {
    const now = this.#now();
    const stations = await this.#stations.listAllStations();
    const awaiting = stations.filter((station) => station.state === 'awaiting-approval');
    if (awaiting.length === 0) {
      return [];
    }
    const estimates = await this.#reviewEstimates(stations);
    const items: InboxItem[] = [];
    for (const station of awaiting) {
      // Role limits come first for assigned and unassigned stations
      // alike: a re-roled or removed assignee loses the inbox row.
      if (!viewer.isAdmin) {
        const role = await this.#projects.roleOf(station.projectId, userId);
        if (role !== 'approver' && role !== 'owner') {
          continue;
        }
      }
      // Assignment then narrows to the assignee; admins also see every
      // unassigned station, not someone else's assigned work.
      if (station.assigneeId !== null && station.assigneeId !== userId) {
        continue;
      }
      let project: ProjectRecord | undefined;
      try {
        project = await this.#projects.getProject(station.projectId);
      } catch {
        // An unknown project degrades to normal priority with no
        // deadline lookup: the station still waits for someone.
        project = undefined;
      }
      let edit: ProjectEditRecord | undefined;
      try {
        edit = await this.#projects.requireEdit(station.editId);
      } catch {
        edit = undefined;
      }
      const waitingSince = await this.#waitingSince(station);
      items.push({
        id: station.id,
        editId: station.editId,
        projectId: station.projectId,
        name: station.name,
        state: station.state,
        assigneeId: station.assigneeId,
        rounds: station.rounds,
        priority: project?.priority ?? 'normal',
        deadline: edit?.deadline ?? null,
        waitingSince,
        waitingSeconds: Math.max(0, Math.round((now.getTime() - Date.parse(waitingSince)) / 1000)),
        estimatedReviewSeconds: estimates.get(station.name) ?? DEFAULT_REVIEW_ESTIMATE_SECONDS,
      });
    }
    items.sort((first, second) => {
      const priorityDifference =
        PROJECT_PRIORITY_RANK[second.priority] - PROJECT_PRIORITY_RANK[first.priority];
      if (priorityDifference !== 0) {
        return priorityDifference;
      }
      const firstDeadline = first.deadline === null ? null : Date.parse(first.deadline);
      const secondDeadline = second.deadline === null ? null : Date.parse(second.deadline);
      if (firstDeadline !== secondDeadline) {
        if (firstDeadline === null) {
          return 1;
        }
        if (secondDeadline === null) {
          return -1;
        }
        return firstDeadline - secondDeadline;
      }
      if (first.waitingSeconds !== second.waitingSeconds) {
        return second.waitingSeconds - first.waitingSeconds;
      }
      if (first.waitingSince !== second.waitingSince) {
        return first.waitingSince < second.waitingSince ? -1 : 1;
      }
      return first.id < second.id ? -1 : first.id > second.id ? 1 : 0;
    });
    return items;
  }

  /**
   * Warns about edits whose queued work is estimated to finish after
   * their deadline (P9.11, factory section 4a notifications): per pool
   * the frozen ETA (estimates ahead divided by slots, section 13) plus
   * the job's own estimate gives each job's finish; an edit is at risk
   * when its latest queued finish passes its deadline. Every project
   * owner and approver is notified once per at-risk edit (`deadline
   * .at-risk`, ref `edit:<id>`); operators are not, they cannot act on
   * the deadline. Runs past the guide when long because the per-pool
   * ETA grouping and the per-edit latest-finish and notification steps
   * are one pass: splitting them would recompute the ETAs twice.
   *
   * @param input - Queued jobs, pool slots and per-job estimates.
   * @returns The at-risk edits, in edit id order.
   */
  async checkDeadlinesAtRisk(input: DeadlineRiskInput): Promise<DeadlineRisk[]> {
    const now = this.#now();
    const queued = input.jobs.filter((job) => job.state === 'queued' && job.editId !== null);
    if (queued.length === 0) {
      return [];
    }
    // Latest estimated finish per edit, across every pool it queues in.
    const latestFinishByEdit = new Map<string, number>();
    const pools = new Set(queued.map((job) => job.pool));
    for (const pool of pools) {
      const slots = input.slotsByPool[pool] ?? 1;
      const inPool = queued.filter((job) => job.pool === pool);
      const ordered = sortQueueJobs(inPool, new Map());
      // sortQueueJobs returns the plain ordering view; the ETAs below
      // still read each job's own estimate, so keep the subtype.
      const etas = computeQueueEtas<DeadlineCheckJob>(ordered as DeadlineCheckJob[], slots, (job) =>
        input.estimateForJob(job),
      );
      for (const job of inPool) {
        if (job.editId === null) {
          continue;
        }
        const finishMs =
          now.getTime() + ((etas.get(job.id) ?? 0) + input.estimateForJob(job)) * 1000;
        const known = latestFinishByEdit.get(job.editId);
        if (known === undefined || finishMs > known) {
          latestFinishByEdit.set(job.editId, finishMs);
        }
      }
    }
    const risks: DeadlineRisk[] = [];
    for (const editId of [...latestFinishByEdit.keys()].sort()) {
      let edit: ProjectEditRecord;
      try {
        edit = await this.#projects.requireEdit(editId);
      } catch {
        // A queued job for an edit projects never registered cannot be
        // judged against a deadline that does not exist here.
        continue;
      }
      if (edit.deadline === null) {
        continue;
      }
      const finishMs = latestFinishByEdit.get(editId) ?? now.getTime();
      const deadlineMs = Date.parse(edit.deadline);
      if (finishMs <= deadlineMs) {
        continue;
      }
      risks.push({
        editId,
        projectId: edit.projectId,
        deadline: edit.deadline,
        estimatedFinishAt: new Date(finishMs).toISOString(),
        overdueBySeconds: Math.round((finishMs - deadlineMs) / 1000),
      });
    }
    if (this.#notifications !== undefined) {
      for (const risk of risks) {
        const members = await this.#projects.listMembers(risk.projectId);
        const recipients = members
          .filter((member) => member.role === 'owner' || member.role === 'approver')
          .map((member) => member.userId)
          .sort();
        const ref = `edit:${risk.editId}`;
        for (const userId of recipients) {
          await this.#notifyAtRiskOnce(userId, risk, ref);
        }
      }
    }
    return risks;
  }

  /**
   * Sends one recipient's `deadline.at-risk` notification for an edit
   * at most once: an existing notification with the same kind and
   * `edit:<id>` ref (or the in-process seen set when the sink cannot
   * list them) suppresses repeats from later deadline polls.
   *
   * @param userId - Recipient account id.
   * @param risk - The at-risk edit and its estimate.
   * @param ref - The notification ref, `edit:<editId>`.
   */
  async #notifyAtRiskOnce(userId: string, risk: DeadlineRisk, ref: string): Promise<void> {
    if (this.#notifications === undefined) {
      return;
    }
    const seenKey = `${userId}\u0000${risk.editId}`;
    if (this.#notifiedDeadlineRisks.has(seenKey)) {
      return;
    }
    // Claim the key before the first await: two polls that overlap on
    // the notification store must not both pass the check and send.
    this.#notifiedDeadlineRisks.add(seenKey);
    try {
      if (this.#notifications.listForUser !== undefined) {
        const existing = await this.#notifications.listForUser(userId);
        if (
          existing.some(
            (notification) => notification.kind === 'deadline.at-risk' && notification.ref === ref,
          )
        ) {
          return;
        }
      }
      await this.#notifications.notify({
        userId,
        kind: 'deadline.at-risk',
        ref,
        text:
          `Edit ${risk.editId} is at risk: queued work is estimated to finish at ` +
          `${risk.estimatedFinishAt}, after its ${risk.deadline} deadline.`,
      });
    } catch (error) {
      // A failed read or send must not suppress the next poll's retry.
      this.#notifiedDeadlineRisks.delete(seenKey);
      throw error;
    }
  }
}
