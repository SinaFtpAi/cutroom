import { describe, expect, it } from 'vitest';

import {
  HOLD_IDLE_TIMEOUT_SECONDS,
  InMemoryProjectStore,
  InMemoryStationStore,
  InboxService,
  ProjectService,
  StationService,
} from '../src/index.js';
import type { AppNotification, DeadlineCheckJob, NotifyInput } from '../src/index.js';

/** Mutable clock reading shared by one test's services. */
interface TestClock {
  now: Date;
}

/** One seeded factory: services plus the clock that drives them. */
interface SeededFactory {
  clock: TestClock;
  projects: ProjectService;
  stations: StationService;
  inbox: InboxService;
  notifications: AppNotification[];
}

/** Builds one empty factory on one clock. */
function makeFactory(): SeededFactory {
  const clock: TestClock = { now: new Date('2026-12-14T09:00:00.000Z') };
  const stationStore = new InMemoryStationStore();
  const stations = new StationService({ store: stationStore, now: () => clock.now });
  const projects = new ProjectService({
    store: new InMemoryProjectStore(),
    now: () => clock.now,
    stationStore,
  });
  const notifications: AppNotification[] = [];
  const inbox = new InboxService({
    projects,
    stations,
    now: () => clock.now,
    notifications: {
      notify: (input: NotifyInput) => {
        const stored: AppNotification = {
          id: `note-${String(notifications.length + 1)}`,
          userId: input.userId,
          kind: input.kind,
          ref: input.ref ?? null,
          text: input.text,
          readAt: null,
          createdAt: clock.now.toISOString(),
        };
        notifications.push(stored);
        return Promise.resolve({ ...stored });
      },
      listForUser: (userId: string) =>
        Promise.resolve(
          notifications.filter((note) => note.userId === userId).map((note) => ({ ...note })),
        ),
    },
  });
  return { clock, projects, stations, inbox, notifications };
}

/**
 * Seeds one edit in both registries (the project edit intake records and
 * the station line it enters) and drafts its first station.
 *
 * @param factory - The seeded factory to extend.
 * @param projectId - Owning project id.
 * @param editId - Stable edit id (the same in both registries).
 * @param title - Human title.
 * @param deadline - Edit deadline ISO stamp, when the edit has one.
 */
async function seedDraftedEdit(
  factory: SeededFactory,
  projectId: string,
  editId: string,
  title: string,
  deadline?: string,
): Promise<string> {
  await factory.projects.createEdit({
    id: editId,
    projectId,
    title,
    ...(deadline !== undefined ? { deadline } : {}),
    createdBy: 'user-owner',
  });
  const created = await factory.stations.createEditStations({
    editId,
    projectId,
    title,
    kind: 'story',
    spec: { version: 1, kind: 'story', title, segments: [] },
    authorId: 'user-owner',
  });
  const first = created[0];
  if (first === undefined) {
    throw new Error(`seeded edit ${editId} has no first station`);
  }
  await factory.stations.runManualDraft(first.id);
  return first.id;
}

