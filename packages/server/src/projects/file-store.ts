import { z } from 'zod';

import { ProjectPrioritySchema, ProjectRoleSchema } from '@cutwright/schema';

import { JsonFileStore, upsertBy } from '../local/json-file.js';
import type {
  ProjectEditRecord,
  ProjectMemberRecord,
  ProjectRecord,
  ProjectStore,
} from './store.js';

/** Serialized project row schema. */
const ProjectRecordSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  workspaceId: z.string().min(1),
  priority: ProjectPrioritySchema,
  dailySlotSeconds: z.number().int().positive().nullable(),
  createdBy: z.string().min(1),
  createdAt: z.string().min(1),
  archivedAt: z.string().min(1).nullable(),
});

/** Serialized project membership schema. */
const ProjectMemberRecordSchema = z.strictObject({
  projectId: z.string().min(1),
  userId: z.string().min(1),
  role: ProjectRoleSchema,
});

/** Serialized project edit schema. */
const ProjectEditRecordSchema = z.strictObject({
  id: z.string().min(1),
  projectId: z.string().min(1),
  formatId: z.string().min(1).nullable(),
  title: z.string(),
  deadline: z.string().min(1).nullable(),
  state: z.enum(['intake', 'in-line', 'done', 'archived']),
  createdBy: z.string().min(1),
  createdAt: z.string().min(1),
});

/** One UTC day's slot usage for a project. */
const DailyUsageRecordSchema = z.strictObject({
  projectId: z.string().min(1),
  day: z.string().min(1),
  slotSeconds: z.number().nonnegative(),
});

/** Complete on-disk project store state. */
interface ProjectFileState {
  projects: ProjectRecord[];
  members: ProjectMemberRecord[];
  edits: ProjectEditRecord[];
  dailyUsage: z.output<typeof DailyUsageRecordSchema>[];
}

/** Boundary schema validating every collection in the project file. */
const ProjectFileStateSchema = z.strictObject({
  projects: z.array(ProjectRecordSchema),
  members: z.array(ProjectMemberRecordSchema),
  edits: z.array(ProjectEditRecordSchema),
  dailyUsage: z.array(DailyUsageRecordSchema),
}) as unknown as z.ZodType<ProjectFileState>;

/**
 * Empty project-store state a missing file reads as.
 *
 * @returns Fresh empty collections.
 */
function emptyProjectState(): ProjectFileState {
  return { projects: [], members: [], edits: [], dailyUsage: [] };
}

/**
 * JSON-file {@link ProjectStore} for local mode: projects, members,
 * edits and daily slot usage persist under `.cutwright/local/` across a
 * restart with no database, using the same service code as server mode.
 */
export class FileProjectStore implements ProjectStore {
  /** Validated whole-file state behind the queue. */
  readonly #file: JsonFileStore<ProjectFileState>;

  /**
   * @param filePath - JSON file to read and rewrite.
   */
  constructor(filePath: string) {
    this.#file = new JsonFileStore({
      filePath,
      schema: ProjectFileStateSchema,
      empty: emptyProjectState,
    });
  }

  /** Stores one project (create or update). */
  saveProject(record: ProjectRecord): Promise<ProjectRecord> {
    return this.#file.update((state) => {
      upsertBy(state.projects, record, (existing, incoming) => existing.id === incoming.id);
      return structuredClone(record);
    });
  }

  /** Finds one project by id. */
  getProject(projectId: string): Promise<ProjectRecord | undefined> {
    return this.#file.read((state) => {
      const found = state.projects.find((project) => project.id === projectId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists every stored project in creation order. */
  listProjects(): Promise<ProjectRecord[]> {
    return this.#file.read((state) => state.projects.map((project) => structuredClone(project)));
  }

  /** Stores one membership, replacing any earlier role for that user. */
  saveMember(record: ProjectMemberRecord): Promise<ProjectMemberRecord> {
    return this.#file.update((state) => {
      upsertBy(
        state.members,
        record,
        (existing, incoming) =>
          existing.projectId === incoming.projectId && existing.userId === incoming.userId,
      );
      return structuredClone(record);
    });
  }

  /** Finds one membership by project and user. */
  getMember(projectId: string, userId: string): Promise<ProjectMemberRecord | undefined> {
    return this.#file.read((state) => {
      const found = state.members.find(
        (member) => member.projectId === projectId && member.userId === userId,
      );
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists one project's members. */
  listMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    return this.#file.read((state) =>
      state.members
        .filter((member) => member.projectId === projectId)
        .map((member) => structuredClone(member)),
    );
  }

  /** Lists one user's memberships across projects. */
  listMembershipsForUser(userId: string): Promise<ProjectMemberRecord[]> {
    return this.#file.read((state) =>
      state.members
        .filter((member) => member.userId === userId)
        .map((member) => structuredClone(member)),
    );
  }

  /** Stores one project edit (create or update). */
  saveEdit(record: ProjectEditRecord): Promise<ProjectEditRecord> {
    return this.#file.update((state) => {
      upsertBy(state.edits, record, (existing, incoming) => existing.id === incoming.id);
      return structuredClone(record);
    });
  }

  /** Finds one project edit by id. */
  getEdit(editId: string): Promise<ProjectEditRecord | undefined> {
    return this.#file.read((state) => {
      const found = state.edits.find((edit) => edit.id === editId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists every stored project edit in creation order. */
  listEdits(): Promise<ProjectEditRecord[]> {
    return this.#file.read((state) => state.edits.map((edit) => structuredClone(edit)));
  }

  /** Lists one project's edits in creation order. */
  listEditsForProject(projectId: string): Promise<ProjectEditRecord[]> {
    return this.#file.read((state) =>
      state.edits
        .filter((edit) => edit.projectId === projectId)
        .map((edit) => structuredClone(edit)),
    );
  }

  /** Reads the slot-seconds one project used on one UTC day. */
  dailyUsageSeconds(projectId: string, day: string): Promise<number> {
    return this.#file.read((state) => {
      const found = state.dailyUsage.find(
        (usage) => usage.projectId === projectId && usage.day === day,
      );
      return found?.slotSeconds ?? 0;
    });
  }

  /** Adds slot-seconds to one project's use on one UTC day. */
  addDailyUsage(projectId: string, day: string, slotSeconds: number): Promise<number> {
    return this.#file.update((state) => {
      const found = state.dailyUsage.find(
        (usage) => usage.projectId === projectId && usage.day === day,
      );
      if (found === undefined) {
        state.dailyUsage.push({ projectId, day, slotSeconds });
        return slotSeconds;
      }
      found.slotSeconds += slotSeconds;
      return found.slotSeconds;
    });
  }
}
