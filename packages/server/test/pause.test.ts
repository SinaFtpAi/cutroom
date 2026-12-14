import { describe, expect, it } from 'vitest';

import type { AgentPause, PausableJob, PauseNotification } from '../src/index.js';
import { notifyAgentPauses, pauseReasonText, planAgentPauses } from '../src/index.js';

/** The ladder pause of a fully exhausted station role, reset at 14:00. */
const STATION_EXHAUSTED: AgentPause = {
  reason: 'ladder-exhausted',
  role: 'station',
  resumeAt: '2026-12-14T14:00:00.000Z',
};

/**
 * Builds one queued job. Agent jobs carry their role and edit; render jobs
 * deliberately carry neither, as `jobs` rows do.
 *
 * @param overrides - Fields the case changes.
 * @returns The job.
 */
function job(overrides: Partial<PausableJob>): PausableJob {
  return { id: 'job-1', pool: 'agent', ...overrides };
}

/**
 * Scheduler pauses for exhausted ladders and budgets (P12.04): agent jobs
 * of the paused role wait with a visible reason and the first reset as
 * ETA, while render jobs continue.
 */
describe('agent pause planning (P12.04)', () => {
  it('pauses only the agent jobs of the exhausted role', () => {
    const jobs: PausableJob[] = [
      job({ id: 'station-1', role: 'station', editId: 'edit-1' }),
      job({ id: 'station-2', role: 'station', editId: 'edit-2' }),
      job({ id: 'judge-1', role: 'judge', editId: 'edit-1' }),
      job({ id: 'render-1', pool: 'render', editId: 'edit-1' }),
      job({ id: 'heavy-1', pool: 'heavy', editId: 'edit-1' }),
    ];

    const plan = planAgentPauses(jobs, [STATION_EXHAUSTED]);

    expect(plan.paused.map((entry) => entry.job.id)).toEqual(['station-1', 'station-2']);
    expect(plan.runnable.map((entry) => entry.id)).toEqual(['judge-1', 'render-1', 'heavy-1']);
    const firstPause = plan.paused[0];
    expect(firstPause?.pause).toBe(STATION_EXHAUSTED);
    expect(firstPause?.reasonText).toContain('station');
    expect(firstPause?.reasonText).toContain('2026-12-14T14:00:00.000Z');
  });

  it('notifies owners once per paused role, however many jobs wait', async () => {
    const jobs: PausableJob[] = [
      job({ id: 'station-1', role: 'station' }),
      job({ id: 'station-2', role: 'station' }),
      job({ id: 'judge-1', role: 'judge' }),
    ];
    const plan = planAgentPauses(jobs, [
      STATION_EXHAUSTED,
      { reason: 'ladder-exhausted', role: 'judge', resumeAt: '2026-12-14T15:00:00.000Z' },
      // A pause matching no job sends no notification.
      { reason: 'ladder-exhausted', role: 'triage' },
    ]);

    expect(plan.notifications).toHaveLength(2);
    const sent: PauseNotification[] = [];
    const count = await notifyAgentPauses(plan, {
      notify: (notification) => {
        sent.push(notification);
        return Promise.resolve();
      },
    });

    expect(count).toBe(2);
    expect(sent.map((notification) => notification.role)).toEqual(['station', 'judge']);
    expect(sent[0]?.text).toContain('2026-12-14T14:00:00.000Z');
  });

  it('pauses only the looping edit on a per-edit budget breach', () => {
    const jobs: PausableJob[] = [
      job({ id: 'looping', role: 'station', editId: 'edit-loop' }),
      job({ id: 'other-edit', role: 'station', editId: 'edit-fine' }),
      job({ id: 'render-loop', pool: 'render', editId: 'edit-loop' }),
    ];

    const plan = planAgentPauses(jobs, [{ reason: 'per-edit-budget', editId: 'edit-loop' }]);

    expect(plan.paused.map((entry) => entry.job.id)).toEqual(['looping']);
    expect(plan.runnable.map((entry) => entry.id)).toEqual(['other-edit', 'render-loop']);
    expect(plan.notifications).toHaveLength(1);
    expect(plan.notifications[0]?.reason).toBe('per-edit-budget');
  });

  it('pauses every agent job on a per-day budget breach while renders continue', () => {
    const jobs: PausableJob[] = [
      job({ id: 'station-1', role: 'station', editId: 'edit-1' }),
      job({ id: 'judge-1', role: 'judge', editId: 'edit-1' }),
      job({ id: 'render-1', pool: 'render', editId: 'edit-1' }),
    ];

    const plan = planAgentPauses(jobs, [
      { reason: 'per-day-budget', resumeAt: '2026-12-15T00:00:00.000Z' },
    ]);

    expect(plan.paused.map((entry) => entry.job.id)).toEqual(['station-1', 'judge-1']);
    expect(plan.runnable.map((entry) => entry.id)).toEqual(['render-1']);
  });

  it('never pauses a role-less agent job or a job outside the agent pool', () => {
    const jobs: PausableJob[] = [
      job({ id: 'role-less' }),
      job({ id: 'light-1', pool: 'light', role: 'station' }),
    ];

    const plan = planAgentPauses(jobs, [STATION_EXHAUSTED]);

    expect(plan.paused).toEqual([]);
    expect(plan.runnable).toEqual(jobs);
    expect(plan.notifications).toEqual([]);
  });

  it('writes a visible reason without inventing a reset time', () => {
    expect(pauseReasonText({ reason: 'ladder-exhausted', role: 'judge' })).toBe(
      'Agent jobs paused for role judge: provider ladder exhausted.',
    );
    expect(pauseReasonText({ reason: 'per-day-budget' })).toContain('per-day');
  });
});
