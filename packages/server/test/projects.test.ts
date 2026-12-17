import { describe, expect, it } from 'vitest';

import { CutwrightError } from '@cutwright/core';

import {
  InMemoryProjectStore,
  InMemoryStationStore,
  ProjectService,
  StationService,
  dailyLimitWaitReason,
  isOverDailyLimit,
  selectNextQueuedJob,
  utcDayKey,
} from '../src/index.js';
import type { ProjectServiceOptions } from '../src/index.js';

/** Mutable clock reading shared by one test's services. */
interface TestClock {
  now: Date;
}

/**
 * Builds a project service on a fixed, advanceable clock.
 *
 * @param clock - The mutable clock to read.
 * @returns The project service.
 */
function makeProjects(clock: TestClock): ProjectService {
  const options: ProjectServiceOptions = {
    store: new InMemoryProjectStore(),
    now: () => clock.now,
  };
  return new ProjectService(options);
}

/**
 * Extracts the finding code of a rejected promise, failing otherwise.
 *
 * @param promise - The promise expected to reject with a finding.
 * @returns The finding code.
 */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the promise to reject');
}

describe('projects, members and roles (P9.11)', () => {
  it('creates a project with the creator as owner, priority and daily limit', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const projects = makeProjects(clock);

    const project = await projects.createProject({
      name: 'Launch series',
      priority: 'high',
      dailySlotSeconds: 3600,
      createdBy: 'user-owner',
    });

    expect(project.priority).toBe('high');
    expect(project.dailySlotSeconds).toBe(3600);
    expect(project.archivedAt).toBeNull();
    expect(await projects.roleOf(project.id, 'user-owner')).toBe('owner');
    expect((await projects.listProjectsForUser('user-owner')).map((row) => row.id)).toEqual([
      project.id,
    ]);
    expect(await projects.listProjectsForUser('user-stranger')).toEqual([]);
  });

  it('refuses a blank name and a non-positive daily limit', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const projects = makeProjects(clock);

    expect(await codeOf(projects.createProject({ name: '  ', createdBy: 'user-owner' }))).toBe(
      'CR-E9641',
    );
    expect(
      await codeOf(
        projects.createProject({
          name: 'Bad limit',
          dailySlotSeconds: 0,
          createdBy: 'user-owner',
        }),
      ),
    ).toBe('CR-E9641');
    expect(await codeOf(projects.requireProject('missing-project'))).toBe('CR-E9640');
  });

  it('lets only the project owner add members, and reads roles back', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const projects = makeProjects(clock);
    const project = await projects.createProject({
      name: 'Series',
      createdBy: 'user-owner',
    });
    await projects.addMember(project.id, 'user-owner', false, 'user-approver', 'approver');

    // A non-owner member cannot add more members (role limit, factory 4a).
    expect(
      await codeOf(
        projects.addMember(project.id, 'user-approver', false, 'user-operator', 'operator'),
      ),
    ).toBe('CR-E9642');
    // An admin may add members even without a project role.
    await projects.addMember(project.id, 'user-admin', true, 'user-operator', 'operator');

    expect(await projects.roleOf(project.id, 'user-approver')).toBe('approver');
    expect(await projects.roleOf(project.id, 'user-operator')).toBe('operator');
    const members = await projects.listMembers(project.id);
    expect(members.map((member) => member.userId).sort()).toEqual([
      'user-approver',
      'user-operator',
      'user-owner',
    ]);
    expect(members.find((member) => member.userId === 'user-operator')?.role).toBe('operator');

    // Re-adding a member changes the role instead of duplicating the row.
    await projects.addMember(project.id, 'user-owner', false, 'user-operator', 'viewer');
    expect(await projects.roleOf(project.id, 'user-operator')).toBe('viewer');
    expect(
      (await projects.listMembers(project.id)).filter(
        (member) => member.userId === 'user-operator',
      ),
    ).toHaveLength(1);
  });

  it('requires the minimum project role and names the missing one', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const projects = makeProjects(clock);
    const project = await projects.createProject({ name: 'Series', createdBy: 'user-owner' });
    await projects.addMember(project.id, 'user-owner', false, 'user-editor', 'operator');

    await projects.requireProjectRole(project.id, 'user-editor', 'operator');
    expect(await codeOf(projects.requireProjectRole(project.id, 'user-editor', 'approver'))).toBe(
      'CR-E9642',
    );
    expect(await codeOf(projects.requireProjectRole(project.id, 'user-stranger', 'viewer'))).toBe(
      'CR-E9642',
    );
  });

  it('creates edits in a project with a deadline, and refuses other projects', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const projects = makeProjects(clock);
    const project = await projects.createProject({ name: 'Series', createdBy: 'user-owner' });

    const edit = await projects.createEdit({
      projectId: project.id,
      title: 'Reel 16',
      deadline: '2026-12-20T18:00:00.000Z',
      createdBy: 'user-owner',
    });
    expect(edit.state).toBe('intake');
    expect(edit.deadline).toBe('2026-12-20T18:00:00.000Z');
    expect((await projects.listEditsForProject(project.id)).map((row) => row.id)).toEqual([
      edit.id,
    ]);
    expect(
      await codeOf(
        projects.createEdit({
          projectId: 'missing-project',
          title: 'Orphan',
          createdBy: 'user-owner',
        }),
      ),
    ).toBe('CR-E9640');
    expect(await codeOf(projects.requireEdit('missing-edit'))).toBe('CR-E9643');
  });

  it('lets the owner set priority and the daily slot limit', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const projects = makeProjects(clock);
    const project = await projects.createProject({ name: 'Series', createdBy: 'user-owner' });

    const updated = await projects.setDailySlotLimit(project.id, 'user-owner', false, 7200);
    expect(updated.dailySlotSeconds).toBe(7200);
    const prioritised = await projects.setPriority(project.id, 'user-owner', false, 'urgent');
    expect(prioritised.priority).toBe('urgent');
    expect(await codeOf(projects.setDailySlotLimit(project.id, 'user-editor', false, 60))).toBe(
      'CR-E9642',
    );
  });
});

