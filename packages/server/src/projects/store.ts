import type { ProjectPriority, ProjectRole } from '@cutwright/schema';

/**
 * One project (`projects`, section 11): it groups edits (a series, a
 * campaign, a channel) with an owner, members, a scheduling priority and
 * an optional per-day slot-seconds limit the scheduler honours (P9.11).
 */
export interface ProjectRecord {
  /** Stable project id (UUID). */
  id: string;
  /** Human name shown in the app and the CLI. */
  name: string;
  /** Owning workspace id (section 11 `projects.workspace_id`). */
  workspaceId: string;
  /** Scheduling priority; urgent projects claim first (section 13). */
  priority: ProjectPriority;
  /** Slot-seconds this project may use per UTC day, or null for no limit. */
  dailySlotSeconds: number | null;
  /** Account id that created the project (its first owner member). */
  createdBy: string;
  /** When the project was created (ISO 8601). */
  createdAt: string;
  /** When the project was archived, or null while it is live. */
  archivedAt: string | null;
}

/**
 * One project membership (`project_members`, section 11): a person's
 * role in one project, from `owner` (settings, members) through
 * `approver` (approves stations) and `operator` (uploads, notes, direct
 * changes) to `viewer`.
 */
export interface ProjectMemberRecord {
  /** Owning project id. */
  projectId: string;
  /** Member account id. */
  userId: string;
  /** The member's role in this project. */
  role: ProjectRole;
}

/**
 * One edit as the projects layer knows it (`edits`, section 11): the
 * project it belongs to, its optional format, title, deadline and line
 * state. The station line keeps its own view of the same edit (P9.09);
 * intake registers both when an edit enters the line.
 */
export interface ProjectEditRecord {
  /** Stable edit id (UUID); shared with the station line's edit id. */
  id: string;
  /** Owning project id; every edit belongs to exactly one project. */
  projectId: string;
  /** Format id, or null until a format is chosen. */
  formatId: string | null;
  /** Human title of the edit. */
  title: string;
  /** Deadline (ISO 8601), or null when the edit has none. */
  deadline: string | null;
  /** Line state of the edit (section 11 `edits.state`). */
  state: 'intake' | 'in-line' | 'done' | 'archived';
  /** Account id that created the edit. */
  createdBy: string;
  /** When the edit was created (ISO 8601). */
  createdAt: string;
}

/**
 * The persistence the project service needs. The PostgreSQL tables of
 * section 11 (`projects`, `project_members`, `edits`) replace the
 * in-memory indexes when the `packages/db` queries land, exactly as the
 * account, upload and station stores did; the service logic above this
 * interface does not change.
 */
export interface ProjectStore {
  /** Stores one project (create or update). */
  saveProject(record: ProjectRecord): Promise<ProjectRecord>;
  /** Finds one project by id. */
  getProject(projectId: string): Promise<ProjectRecord | undefined>;
  /** Lists every stored project in creation order. */
  listProjects(): Promise<ProjectRecord[]>;
  /** Stores one membership (create or role change). */
  saveMember(record: ProjectMemberRecord): Promise<ProjectMemberRecord>;
  /** Finds one membership by project and user. */
  getMember(projectId: string, userId: string): Promise<ProjectMemberRecord | undefined>;
  /** Lists one project's members. */
  listMembers(projectId: string): Promise<ProjectMemberRecord[]>;
  /** Lists one user's memberships across projects. */
  listMembershipsForUser(userId: string): Promise<ProjectMemberRecord[]>;
  /** Stores one project edit (create or update). */
  saveEdit(record: ProjectEditRecord): Promise<ProjectEditRecord>;
  /** Finds one project edit by id. */
  getEdit(editId: string): Promise<ProjectEditRecord | undefined>;
  /** Lists every stored project edit in creation order. */
  listEdits(): Promise<ProjectEditRecord[]>;
  /** Lists one project's edits in creation order. */
  listEditsForProject(projectId: string): Promise<ProjectEditRecord[]>;
  /** Reads the slot-seconds one project used on one UTC day. */
  dailyUsageSeconds(projectId: string, day: string): Promise<number>;
  /** Adds slot-seconds to one project's use on one UTC day. */
  addDailyUsage(projectId: string, day: string, slotSeconds: number): Promise<number>;
}

