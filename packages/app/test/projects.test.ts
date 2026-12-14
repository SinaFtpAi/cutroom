import { describe, expect, it } from 'vitest';

import type { ProjectDetail, ProjectSummary } from '../src/api/client.js';
import { translate } from '../src/i18n/messages.js';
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
} from '../src/projects/projects.js';

/**
 * Project rules (task P10.02): only an owner edits a project or its
 * members (`plan/factory.md` section 4a), projects list urgent first,
 * and a deadline in the past is overdue.
 */

const NOW_MS = Date.parse('2026-12-14T12:00:00.000Z');

/**
 * Builds one project summary.
 *
 * @param overrides - Fields to set on the summary.
 * @returns The project summary.
 */
function projectSummary(overrides: Partial<ProjectSummary>): ProjectSummary {
  return {
    id: 'project-1',
    name: 'Launch series',
    priority: 'normal',
    role: 'owner',
    memberCount: 3,
    ...overrides,
  };
}

describe('owner-only project editing', () => {
  it('allows only the owner to edit the project and its members', () => {
    expect(canEditProject('owner')).toBe(true);
    expect(canAddMembers('owner')).toBe(true);
    for (const role of ['approver', 'operator', 'viewer'] as const) {
      expect(canEditProject(role), role).toBe(false);
      expect(canAddMembers(role), role).toBe(false);
    }
  });
});

describe('sortProjectsByPriority', () => {
  it('lists urgent projects first, keeping the given order inside one priority', () => {
    const projects = [
      projectSummary({ id: 'low', priority: 'low' }),
      projectSummary({ id: 'urgent-a', priority: 'urgent' }),
      projectSummary({ id: 'normal', priority: 'normal' }),
      projectSummary({ id: 'urgent-b', priority: 'urgent' }),
    ];
    expect(sortProjectsByPriority(projects).map((project) => project.id)).toEqual([
      'urgent-a',
      'urgent-b',
      'normal',
      'low',
    ]);
    expect(projects.map((project) => project.id)).toEqual([
      'low',
      'urgent-a',
      'normal',
      'urgent-b',
    ]);
  });
});

describe('priority and role labels', () => {
  it('names every priority and role in both languages, with no dash characters', () => {
    for (const priority of ['urgent', 'high', 'normal', 'low'] as const) {
      const key = priorityLabelKey(priority);
      expect(translate('en', key)).not.toBe(key);
      expect(translate('fa', key)).not.toBe(key);
      expect(translate('fa', key)).not.toMatch(/[—–]/u);
    }
    for (const role of ['owner', 'approver', 'operator', 'viewer'] as const) {
      const key = roleLabelKey(role);
      expect(translate('en', key)).not.toBe(key);
      expect(translate('fa', key)).not.toBe(key);
    }
  });
});

describe('isDeadlineOverdue', () => {
  it('is overdue only for a readable deadline in the past', () => {
    expect(isDeadlineOverdue('2026-12-13T00:00:00.000Z', NOW_MS)).toBe(true);
    expect(isDeadlineOverdue('2026-12-15T00:00:00.000Z', NOW_MS)).toBe(false);
    expect(isDeadlineOverdue(null, NOW_MS)).toBe(false);
    expect(isDeadlineOverdue('not-a-date', NOW_MS)).toBe(false);
  });
});

describe('projectInputError', () => {
  it('requires a non-blank project name', () => {
    expect(projectInputError('  ')).toBe('projects.nameRequired');
    expect(projectInputError('')).toBe('projects.nameRequired');
    expect(projectInputError('Launch series')).toBeNull();
  });
});

describe('memberInputError', () => {
  it('requires a non-blank user ID for the add-member form', () => {
    expect(memberInputError('  ')).toBe('projects.memberRequired');
    expect(memberInputError('')).toBe('projects.memberRequired');
    expect(memberInputError('u-9')).toBeNull();
  });
});

describe('mergeProjectUpdate', () => {
  const loaded: ProjectDetail = {
    id: 'p-1',
    name: 'Reels',
    priority: 'normal',
    role: 'owner',
    memberCount: 4,
    members: [{ userId: 'u-1', name: 'Sara', role: 'owner' }],
    edits: [],
  };

  it('keeps the loaded role and member count when the reply omits them', () => {
    // The owner saving the project must stay the owner: a reply
    // without role must not demote them to viewer or zero members.
    const merged = mergeProjectUpdate(loaded, { id: 'p-1', name: 'Renamed', priority: 'urgent' });
    expect(merged).toEqual({ ...loaded, name: 'Renamed', priority: 'urgent' });
    expect(merged.role).toBe('owner');
    expect(merged.memberCount).toBe(4);
    expect(merged.members).toBe(loaded.members);
  });

  it('takes role and member count from the reply when it names them', () => {
    const merged = mergeProjectUpdate(loaded, {
      id: 'p-1',
      name: 'Renamed',
      priority: 'high',
      role: 'approver',
      memberCount: 5,
    });
    expect(merged.role).toBe('approver');
    expect(merged.memberCount).toBe(5);
    expect(merged.name).toBe('Renamed');
    expect(merged.priority).toBe('high');
  });
});
