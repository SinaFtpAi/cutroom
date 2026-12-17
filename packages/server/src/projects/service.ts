import { randomUUID } from 'node:crypto';

import { CutwrightError, finding } from '@cutwright/core';
import type { DailyLimitSnapshot } from '@cutwright/db';
import type { ProjectPriority, ProjectRole } from '@cutwright/schema';

import type { ProjectMembershipProvider } from '../events/membership.js';
import { roleAtLeast } from '../roles/roles.js';
import { STATION_NOT_FOUND_CODE } from '../stations/codes.js';
import type { StationRecord } from '../stations/store.js';
import {
  PROJECT_EDIT_NOT_FOUND_CODE,
  PROJECT_INVALID_CODE,
  PROJECT_NOT_FOUND_CODE,
  PROJECT_ROLE_CODE,
} from './codes.js';
import { dailyLimitWaitReason, isOverDailyLimit, utcDayKey } from './limits.js';
import { InMemoryProjectStore } from './store.js';
import type {
  ProjectEditRecord,
  ProjectMemberRecord,
  ProjectRecord,
  ProjectStore,
} from './store.js';

/**
 * Placeholder workspace for projects created before the workspaces
 * service exists: section 11 requires `projects.workspace_id`, and one
 * dev workspace keeps the frozen shape until workspaces land with P9.13.
 */
export const DEV_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';

/**
 * The slice of the station store assignment needs (P9.11): read one
 * station and save it back with a new assignee. The in-memory station
 * store satisfies it; the PostgreSQL station queries will too.
 */
export interface StationAssignmentStore {
  /** Finds one station by id. */
  getStation(stationId: string): Promise<StationRecord | undefined>;
  /** Stores one station row (create or update). */
  saveStation(record: StationRecord): Promise<StationRecord>;
}

/**
 * Knobs for {@link ProjectService}: persistence, clock, id factory and
 * the station store assignment writes through. Every field has a safe
 * default, so tests pass only what they pin.
 */
export interface ProjectServiceOptions {
  /** Project persistence; in-memory when unset. */
  store?: ProjectStore;
  /** Clock, injectable so daily-limit tests stay fast. */
  now?: () => Date;
  /** Id factory for projects and edits. */
  idFactory?: () => string;
  /** Station store {@link ProjectService.assignStation} writes assignees to. */
  stationStore?: StationAssignmentStore;
}

/**
 * Input for {@link ProjectService.createProject}.
 */
export interface CreateProjectInput {
  /** Stable project id (UUID); generated when unset (seeding pins it). */
  id?: string | undefined;
  /** Human name of the project. */
  name: string;
  /** Owning workspace id; the dev workspace when unset. */
  workspaceId?: string | undefined;
  /** Scheduling priority; `normal` when unset. */
  priority?: ProjectPriority | undefined;
  /** Slot-seconds allowed per UTC day, or null for no limit. */
  dailySlotSeconds?: number | null | undefined;
  /** Account id of the creator; becomes the first owner member. */
  createdBy: string;
}

/**
 * Input for {@link ProjectService.createEdit}.
 */
export interface CreateProjectEditInput {
  /** Stable edit id (UUID); generated when unset (intake pins it). */
  id?: string | undefined;
  /** Owning project id. */
  projectId: string;
  /** Human title of the edit. */
  title: string;
  /** Format id, or null until a format is chosen. */
  formatId?: string | null | undefined;
  /** Deadline (ISO 8601), or null when the edit has none. */
  deadline?: string | null | undefined;
  /** Account id that created the edit. */
  createdBy: string;
}

/**
 * Who may act on a project: an account id plus the instance admin flag.
 * Admins pass every project-role check (the instance's first account is
 * owner everywhere by default, factory section 4a).
 */
export interface ProjectActor {
  /** Account id of the caller. */
  userId: string;
  /** True for instance admins (`users.is_admin`). */
  isAdmin: boolean;
}

/**
 * One project's daily-limit standing for the Queue page and soak harness.
 */