describe('station assignment (P9.11)', () => {
  it('assigns a station to an approver member and clears it', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const stationStore = new InMemoryStationStore();
    const stations = new StationService({
      store: stationStore,
      now: () => clock.now,
    });
    const projects = new ProjectService({
      store: new InMemoryProjectStore(),
      now: () => clock.now,
      stationStore,
    });
    const project = await projects.createProject({ name: 'Series', createdBy: 'user-owner' });
    await projects.addMember(project.id, 'user-owner', false, 'user-approver', 'approver');
    await projects.addMember(project.id, 'user-owner', false, 'user-editor', 'operator');
    const created = await stations.createEditStations({
      editId: 'edit-1',
      projectId: project.id,
      title: 'Reel 16',
      kind: 'story',
      spec: { version: 1, kind: 'story', title: 'Reel 16' },
      authorId: 'user-owner',
    });
    const script = created[0];
    if (script === undefined) {
      throw new Error('seeded edit has no first station');
    }

    const assigned = await projects.assignStation(script.id, 'user-approver', {
      userId: 'user-owner',
      isAdmin: false,
    });
    expect(assigned.assigneeId).toBe('user-approver');
    expect((await stations.getStation(script.id)).assigneeId).toBe('user-approver');

    // An operator cannot take an approval assignment; a stranger neither.
    expect(
      await codeOf(
        projects.assignStation(script.id, 'user-editor', {
          userId: 'user-owner',
          isAdmin: false,
        }),
      ),
    ).toBe('CR-E9641');
    expect(
      await codeOf(
        projects.assignStation(script.id, 'user-approver', {
          userId: 'user-editor',
          isAdmin: false,
        }),
      ),
    ).toBe('CR-E9642');
    expect(
      await codeOf(
        projects.assignStation('missing-station', 'user-approver', {
          userId: 'user-owner',
          isAdmin: false,
        }),
      ),
    ).toBe('CR-E9620');

    const cleared = await projects.assignStation(script.id, null, {
      userId: 'user-owner',
      isAdmin: false,
    });
    expect(cleared.assigneeId).toBeNull();
  });
});

describe('per-project daily slot limit (P9.11)', () => {
  it('tracks today usage per project and resets with the UTC day', async () => {
    const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
    const projects = makeProjects(clock);
    const project = await projects.createProject({
      name: 'Series',
      dailySlotSeconds: 3600,
      createdBy: 'user-owner',
    });

    expect(utcDayKey(clock.now)).toBe('2026-12-14');
    await projects.recordSlotUsage(project.id, 3000);
    expect(await projects.dailyUsageSeconds(project.id)).toBe(3000);
    expect(isOverDailyLimit(3600, 3000)).toBe(false);
    expect(dailyLimitWaitReason(project, 3000)).toBeNull();

    await projects.recordSlotUsage(project.id, 900);
    const status = await projects.dailyLimitStatus(project.id);
    expect(status.usedSeconds).toBe(3900);
    expect(status.overLimit).toBe(true);
    expect(status.reason).toContain('daily limit');
    expect(status.reason).toContain('Series');

    // The next UTC day starts with a clean budget.
    clock.now = new Date('2026-12-15T00:30:00.000Z');
    expect(await projects.dailyUsageSeconds(project.id)).toBe(0);
    expect((await projects.dailyLimitStatus(project.id)).overLimit).toBe(false);
  });

  it('claims another project job while the over-limit project waits with a reason', () => {
    const now = new Date('2026-12-14T09:00:00.000Z');
    const jobs = [
      {
        id: 'job-over',
        pool: 'render' as const,
        kind: 'render-layer',
        state: 'queued' as const,
        background: false,
        priority: 3,
        deadline: null,
        projectId: 'project-over',
        notBefore: now,
        createdAt: now,
      },
      {
        id: 'job-other',
        pool: 'render' as const,
        kind: 'render-layer',
        state: 'queued' as const,
        background: false,
        priority: 0,
        deadline: null,
        projectId: 'project-other',
        notBefore: now,
        createdAt: now,
      },
    ];
    const limitsByProject = new Map([
      ['project-over', { name: 'Over project', dailySlotSeconds: 600 }],
      ['project-other', { name: 'Other project', dailySlotSeconds: 3600 }],
    ]);
    const usedSlotSecondsByProject = new Map([
      ['project-over', 900],
      ['project-other', 10],
    ]);
    const result = selectNextQueuedJob(jobs, {
      pool: 'render',
      now,
      dailyLimitWaitReason: (job) => {
        const limit = job.projectId === null ? undefined : limitsByProject.get(job.projectId);
        if (limit === undefined) {
          return null;
        }
        const used =
          job.projectId === null ? 0 : (usedSlotSecondsByProject.get(job.projectId) ?? 0);
        return dailyLimitWaitReason(limit, used);
      },
    });

    // The urgent job of the spent project waits; the low-priority other job runs.
    expect(result.job?.id).toBe('job-other');
    expect(result.waiting).toHaveLength(1);
    expect(result.waiting[0]?.jobId).toBe('job-over');
    expect(result.waiting[0]?.reason).toContain('daily limit');
    expect(result.waiting[0]?.reason).toContain('Over project');

    // Without the limit the urgent job claims first, as the frozen order says.
    const unlimited = selectNextQueuedJob(jobs, { pool: 'render', now });
    expect(unlimited.job?.id).toBe('job-over');
    expect(unlimited.waiting).toEqual([]);
  });
});