/**
 * Deep-copies one stored value so callers can never mutate the store's
 * records.
 *
 * @param value - The value to copy.
 * @returns The copy.
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Process-local project store for tests and the dev server: records die
 * with the process, like the account, upload and station stores.
 */
export class InMemoryProjectStore implements ProjectStore {
  /** Projects by id, in creation order. */
  readonly #projects = new Map<string, ProjectRecord>();
  /** Memberships by project id, then user id. */
  readonly #members = new Map<string, Map<string, ProjectMemberRecord>>();
  /** Project edits by id, in creation order. */
  readonly #edits = new Map<string, ProjectEditRecord>();
  /** Daily slot usage by project id, then UTC day (`YYYY-MM-DD`). */
  readonly #dailyUsage = new Map<string, Map<string, number>>();

  /** Stores one project. */
  saveProject(record: ProjectRecord): Promise<ProjectRecord> {
    this.#projects.set(record.id, clone(record));
    return Promise.resolve(clone(record));
  }

  /** Finds one project by id. */
  getProject(projectId: string): Promise<ProjectRecord | undefined> {
    const found = this.#projects.get(projectId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists every stored project in creation order. */
  listProjects(): Promise<ProjectRecord[]> {
    return Promise.resolve(clone([...this.#projects.values()]));
  }

  /** Stores one membership, replacing any earlier role for that user. */
  saveMember(record: ProjectMemberRecord): Promise<ProjectMemberRecord> {
    const members = this.#members.get(record.projectId) ?? new Map<string, ProjectMemberRecord>();
    members.set(record.userId, clone(record));
    this.#members.set(record.projectId, members);
    return Promise.resolve(clone(record));
  }

  /** Finds one membership by project and user. */
  getMember(projectId: string, userId: string): Promise<ProjectMemberRecord | undefined> {
    const found = this.#members.get(projectId)?.get(userId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists one project's members. */
  listMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    return Promise.resolve(clone([...(this.#members.get(projectId)?.values() ?? [])]));
  }

  /** Lists one user's memberships across projects. */
  listMembershipsForUser(userId: string): Promise<ProjectMemberRecord[]> {
    const found: ProjectMemberRecord[] = [];
    for (const members of this.#members.values()) {
      const membership = members.get(userId);
      if (membership !== undefined) {
        found.push(clone(membership));
      }
    }
    return Promise.resolve(found);
  }

  /** Stores one project edit. */
  saveEdit(record: ProjectEditRecord): Promise<ProjectEditRecord> {
    this.#edits.set(record.id, clone(record));
    return Promise.resolve(clone(record));
  }

  /** Finds one project edit by id. */
  getEdit(editId: string): Promise<ProjectEditRecord | undefined> {
    const found = this.#edits.get(editId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists every stored project edit in creation order. */
  listEdits(): Promise<ProjectEditRecord[]> {
    return Promise.resolve(clone([...this.#edits.values()]));
  }

  /** Lists one project's edits in creation order. */
  listEditsForProject(projectId: string): Promise<ProjectEditRecord[]> {
    const edits = [...this.#edits.values()].filter((edit) => edit.projectId === projectId);
    return Promise.resolve(clone(edits));
  }

  /** Reads the slot-seconds one project used on one UTC day. */
  dailyUsageSeconds(projectId: string, day: string): Promise<number> {
    return Promise.resolve(this.#dailyUsage.get(projectId)?.get(day) ?? 0);
  }

  /** Adds slot-seconds to one project's use on one UTC day. */
  addDailyUsage(projectId: string, day: string, slotSeconds: number): Promise<number> {
    const days = this.#dailyUsage.get(projectId) ?? new Map<string, number>();
    const total = (days.get(day) ?? 0) + slotSeconds;
    days.set(day, total);
    this.#dailyUsage.set(projectId, days);
    return Promise.resolve(total);
  }
}