export interface DailyLimitStatus {
  /** The project's daily limit in slot-seconds, or null for no limit. */
  limitSeconds: number | null;
  /** Slot-seconds used today (UTC). */
  usedSeconds: number;
  /** True when the project is at or past its limit. */
  overLimit: boolean;
  /** Why its jobs wait, or null when they may run. */
  reason: string | null;
}

/**
 * Projects, members, roles, priorities, daily slot limits, project edits
 * and station assignment (P9.11, `plan/factory.md` section 4a): the
 * multi-operator layer the scheduler and the inbox stand on. The
 * creator is the project's first owner; only owners (or admins) manage
 * members and settings; a station may be assigned to one approver member
 * while everyone else keeps the shared inbox.
 *
 * File-size budget exception (same pattern as the station service): this
 * file runs past the roughly 300-line guide on purpose, because project,
 * member, edit, daily-usage and assignment writes all share the one
 * role-check helper and one store, and splitting them would scatter that
 * agreement. Revisit when the PostgreSQL queries replace the in-memory
 * store; expires at that task.
 */
export class ProjectService implements ProjectMembershipProvider {
  /** Project persistence. */
  readonly #store: ProjectStore;
  /** Clock used for every stamp and day window. */
  readonly #now: () => Date;
  /** Id factory for new projects and edits. */
  readonly #idFactory: () => string;
  /** Station store for assignment, when wired. */
  readonly #stationStore: StationAssignmentStore | undefined;

  /**
   * @param options - Store, clock, id factory and station store knobs.
   */
  constructor(options: ProjectServiceOptions = {}) {
    this.#store = options.store ?? new InMemoryProjectStore();
    this.#now = options.now ?? ((): Date => new Date());
    this.#idFactory = options.idFactory ?? ((): string => randomUUID());
    this.#stationStore = options.stationStore;
  }

  /** The current time as an ISO 8601 stamp. */
  nowIso(): string {
    return this.#now().toISOString();
  }

  /**
   * Loads one project or throws the not-found finding (`CR-E9640`).
   *
   * @param projectId - Project id to load.
   * @returns The project record.
   * @throws {CutwrightError} `CR-E9640` when the id is unknown.
   */
  async requireProject(projectId: string): Promise<ProjectRecord> {
    const project = await this.#store.getProject(projectId);
    if (project === undefined) {
      throw new CutwrightError(
        finding(PROJECT_NOT_FOUND_CODE, {
          message: `No project with id ${projectId} exists.`,
          hint: 'Run cutwright project list --server <url> to see the project ids you belong to, then retry.',
          data: { projectId },
        }),
      );
    }
    return project;
  }

  /**
   * Loads one project edit or throws `CR-E9643`.
   *
   * @param editId - Edit id to load.
   * @returns The project edit record.
   * @throws {CutwrightError} `CR-E9643` when the id is unknown.
   */
  async requireEdit(editId: string): Promise<ProjectEditRecord> {
    const edit = await this.#store.getEdit(editId);
    if (edit === undefined) {
      throw new CutwrightError(
        finding(PROJECT_EDIT_NOT_FOUND_CODE, {
          message: `No edit with id ${editId} exists in any project.`,
          hint: 'Check the edit id against the edit list, then retry with a known edit id.',
          data: { editId },
        }),
      );
    }
    return edit;
  }