describe('seeded factory inbox (P9.11)', () => {
  it('orders 40 edits across 3 projects for one approver: priority, deadline, waiting', async () => {
    const factory = makeFactory();
    const { clock, projects } = factory;
    const urgent = await projects.createProject({
      name: 'Urgent series',
      priority: 'urgent',
      createdBy: 'user-owner',
    });
    const high = await projects.createProject({
      name: 'High series',
      priority: 'high',
      createdBy: 'user-owner',
    });
    const normal = await projects.createProject({
      name: 'Normal series',
      priority: 'normal',
      createdBy: 'user-owner',
    });
    // Five users: owner everywhere; approver A on urgent+high, approver B
    // on normal, an operator on urgent and a viewer on high.
    await projects.addMember(urgent.id, 'user-owner', false, 'user-approver-a', 'approver');
    await projects.addMember(high.id, 'user-owner', false, 'user-approver-a', 'approver');
    await projects.addMember(normal.id, 'user-owner', false, 'user-approver-b', 'approver');
    await projects.addMember(urgent.id, 'user-owner', false, 'user-operator', 'operator');
    await projects.addMember(high.id, 'user-owner', false, 'user-viewer', 'viewer');
    const projectIds = [urgent.id, high.id, normal.id];

    // 40 edits, seeded an hour apart in rotation so waiting times differ;
    // deadlines stagger within each project.
    for (let index = 0; index < 40; index += 1) {
      clock.now = new Date(Date.parse('2026-12-14T09:00:00.000Z') + index * 60_000);
      const projectId = projectIds[index % 3] ?? urgent.id;
      const day = 15 + (index % 5);
      await seedDraftedEdit(
        factory,
        projectId,
        `edit-${String(index)}`,
        `Edit ${String(index)}`,
        `2026-12-${String(day)}T18:00:00.000Z`,
      );
    }
    clock.now = new Date('2026-12-14T12:00:00.000Z');

    const items = await factory.inbox.inboxForUser('user-approver-a', { isAdmin: false });
    // Approver A approves urgent and high only: neither normal edits nor
    // the operator's or viewer's projects leak in.
    expect(items.length).toBe(27);
    expect(items.every((item) => item.projectId !== normal.id)).toBe(true);
    // Every urgent item precedes every high item (priority first).
    const lastUrgent = items.map((item) => item.priority).lastIndexOf('urgent');
    const firstHigh = items.findIndex((item) => item.priority === 'high');
    expect(lastUrgent).toBeGreaterThan(-1);
    expect(lastUrgent).toBeLessThan(firstHigh);
    // Within urgent, deadlines never go backwards, and equal deadlines
    // keep the longest-waiting first.
    const urgentItems = items.filter((item) => item.priority === 'urgent');
    for (let index = 1; index < urgentItems.length; index += 1) {
      const previous = urgentItems[index - 1];
      const current = urgentItems[index];
      if (previous === undefined || current === undefined) {
        continue;
      }
      const previousDeadline = previous.deadline ?? '';
      const currentDeadline = current.deadline ?? '';
      expect(previousDeadline <= currentDeadline).toBe(true);
      if (previousDeadline === currentDeadline) {
        expect(previous.waitingSeconds).toBeGreaterThanOrEqual(current.waitingSeconds);
      }
    }
    expect(items[0]?.waitingSeconds).toBeGreaterThan(0);

    // Role limits: the operator and viewer approve nothing, so their
    // inboxes are empty; approver B sees only the normal project.
    expect(await factory.inbox.inboxForUser('user-operator', { isAdmin: false })).toEqual([]);
    expect(await factory.inbox.inboxForUser('user-viewer', { isAdmin: false })).toEqual([]);
    const bItems = await factory.inbox.inboxForUser('user-approver-b', { isAdmin: false });
    expect(bItems).toHaveLength(13);
    expect(bItems.every((item) => item.projectId === normal.id)).toBe(true);
  }, 60_000);

  it('shows an assigned station only to its assignee until it is cleared', async () => {
    const factory = makeFactory();
    const project = await factory.projects.createProject({
      name: 'Series',
      createdBy: 'user-owner',
    });
    await factory.projects.addMember(project.id, 'user-owner', false, 'user-a', 'approver');
    await factory.projects.addMember(project.id, 'user-owner', false, 'user-b', 'approver');
    const stationId = await seedDraftedEdit(factory, project.id, 'edit-1', 'Reel 1');

    expect(
      (await factory.inbox.inboxForUser('user-a', { isAdmin: false })).map((i) => i.id),
    ).toContain(stationId);
    await factory.projects.assignStation(stationId, 'user-b', {
      userId: 'user-owner',
      isAdmin: false,
    });
    expect(await factory.inbox.inboxForUser('user-a', { isAdmin: false })).toEqual([]);
    expect(
      (await factory.inbox.inboxForUser('user-b', { isAdmin: false })).map((i) => i.id),
    ).toEqual([stationId]);
  });

  it('estimates review time from past holds of the same station', async () => {
    const factory = makeFactory();
    const { clock } = factory;
    const project = await factory.projects.createProject({
      name: 'Series',
      createdBy: 'user-owner',
    });
    await factory.projects.addMember(project.id, 'user-owner', false, 'user-a', 'approver');

    // First edit: the owner holds script for 7 minutes, then releases it.
    const firstStation = await seedDraftedEdit(factory, project.id, 'edit-1', 'Reel 1');
    await factory.stations.acquireHold(firstStation, 'user-owner');
    clock.now = new Date('2026-12-14T09:07:00.000Z');
    await factory.stations.releaseHold(firstStation, 'user-owner');

    // Second edit: its awaiting script should carry the 7-minute estimate.
    clock.now = new Date('2026-12-14T10:00:00.000Z');
    const secondStation = await seedDraftedEdit(factory, project.id, 'edit-2', 'Reel 2');
    const items = await factory.inbox.inboxForUser('user-a', { isAdmin: false });
    const second = items.find((item) => item.id === secondStation);
    expect(second?.estimatedReviewSeconds).toBe(420);
    expect(second?.waitingSince).toBe('2026-12-14T10:00:00.000Z');
  });

  it('records an expired hold in history and uses its duration for the inbox estimate', async () => {
    const factory = makeFactory();
    const { clock } = factory;
    const startMs = Date.parse('2026-12-14T09:00:00.000Z');
    const project = await factory.projects.createProject({
      name: 'Series',
      createdBy: 'user-owner',
    });
    await factory.projects.addMember(project.id, 'user-owner', false, 'user-a', 'approver');

    // First edit: the owner holds script, renews after 3 minutes, then
    // lets the renewed hold expire 10 minutes later (13 minutes total).
    clock.now = new Date(startMs);
    const firstStation = await seedDraftedEdit(factory, project.id, 'edit-1', 'Reel 1');
    await factory.stations.acquireHold(firstStation, 'user-owner');
    clock.now = new Date(startMs + 180_000);
    await factory.stations.acquireHold(firstStation, 'user-owner');
    const expiresAtMs = startMs + 180_000 + HOLD_IDLE_TIMEOUT_SECONDS * 1000;
    clock.now = new Date(expiresAtMs + 60_000);
    const expired = await factory.stations.expireStaleHolds();
    expect(expired.map((hold) => hold.stationId)).toEqual([firstStation]);

    expect(await factory.stations.listHoldHistory()).toEqual([
      {
        stationId: firstStation,
        userId: 'user-owner',
        acquiredAt: new Date(startMs).toISOString(),
        endedAt: new Date(expiresAtMs).toISOString(),
        endedBy: 'expired',
      },
    ]);

    // Second edit: its awaiting script learns the 13-minute expired hold,
    // not the ten-minute default.
    clock.now = new Date('2026-12-14T10:00:00.000Z');
    const secondStation = await seedDraftedEdit(factory, project.id, 'edit-2', 'Reel 2');
    const items = await factory.inbox.inboxForUser('user-a', { isAdmin: false });
    const second = items.find((item) => item.id === secondStation);
    expect(second?.estimatedReviewSeconds).toBe(180 + HOLD_IDLE_TIMEOUT_SECONDS);
  });

  it('records a live force takeover in history and uses its duration for the inbox estimate', async () => {
    const factory = makeFactory();
    const { clock } = factory;
    const startMs = Date.parse('2026-12-14T09:00:00.000Z');
    const project = await factory.projects.createProject({
      name: 'Series',
      createdBy: 'user-owner',
    });
    await factory.projects.addMember(project.id, 'user-owner', false, 'user-a', 'approver');

    // First edit: the owner holds script live for 4 minutes, then another
    // person forces a takeover before the idle timeout.
    clock.now = new Date(startMs);
    const firstStation = await seedDraftedEdit(factory, project.id, 'edit-1', 'Reel 1');
    await factory.stations.acquireHold(firstStation, 'user-owner');
    clock.now = new Date(startMs + 240_000);
    const taken = await factory.stations.takeOverHold(firstStation, 'user-other');
    expect(taken.userId).toBe('user-other');

    expect(await factory.stations.listHoldHistory()).toEqual([
      {
        stationId: firstStation,
        userId: 'user-owner',
        acquiredAt: new Date(startMs).toISOString(),
        endedAt: new Date(startMs + 240_000).toISOString(),
        endedBy: 'taken-over',
      },
    ]);

    // Second edit: its awaiting script learns the 4-minute takeover hold,
    // not the ten-minute default.
    clock.now = new Date('2026-12-14T10:00:00.000Z');
    const secondStation = await seedDraftedEdit(factory, project.id, 'edit-2', 'Reel 2');
    const items = await factory.inbox.inboxForUser('user-a', { isAdmin: false });
    const second = items.find((item) => item.id === secondStation);
    expect(second?.estimatedReviewSeconds).toBe(240);
  });

  it('drops an assigned station when the assignee loses approver rights', async () => {
    const factory = makeFactory();
    const project = await factory.projects.createProject({
      name: 'Series',
      createdBy: 'user-owner',
    });
    await factory.projects.addMember(project.id, 'user-owner', false, 'user-b', 'approver');
    const stationId = await seedDraftedEdit(factory, project.id, 'edit-1', 'Reel 1');
    await factory.projects.assignStation(stationId, 'user-b', {
      userId: 'user-owner',
      isAdmin: false,
    });
    expect(
      (await factory.inbox.inboxForUser('user-b', { isAdmin: false })).map((item) => item.id),
    ).toContain(stationId);

    await factory.projects.addMember(project.id, 'user-owner', false, 'user-b', 'operator');
    expect(await factory.inbox.inboxForUser('user-b', { isAdmin: false })).toEqual([]);
    await factory.projects.addMember(project.id, 'user-owner', false, 'user-b', 'viewer');
    expect(await factory.inbox.inboxForUser('user-b', { isAdmin: false })).toEqual([]);
  });

  it('notifies approvers when the queue ETA passes an edit deadline', async () => {
    const factory = makeFactory();
    const { clock, projects } = factory;
    const project = await projects.createProject({
      name: 'Series',
      priority: 'normal',
      createdBy: 'user-owner',
    });
    await projects.addMember(project.id, 'user-owner', false, 'user-a', 'approver');
    await projects.addMember(project.id, 'user-owner', false, 'user-op', 'operator');
    await seedDraftedEdit(factory, project.id, 'edit-soon', 'Due soon', '2026-12-14T10:00:00.000Z');
    await seedDraftedEdit(
      factory,
      project.id,
      'edit-later',
      'Due later',
      '2026-12-20T10:00:00.000Z',
    );
    const job = (id: string, editId: string, createdAt: Date): DeadlineCheckJob => ({
      id,
      pool: 'render',
      kind: 'render-layer',
      state: 'queued',
      background: false,
      priority: 1,
      deadline: null,
      projectId: project.id,
      notBefore: clock.now,
      createdAt,
      editId,
    });
    // Three 2-hour jobs queue ahead of the soon edit's job: with 1 slot
    // its finish lands hours past its 10:00 deadline.
    const jobs: DeadlineCheckJob[] = [
      job('job-1', 'edit-soon', clock.now),
      job('job-2', 'edit-soon', clock.now),
      job('job-3', 'edit-soon', clock.now),
      job('job-4', 'edit-soon', clock.now),
      job('job-5', 'edit-later', clock.now),
    ];
    const risks = await factory.inbox.checkDeadlinesAtRisk({
      jobs,
      slotsByPool: { render: 1 },
      estimateForJob: () => 7200,
    });

    expect(risks.map((risk) => risk.editId)).toContain('edit-soon');
    expect(risks.map((risk) => risk.editId)).not.toContain('edit-later');
    const soon = risks.find((risk) => risk.editId === 'edit-soon');
    expect(soon?.deadline).toBe('2026-12-14T10:00:00.000Z');
    // Owner and approver are notified; the operator is not.
    const recipients = factory.notifications.map((note) => note.userId).sort();
    expect(recipients).toEqual(['user-a', 'user-owner']);
    expect(factory.notifications[0]?.kind).toBe('deadline.at-risk');
    expect(factory.notifications[0]?.ref).toBe('edit:edit-soon');

    // A second consecutive poll reports the same risk but notifies nobody again.
    const repeated = await factory.inbox.checkDeadlinesAtRisk({
      jobs,
      slotsByPool: { render: 1 },
      estimateForJob: () => 7200,
    });
    expect(repeated.map((risk) => risk.editId)).toContain('edit-soon');
    expect(factory.notifications).toHaveLength(2);
  });
});
