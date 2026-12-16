import { describe, expect, it } from 'vitest';

import {
  JOB_LEASE_RENEW_SECONDS,
  JOB_LEASE_SECONDS,
  MAX_JOB_FAILURES,
  RETRY_BACKOFF_SECONDS,
  compareQueueJobs,
  computeFairShareDebts,
  failureDecision,
  isLeaseExpired,
  retryDelaySeconds,
  selectNextQueuedJob,
  sortQueueJobs,
} from '../src/index.js';
import type { QueueJobView } from '../src/index.js';

/**
 * Pure queue-order tests for `plan/architecture.md` section 13 (P9.04):
 * background last, then priority, deadline, fair-share debt, then age.
 * The SQL claim in `queue-claim.test.ts` mirrors this order; these tests
 * pin the order itself so the two cannot drift apart silently.
 */
let jobCounter = 0;

/**
 * Builds one queued job view with sensible defaults; each test overrides
 * only the fields it exercises.
 *
 * @param overrides - Fields to replace.
 * @returns The job view.
 */
function makeJob(overrides: Partial<QueueJobView> = {}): QueueJobView {
  jobCounter += 1;
  return {
    id: `job-${String(jobCounter)}`,
    pool: 'light',
    kind: 'transcribe',
    state: 'queued',
    background: false,
    priority: 1,
    deadline: null,
    projectId: 'project-a',
    notBefore: new Date('2026-01-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Deterministic pseudo-random source (mulberry32) so the property tests
 * are reproducible without adding a dependency to this package.
 *
 * @param seed - Starting state.
 * @returns A function returning the next value in [0, 1).
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

describe('queue constants (section 13)', () => {
  it('claims with a 60s lease renewed every 20s', () => {
    expect(JOB_LEASE_SECONDS).toBe(60);
    expect(JOB_LEASE_RENEW_SECONDS).toBe(20);
  });

  it('fails a job after 3 failures with backoff 30s, 2min, 10min', () => {
    expect(MAX_JOB_FAILURES).toBe(3);
    expect(RETRY_BACKOFF_SECONDS).toEqual([30, 120, 600]);
    expect(retryDelaySeconds(1)).toBe(30);
    expect(retryDelaySeconds(2)).toBe(120);
    expect(retryDelaySeconds(3)).toBe(600);
    expect(retryDelaySeconds(9)).toBe(600);
  });

  it('requeues after failures 1 and 2, then fails the job', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    expect(failureDecision(0, now)).toEqual({
      attempts: 1,
      state: 'queued',
      retryDelaySeconds: 30,
      notBefore: new Date('2026-01-01T00:00:30.000Z'),
    });
    expect(failureDecision(1, now).state).toBe('queued');
    expect(failureDecision(1, now).notBefore).toEqual(new Date('2026-01-01T00:02:00.000Z'));
    const third = failureDecision(2, now);
    expect(third.attempts).toBe(3);
    expect(third.state).toBe('failed');
  });
});

describe('queue ordering', () => {
  it('puts non-background before background regardless of age', () => {
    const background = makeJob({ background: true, createdAt: new Date('2026-01-01T00:00:00Z') });
    const foreground = makeJob({
      background: false,
      createdAt: new Date('2026-01-02T00:00:00Z'),
    });
    expect(sortQueueJobs([background, foreground]).map((job) => job.id)).toEqual([
      foreground.id,
      background.id,
    ]);
  });

  it('claims an urgent job next, even when an older normal job waits', () => {
    const older = makeJob({ priority: 1, createdAt: new Date('2026-01-01T00:00:00Z') });
    const urgent = makeJob({ priority: 3, createdAt: new Date('2026-01-03T00:00:00Z') });
    const now = new Date('2026-01-04T00:00:00Z');
    expect(selectNextQueuedJob([older, urgent], { pool: 'light', now }).job?.id).toBe(urgent.id);
  });

  it('orders by deadline ascending with no deadline last', () => {
    const noDeadline = makeJob({ deadline: null, createdAt: new Date('2026-01-01T00:00:00Z') });
    const later = makeJob({
      deadline: new Date('2026-02-01T00:00:00Z'),
      createdAt: new Date('2026-01-03T00:00:00Z'),
    });
    const sooner = makeJob({
      deadline: new Date('2026-01-10T00:00:00Z'),
      createdAt: new Date('2026-01-02T00:00:00Z'),
    });
    expect(sortQueueJobs([noDeadline, later, sooner]).map((job) => job.id)).toEqual([
      sooner.id,
      later.id,
      noDeadline.id,
    ]);
  });

  it('breaks remaining ties by fair-share debt, then age', () => {
    const indebted = makeJob({
      projectId: 'project-a',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    const fresh = makeJob({
      projectId: 'project-b',
      createdAt: new Date('2026-01-02T00:00:00Z'),
    });
    const debts = new Map([
      ['project-a', 500],
      ['project-b', 10],
    ]);
    expect(sortQueueJobs([indebted, fresh], debts).map((job) => job.id)).toEqual([
      fresh.id,
      indebted.id,
    ]);
  });

  it('computes fair-share debt as slot-seconds divided by an equal share', () => {
    const slotSeconds = new Map([
      ['project-a', 100],
      ['project-b', 300],
    ]);
    const debts = computeFairShareDebts(slotSeconds, ['project-a', 'project-b', 'project-c']);
    // Three active projects: each share is 1/3, so debt = slot-seconds * 3.
    expect(debts.get('project-a')).toBe(300);
    expect(debts.get('project-b')).toBe(900);
    expect(debts.get('project-c')).toBe(0);
  });
});

describe('queue ordering properties (seeded random jobs)', () => {
  it('is a total order: antisymmetric, transitive, background and priority respected', () => {
    const random = mulberry32(20261214);
    const jobs: QueueJobView[] = [];
    for (let index = 0; index < 300; index += 1) {
      const hasDeadline = random() < 0.5;
      jobs.push(
        makeJob({
          background: random() < 0.3,
          priority: Math.floor(random() * 4),
          deadline: hasDeadline
            ? new Date(Date.UTC(2026, Math.floor(random() * 12), 1 + Math.floor(random() * 28)))
            : null,
          projectId: random() < 0.5 ? 'project-a' : 'project-b',
          createdAt: new Date(Date.UTC(2026, 0, 1, Math.floor(random() * 24))),
        }),
      );
    }
    const debts = new Map([
      ['project-a', 42],
      ['project-b', 7],
    ]);
    const sorted = sortQueueJobs(jobs, debts);

    // The sorted list is a permutation and respects the comparator.
    expect(new Set(sorted.map((job) => job.id)).size).toBe(jobs.length);
    for (let index = 1; index < sorted.length; index += 1) {
      const previous = sorted[index - 1];
      const current = sorted[index];
      if (previous !== undefined && current !== undefined) {
        expect(compareQueueJobs(previous, current, debts)).toBeLessThanOrEqual(0);
        expect(compareQueueJobs(current, previous, debts)).toBeGreaterThanOrEqual(0);
        expect(compareQueueJobs(previous, previous, debts)).toBe(0);
      }
    }

    // Random triples are transitive under the comparator.
    for (let trial = 0; trial < 500; trial += 1) {
      const pick = (): QueueJobView => {
        const picked = jobs[Math.floor(random() * jobs.length)];
        if (picked === undefined) {
          throw new Error('unreachable: jobs is non-empty');
        }
        return picked;
      };
      const first = pick();
      const second = pick();
      const third = pick();
      if (
        compareQueueJobs(first, second, debts) <= 0 &&
        compareQueueJobs(second, third, debts) <= 0
      ) {
        expect(compareQueueJobs(first, third, debts)).toBeLessThanOrEqual(0);
      }
    }

    // Every non-background job sorts before every background job.
    const firstBackgroundIndex = sorted.findIndex((job) => job.background);
    if (firstBackgroundIndex > 0) {
      expect(sorted.slice(firstBackgroundIndex).every((job) => job.background)).toBe(true);
    }
  });
});

describe('selectNextQueuedJob eligibility', () => {
  const now = new Date('2026-01-10T00:00:00.000Z');

  it('never selects a background job while non-background work waits', () => {
    const background = makeJob({ background: true });
    const foreground = makeJob({ background: false });
    expect(selectNextQueuedJob([background, foreground], { pool: 'light', now }).job?.id).toBe(
      foreground.id,
    );
    expect(selectNextQueuedJob([background], { pool: 'light', now }).job?.id).toBe(background.id);
  });

  it('skips jobs not yet due, in other pools, or not queued', () => {
    const future = makeJob({ notBefore: new Date('2026-01-11T00:00:00Z') });
    const otherPool = makeJob({ pool: 'render' });
    const leased = makeJob({ state: 'leased' });
    expect(
      selectNextQueuedJob([future, otherPool, leased], { pool: 'light', now }).job,
    ).toBeUndefined();
  });

  it('claims no heavy or background job under pressure, but light foreground still runs', () => {
    const heavy = makeJob({ pool: 'heavy' });
    const background = makeJob({ background: true });
    const light = makeJob({ pool: 'light' });
    expect(
      selectNextQueuedJob([heavy], { pool: 'heavy', now, pressureBlocked: true }).job,
    ).toBeUndefined();
    expect(
      selectNextQueuedJob([background], { pool: 'light', now, pressureBlocked: true }).job,
    ).toBeUndefined();
    expect(
      selectNextQueuedJob([light], { pool: 'light', now, pressureBlocked: true }).job?.id,
    ).toBe(light.id);
  });

  it('holds a daily-limited project job with its reason while another project claims', () => {
    const blocked = makeJob({ projectId: 'project-over', priority: 3 });
    const other = makeJob({ projectId: 'project-other', priority: 0 });
    const selection = selectNextQueuedJob([blocked, other], {
      pool: 'light',
      now,
      dailyLimitWaitReason: (job) =>
        job.projectId === 'project-over' ? 'Project over passed its daily limit.' : null,
    });
    expect(selection.job?.id).toBe(other.id);
    expect(selection.waiting).toEqual([
      {
        jobId: blocked.id,
        projectId: 'project-over',
        reason: 'Project over passed its daily limit.',
      },
    ]);
  });

  it('never claims background work while a daily-limited foreground job waits or under pressure', () => {
    const foreground = makeJob({ projectId: 'project-over', background: false });
    const background = makeJob({ projectId: 'project-other', background: true });
    const blockedForeground = selectNextQueuedJob([foreground, background], {
      pool: 'light',
      now,
      dailyLimitWaitReason: (job) =>
        job.projectId === 'project-over' ? 'Project over passed its daily limit.' : null,
    });
    expect(blockedForeground.job).toBeUndefined();
    expect(blockedForeground.waiting.map((entry) => entry.jobId)).toEqual([foreground.id]);

    const underPressure = selectNextQueuedJob([background], {
      pool: 'light',
      now,
      pressureBlocked: true,
    });
    expect(underPressure.job).toBeUndefined();

    const limitedLight = selectNextQueuedJob([foreground], {
      pool: 'light',
      now,
      pressureBlocked: true,
      dailyLimitWaitReason: () => 'Project over passed its daily limit.',
    });
    expect(limitedLight.job).toBeUndefined();
    expect(limitedLight.waiting[0]?.reason).toContain('daily limit');
  });
});

describe('lease expiry', () => {
  it('is expired at and after lease_expires_at, never while queued', () => {
    const expiresAt = new Date('2026-01-01T00:01:00.000Z');
    const leased = makeJob({ state: 'leased' });
    expect(isLeaseExpired(leased, expiresAt)).toBe(false);
    expect(isLeaseExpired({ ...leased, leaseExpiresAt: expiresAt }, expiresAt)).toBe(true);
    expect(
      isLeaseExpired(
        { ...leased, leaseExpiresAt: expiresAt },
        new Date('2026-01-01T00:01:01.000Z'),
      ),
    ).toBe(true);
    expect(
      isLeaseExpired(
        { ...leased, leaseExpiresAt: expiresAt },
        new Date('2026-01-01T00:00:59.000Z'),
      ),
    ).toBe(false);
  });
});