  /**
   * Refuses an invalid project field with `CR-E9641`, naming the fix.
   *
   * @param message - What is wrong, in plain words.
   * @param hint - The exact fix.
   * @param data - Finding data (the offending ids).
   */
  #invalid(message: string, hint: string, data: Record<string, unknown>): never {
    throw new CutwrightError(finding(PROJECT_INVALID_CODE, { message, hint, data }));
  }

  /**
   * Creates one project and makes its creator the owner member. Runs
   * past the guide when long because the name, limit and duplicate-id
   * refusals and the owner membership are one entry sequence: a project
   * without its owner would be unmanageable the moment it exists.
   *
   * @param input - Name, priority, daily limit and creator.
   * @returns The created project record.
   * @throws {CutwrightError} `CR-E9641` for a blank name, a non-positive
   *   limit or a duplicate id.
   */
  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    const name = input.name.trim();
    if (name === '') {
      this.#invalid(
        'A project needs a name.',
        'Pass a name such as "Launch series" on project new.',
        {},
      );
    }
    const dailySlotSeconds = input.dailySlotSeconds ?? null;
    if (
      dailySlotSeconds !== null &&
      (!Number.isInteger(dailySlotSeconds) || dailySlotSeconds <= 0)
    ) {
      this.#invalid(
        `Daily slot limit ${String(dailySlotSeconds)} cannot run a project.`,
        'Pass a positive whole number of slot-seconds per day, or no limit.',
        { dailySlotSeconds },
      );
    }
    const id = input.id ?? this.#idFactory();
    if ((await this.#store.getProject(id)) !== undefined) {
      this.#invalid(
        `A project with id ${id} already exists.`,
        'List the projects you belong to instead of creating this id again.',
        { projectId: id },
      );
    }
    const project: ProjectRecord = {
      id,
      name,
      workspaceId: input.workspaceId ?? DEV_WORKSPACE_ID,
      priority: input.priority ?? 'normal',
      dailySlotSeconds,
      createdBy: input.createdBy,
      createdAt: this.nowIso(),
      archivedAt: null,
    };
    const saved = await this.#store.saveProject(project);
    await this.#store.saveMember({ projectId: id, userId: input.createdBy, role: 'owner' });
    return saved;
  }

  /**
   * Reads one project by id.
   *
   * @param projectId - Project id to read.
   * @returns The project record.
   * @throws {CutwrightError} `CR-E9640` when the id is unknown.
   */
  async getProject(projectId: string): Promise<ProjectRecord> {
    return this.requireProject(projectId);
  }

  /**
   * Lists the live projects one user belongs to (admins see every live
   * project), in creation order.
   *
   * @param userId - Account id to list for.
   * @param isAdmin - True for instance admins.
   * @returns The visible project records.
   */
  async listProjectsForUser(userId: string, isAdmin = false): Promise<ProjectRecord[]> {
    const all = (await this.#store.listProjects()).filter((project) => project.archivedAt === null);
    if (isAdmin) {
      return all;
    }
    const memberships = await this.#store.listMembershipsForUser(userId);
    const memberOf = new Set(memberships.map((membership) => membership.projectId));
    return all.filter((project) => memberOf.has(project.id));
  }

  /**
   * Lists one project's members in the order they joined.
   *
   * @param projectId - Project whose members to list.
   * @returns The membership records.
   * @throws {CutwrightError} `CR-E9640` when the project is unknown.
   */
  async listMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    await this.requireProject(projectId);
    return this.#store.listMembers(projectId);
  }

  /**
   * Reads one user's role in one project, or undefined for a non-member.
   *
   * @param projectId - Project to read.
   * @param userId - Account id to read.
   * @returns The role, or undefined.
   */
  async roleOf(projectId: string, userId: string): Promise<ProjectRole | undefined> {
    return (await this.#store.getMember(projectId, userId))?.role;
  }

  /**
   * Lists the projects one user is a member of (the event-stream
   * membership provider of P9.08 now reads project memberships here).
   *
   * @param userId - Account id to look up.
   * @returns The user's project ids.
   */
  async projectsOf(userId: string): Promise<ReadonlySet<string>> {
    const memberships = await this.#store.listMembershipsForUser(userId);
    return new Set(memberships.map((membership) => membership.projectId));
  }

  /**
   * Requires one project role: admins pass, members pass at or above the
   * minimum ({@link roleAtLeast}), everyone else is refused with
   * `CR-E9642` naming the role that is needed.
   *
   * @param projectId - Project to check.
   * @param userId - Account id to check.
   * @param minimumRole - The least role that may act.
   * @param isAdmin - True for instance admins.
   * @throws {CutwrightError} `CR-E9640` for an unknown project, `CR-E9642`
   *   when the role is missing or too low.
   */
  async requireProjectRole(
    projectId: string,
    userId: string,
    minimumRole: ProjectRole,
    isAdmin = false,
  ): Promise<void> {
    await this.requireProject(projectId);
    if (isAdmin) {
      return;
    }
    const role = await this.roleOf(projectId, userId);
    if (role === undefined || !roleAtLeast(role, minimumRole)) {
      throw new CutwrightError(
        finding(PROJECT_ROLE_CODE, {
          message:
            role === undefined
              ? `User ${userId} is not a member of this project, so ${minimumRole} rights do not apply.`
              : `User ${userId} is a ${role} in this project; ${minimumRole} or above is needed.`,
          hint: 'Ask a project owner to add or raise this member, then retry.',
          data: { projectId, userId, minimumRole, role: role ?? null },
        }),
      );
    }
  }

  /**
   * Adds one member to a project, or changes their role when they are
   * already a member (one membership row per user per project). Only a
   * project owner (or an admin) may manage members (factory section 4a).
   *
   * @param projectId - Project to add the member to.
   * @param actorUserId - Account id of the caller.
   * @param actorIsAdmin - True when the caller is an instance admin.
   * @param targetUserId - Account id being added or re-roled.
   * @param role - The role to grant.
   * @returns The stored membership.
   * @throws {CutwrightError} `CR-E9640` for an unknown project, `CR-E9642`
   *   when the caller is not an owner.
   */
  async addMember(
    projectId: string,
    actorUserId: string,
    actorIsAdmin: boolean,
    targetUserId: string,
    role: ProjectRole,
  ): Promise<ProjectMemberRecord> {
    await this.requireProjectRole(projectId, actorUserId, 'owner', actorIsAdmin);
    if (targetUserId.trim() === '') {
      this.#invalid(
        'A member needs a user id.',
        'Pass the account id of the person to add to the project.',
        { projectId },
      );
    }
    return this.#store.saveMember({ projectId, userId: targetUserId, role });
  }

  /**
   * Sets one project's scheduling priority. Owner-only: priority decides
   * who claims first in every pool, so it is a project setting, not a
   * per-job preference (factory section 4a).
   *
   * @param projectId - Project to update.
   * @param actorUserId - Account id of the caller.
   * @param actorIsAdmin - True when the caller is an instance admin.
   * @param priority - The new priority.
   * @returns The updated project record.
   * @throws {CutwrightError} `CR-E9642` when the caller is not an owner.
   */
  async setPriority(
    projectId: string,
    actorUserId: string,
    actorIsAdmin: boolean,
    priority: ProjectPriority,
  ): Promise<ProjectRecord> {
    await this.requireProjectRole(projectId, actorUserId, 'owner', actorIsAdmin);
    const project = await this.requireProject(projectId);
    project.priority = priority;
    return this.#store.saveProject(project);
  }

  /**
   * Sets (or, with null, clears) one project's daily slot limit.
   * Owner-only, like every project setting.
   *
   * @param projectId - Project to update.
   * @param actorUserId - Account id of the caller.
   * @param actorIsAdmin - True when the caller is an instance admin.
   * @param dailySlotSeconds - New limit in slot-seconds, or null.
   * @returns The updated project record.
   * @throws {CutwrightError} `CR-E9641` for a non-positive limit,
   *   `CR-E9642` when the caller is not an owner.
   */
  async setDailySlotLimit(
    projectId: string,
    actorUserId: string,
    actorIsAdmin: boolean,
    dailySlotSeconds: number | null,
  ): Promise<ProjectRecord> {
    await this.requireProjectRole(projectId, actorUserId, 'owner', actorIsAdmin);
    if (
      dailySlotSeconds !== null &&
      (!Number.isInteger(dailySlotSeconds) || dailySlotSeconds <= 0)
    ) {
      this.#invalid(
        `Daily slot limit ${String(dailySlotSeconds)} cannot run a project.`,
        'Pass a positive whole number of slot-seconds per day, or null for no limit.',
        { projectId, dailySlotSeconds },
      );
    }
    const project = await this.requireProject(projectId);
    project.dailySlotSeconds = dailySlotSeconds;
    return this.#store.saveProject(project);
  }

  /**
   * Creates one edit in a project (intake registers the station line for
   * the same edit id when the first upload finishes, P9.07).
   *
   * @param input - Project, title, optional format and deadline.
   * @returns The created edit record.
   * @throws {CutwrightError} `CR-E9640` for an unknown project, `CR-E9641`
   *   for a blank title or duplicate id.
   */
  async createEdit(input: CreateProjectEditInput): Promise<ProjectEditRecord> {
    await this.requireProject(input.projectId);
    const title = input.title.trim();
    if (title === '') {
      this.#invalid('An edit needs a title.', 'Pass the edit title, such as Reel 16.', {
        projectId: input.projectId,
      });
    }
    const id = input.id ?? this.#idFactory();
    if ((await this.#store.getEdit(id)) !== undefined) {
      this.#invalid(
        `An edit with id ${id} already exists.`,
        'List the project edits instead of creating this id again.',
        { projectId: input.projectId, editId: id },
      );
    }
    const edit: ProjectEditRecord = {
      id,
      projectId: input.projectId,
      formatId: input.formatId ?? null,
      title,
      deadline: input.deadline ?? null,
      state: 'intake',
      createdBy: input.createdBy,
      createdAt: this.nowIso(),
    };
    return this.#store.saveEdit(edit);
  }

  /**
   * Lists one project's edits in creation order.
   *
   * @param projectId - Project whose edits to list.
   * @returns The edit records.
   * @throws {CutwrightError} `CR-E9640` when the project is unknown.
   */
  async listEditsForProject(projectId: string): Promise<ProjectEditRecord[]> {
    await this.requireProject(projectId);
    return this.#store.listEditsForProject(projectId);
  }

  /**
   * Lists the edits one user may see: edits of their projects (admins:
   * every edit), in creation order.
   *
   * @param userId - Account id to list for.
   * @param isAdmin - True for instance admins.
   * @returns The visible edit records.
   */
  async listEditsForUser(userId: string, isAdmin = false): Promise<ProjectEditRecord[]> {
    const all = await this.#store.listEdits();
    if (isAdmin) {
      return all;
    }
    const projectIds = await this.projectsOf(userId);
    return all.filter((edit) => projectIds.has(edit.projectId));
  }

  /**
   * Records slot-seconds one project used (a finished job's slot time).
   * The scheduler and worker accounting call this; tests seed a spent
   * project with it directly.
   *
   * @param projectId - Project that used the slots.
   * @param slotSeconds - Slot-seconds to add to today's (UTC) use.
   * @returns The new today total for the project.
   * @throws {CutwrightError} `CR-E9640` for an unknown project, `CR-E9641`
   *   for a negative amount.
   */
  async recordSlotUsage(projectId: string, slotSeconds: number): Promise<number> {
    await this.requireProject(projectId);
    if (!Number.isFinite(slotSeconds) || slotSeconds < 0) {
      this.#invalid(
        `Slot usage ${String(slotSeconds)} cannot be recorded.`,
        'Record a finite, non-negative number of slot-seconds.',
        { projectId, slotSeconds },
      );
    }
    return this.#store.addDailyUsage(projectId, utcDayKey(this.#now()), slotSeconds);
  }

  /**
   * Reads the slot-seconds one project used today (UTC).
   *
   * @param projectId - Project to read.
   * @returns Today's used slot-seconds.
   * @throws {CutwrightError} `CR-E9640` when the project is unknown.
   */
  async dailyUsageSeconds(projectId: string): Promise<number> {
    await this.requireProject(projectId);
    return this.#store.dailyUsageSeconds(projectId, utcDayKey(this.#now()));
  }

  /**
   * Reports one project's daily-limit standing today: the limit, what
   * was used, and the wait reason when the budget is spent.
   *
   * @param projectId - Project to read.
   * @returns The standing, with the reason line a UI shows verbatim.
   * @throws {CutwrightError} `CR-E9640` when the project is unknown.
   */
  async dailyLimitStatus(projectId: string): Promise<DailyLimitStatus> {
    const project = await this.requireProject(projectId);
    const usedSeconds = await this.#store.dailyUsageSeconds(projectId, utcDayKey(this.#now()));
    return {
      limitSeconds: project.dailySlotSeconds,
      usedSeconds,
      overLimit: isOverDailyLimit(project.dailySlotSeconds, usedSeconds),
      reason: dailyLimitWaitReason(project, usedSeconds),
    };
  }

  /**
   * Reads every project's daily slot limit and today's (UTC) usage for
   * the scheduler's claim predicate and Queue page. The scheduler's
   * daily-limit source calls this; the service uses the same clock day
   * key as {@link recordSlotUsage}.
   *
   * @param now - Instant whose UTC day bounds the usage window; defaults
   *   to the service clock.
   * @returns Limits and used slot-seconds by project id.
   */
  async dailyLimitSnapshot(now: Date = this.#now()): Promise<DailyLimitSnapshot> {
    const day = utcDayKey(now);
    const projects = await this.#store.listProjects();
    const limitsByProject = new Map<string, { name: string; dailySlotSeconds: number | null }>();
    const usedSlotSecondsByProject = new Map<string, number>();
    for (const project of projects) {
      limitsByProject.set(project.id, {
        name: project.name,
        dailySlotSeconds: project.dailySlotSeconds,
      });
      usedSlotSecondsByProject.set(
        project.id,
        await this.#store.dailyUsageSeconds(project.id, day),
      );
    }
    return { limitsByProject, usedSlotSecondsByProject };
  }

  /**
   * Assigns one station to one approver member of its project, or clears
   * the assignment with null (any approver may then take it). Only a
   * project owner (or an admin) assigns: the assignee is the one person
   * whose inbox the station waits in (factory section 4a).
   *
   * @param stationId - Station to assign.
   * @param assigneeUserId - Account id to assign, or null to clear.
   * @param actor - The caller assigning.
   * @returns The updated station record.
   * @throws {CutwrightError} `CR-E9620` for an unknown station, `CR-E9641`
   *   when the assignee cannot approve in the project or no station
   *   store is wired, `CR-E9642` when the caller is not an owner.
   */
  async assignStation(
    stationId: string,
    assigneeUserId: string | null,
    actor: ProjectActor,
  ): Promise<StationRecord> {
    const stationStore = this.#stationStore;
    if (stationStore === undefined) {
      this.#invalid(
        'Station assignment needs the station store.',
        'Wire the station store into the project service, then assign again.',
        { stationId },
      );
    }
    const station = await stationStore.getStation(stationId);
    if (station === undefined) {
      throw new CutwrightError(
        finding(STATION_NOT_FOUND_CODE, {
          message: `No station with id ${stationId} exists.`,
          hint: 'Run cutwright station status <edit> --server <url> to list the station ids of the edit.',
          data: { stationId },
        }),
      );
    }
    await this.requireProjectRole(station.projectId, actor.userId, 'owner', actor.isAdmin);
    if (assigneeUserId !== null) {
      const role = await this.roleOf(station.projectId, assigneeUserId);
      if (role === undefined || !roleAtLeast(role, 'approver')) {
        this.#invalid(
          `User ${assigneeUserId} cannot approve stations in this project, so the station cannot wait in their inbox.`,
          'Assign the station to a project approver or owner, or clear the assignment so any approver may take it.',
          { stationId, assigneeUserId, projectId: station.projectId },
        );
      }
    }
    station.assigneeId = assigneeUserId;
    return stationStore.saveStation(station);
  }
}
