import type { ProjectPriority, ProjectRole } from '@cutwright/schema';

import type { ProjectSummary, ProjectUpdateResult } from '../api/client.js';
import type { MessageKey } from '../i18n/messages.js';
import { priorityRank } from '../inbox/inbox.js';

/**
 * Project rules for the app (task P10.02, `plan/factory.md` section
 * 4a): only a project owner edits the project or its members, and
 * the project list reads urgent first. The server enforces the same
 * roles; these helpers only decide what the page enables and says.
 */

/**
 * Whether a role may edit a project itself (name, priority).
 *
 * @param role - The signed-in user's role in the project.
 * @returns True only for the owner.
 */
export function canEditProject(role: ProjectRole): boolean {
  return role === 'owner';
}

/**
 * Whether a role may add or change project members.
 *
 * @param role - The signed-in user's role in the project.
 * @returns True only for the owner.
 */
export function canAddMembers(role: ProjectRole): boolean {
  return role === 'owner';
}

/**
 * Orders projects by priority, urgent first, keeping the given order
 * inside one priority (the sort is stable). The input is not mutated.
 *
 * @param projects - The projects to order.
 * @returns A new ordered array.
 */
export function sortProjectsByPriority(projects: readonly ProjectSummary[]): ProjectSummary[] {
  return [...projects].sort(
    (first, second) => priorityRank(second.priority) - priorityRank(first.priority),
  );
}

/**
 * The message key naming one priority.
 *
 * @param priority - The project priority.
 * @returns Its catalogue key.
 */
export function priorityLabelKey(priority: ProjectPriority): MessageKey {
  switch (priority) {
    case 'urgent':
      return 'projects.priorityUrgent';
    case 'high':
      return 'projects.priorityHigh';
    case 'normal':
      return 'projects.priorityNormal';
    case 'low':
      return 'projects.priorityLow';
  }
}

/**
 * The message key naming one project role.
 *
 * @param role - The project role.
 * @returns Its catalogue key.
 */
export function roleLabelKey(role: ProjectRole): MessageKey {
  switch (role) {
    case 'owner':
      return 'projects.roleOwner';
    case 'approver':
      return 'projects.roleApprover';
    case 'operator':
      return 'projects.roleOperator';
    case 'viewer':
      return 'projects.roleViewer';
  }
}

/**
 * Whether a deadline has passed. No deadline, or one that does not
 * parse, is never overdue.
 *
 * @param deadline - An ISO 8601 deadline, or null.
 * @param nowMs - The current time in milliseconds.
 * @returns True when the deadline is readable and in the past.
 */
export function isDeadlineOverdue(deadline: string | null, nowMs: number): boolean {
  if (deadline === null) {
    return false;
  }
  const deadlineMs = Date.parse(deadline);
  return !Number.isNaN(deadlineMs) && deadlineMs < nowMs;
}

/**
 * The message key for the first problem with a project name a person
 * typed, or null when the name can be sent.
 *
 * @param name - The typed project name.
 * @returns The problem key, or null.
 */
export function projectInputError(name: string): MessageKey | null {
  return name.trim() === '' ? 'projects.nameRequired' : null;
}

/**
 * The message key for the first problem with a member a person
 * typed, or null when the member can be sent.
 *
 * @param userId - The typed user ID to add.
 * @returns The problem key, or null.
 */
export function memberInputError(userId: string): MessageKey | null {
  return userId.trim() === '' ? 'projects.memberRequired' : null;
}

/**
 * The project to show after a save: the loaded project with the
 * saved fields (name, priority) from the PATCH reply, keeping the
 * loaded `role` and `memberCount` unless the reply names them. The
 * id never changes. Any other loaded fields (members, edits on the
 * project page) are kept as they are.
 *
 * @param loaded - The project the page shows.
 * @param updated - The PATCH reply.
 * @returns The merged project.
 */
export function mergeProjectUpdate<Project extends ProjectSummary>(
  loaded: Project,
  updated: ProjectUpdateResult,
): Project {
  return {
    ...loaded,
    name: updated.name,
    priority: updated.priority,
    role: updated.role ?? loaded.role,
    memberCount: updated.memberCount ?? loaded.memberCount,
  };
}
