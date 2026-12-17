import { z } from 'zod';

/**
 * A person's role in one project (`plan/factory.md` section 4a,
 * `project_members.role` in `plan/architecture.md` section 11), from most
 * to least power: `owner` (settings, members, format changes), `approver`
 * (approves stations), `operator` (uploads, notes, direct changes, cannot
 * approve) and `viewer`.
 */
export const PROJECT_ROLES = ['owner', 'approver', 'operator', 'viewer'] as const;

/**
 * zod schema for one project role.
 */
export const ProjectRoleSchema = z.enum(PROJECT_ROLES).describe('A role in one project.');

/**
 * Inferred project role union.
 */
export type ProjectRole = z.infer<typeof ProjectRoleSchema>;

/**
 * A project's scheduling priority (`projects.priority`), most urgent
 * first. The job queue stores it as a number so `ORDER BY priority DESC`
 * sorts correctly; see `PROJECT_PRIORITY_RANK` in `@cutwright/db`.
 */
export const PROJECT_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;

/**
 * zod schema for one project priority.
 */
export const ProjectPrioritySchema = z
  .enum(PROJECT_PRIORITIES)
  .describe('How urgent the project is.');

/**
 * Inferred project priority union.
 */
export type ProjectPriority = z.infer<typeof ProjectPrioritySchema>;
