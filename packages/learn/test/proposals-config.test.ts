import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LEARNING_CONFIG,
  PROPOSAL_KINDS,
  PROPOSAL_STATES,
  buildLearningPassJob,
  checkLearningPassDue,
  nextScheduledLearningRun,
  parseLearningConfig,
  previousScheduledLearningRun,
} from '../src/proposals/index.js';
import { expectLearningError, makeFeedbackEvent, makeProposal } from './proposals-helpers.js';

describe('proposal vocabulary (P13.05)', () => {
  it('mirrors the section 11 proposal kinds and states', () => {
    expect(PROPOSAL_KINDS).toEqual([
      'preset',
      'playbook',
      'golden',
      'skill',
      'judge-rubric',
      'block-request',
      'engine-issue',
    ]);
    expect(PROPOSAL_STATES).toEqual([
      'draft',
      'evaluating',
      'ready',
      'approved',
      'rejected',
      'changes',
    ]);
  });
});

describe('learning config and schedule (P13.05)', () => {
  it('parses factory.yaml learning defaults and overrides', () => {
    expect(DEFAULT_LEARNING_CONFIG).toEqual({
      everyEvents: 20,
      schedule: 'weekly sun 03:00',
      replayEdits: 5,
    });
    expect(parseLearningConfig(undefined)).toEqual(DEFAULT_LEARNING_CONFIG);
    expect(parseLearningConfig({})).toEqual(DEFAULT_LEARNING_CONFIG);
    expect(
      parseLearningConfig({
        every_events: 40,
        schedule: 'weekly mon 04:30',
        replay_edits: 7,
      }),
    ).toEqual({ everyEvents: 40, schedule: 'weekly mon 04:30', replayEdits: 7 });
  });

  it('rejects unknown keys and invalid learning values at their key path', () => {
    const unknownKey = expectLearningError(() =>
      parseLearningConfig({ every_events: 20, bogus: true }),
    );
    expect(unknownKey.finding.code).toBe('CR-E1101');
    expect(unknownKey.finding.location).toEqual({
      file: 'factory.yaml',
      keyPath: 'learning.bogus',
    });

    const wrongType = expectLearningError(() => parseLearningConfig({ every_events: '20' }));
    expect(wrongType.finding.code).toBe('CR-E1102');
    expect(wrongType.finding.location?.keyPath).toBe('learning.every_events');

    const zeroEvents = expectLearningError(() => parseLearningConfig({ every_events: 0 }));
    expect(zeroEvents.finding.code).toBe('CR-E1104');
    expect(zeroEvents.finding.location?.keyPath).toBe('learning.every_events');

    const badReplays = expectLearningError(() => parseLearningConfig({ replay_edits: 1.5 }));
    expect(badReplays.finding.code).toBe('CR-E1104');
    expect(badReplays.finding.location?.keyPath).toBe('learning.replay_edits');

    const badSchedule = expectLearningError(() =>
      parseLearningConfig({ schedule: 'weekly someday 25:00' }),
    );
    expect(badSchedule.finding.code).toBe('CR-E1104');
    expect(badSchedule.finding.location?.keyPath).toBe('learning.schedule');

    const notRecord = expectLearningError(() => parseLearningConfig([]));
    expect(notRecord.finding.code).toBe('CR-E1102');
    expect(notRecord.finding.location?.keyPath).toBe('learning');
  });

  it('computes next and previous weekly UTC schedule occurrences', () => {
    const tuesday = new Date('2026-12-15T08:27:00.000Z');
    expect(nextScheduledLearningRun('weekly sun 03:00', tuesday).toISOString()).toBe(
      '2026-12-20T03:00:00.000Z',
    );
    expect(previousScheduledLearningRun('weekly sun 03:00', tuesday).toISOString()).toBe(
      '2026-12-13T03:00:00.000Z',
    );
    const exactly = new Date('2026-12-13T03:00:00.000Z');
    expect(nextScheduledLearningRun('weekly sun 03:00', exactly).toISOString()).toBe(
      '2026-12-20T03:00:00.000Z',
    );
    expect(previousScheduledLearningRun('weekly sun 03:00', exactly).toISOString()).toBe(
      '2026-12-13T03:00:00.000Z',
    );
  });

  it('decides a learning pass after 20 new events for the format, excluding cited and other formats', () => {
    const config = parseLearningConfig({ every_events: 20 });
    const now = new Date('2026-12-15T08:27:00.000Z');
    const events = Array.from({ length: 21 }, (_, index) =>
      makeFeedbackEvent(`fb-${String(index + 1)}`, {
        createdAt: `2026-12-14T10:${String(index).padStart(2, '0')}:00.000Z`,
      }),
    );
    const cited = makeProposal('approved-1', { evidenceEventIds: ['fb-1'], state: 'approved' });
    const otherFormat = makeFeedbackEvent('fb-other', { formatId: 'format-2' });
    const check = checkLearningPassDue({
      formatId: 'format-1',
      config,
      feedbackEvents: [...events, otherFormat],
      proposals: [cited],
      lastPassAt: '2026-12-14T09:30:00.000Z',
      now,
    });
    expect(check.due).toBe(true);
    expect(check.trigger).toBe('events');
    expect(check.openEventIds).toEqual(events.slice(1).map((event) => event.id));

    const underThreshold = checkLearningPassDue({
      formatId: 'format-1',
      config,
      feedbackEvents: events.slice(0, 19),
      proposals: [],
      lastPassAt: '2026-12-14T09:30:00.000Z',
      now,
    });
    expect(underThreshold.due).toBe(false);
    expect(underThreshold.nextScheduledAt).toBe('2026-12-20T03:00:00.000Z');
  });

  it('does not retrigger the events trigger for uncited events that predate the last pass', () => {
    const config = parseLearningConfig({ every_events: 20 });
    const now = new Date('2026-12-15T08:27:00.000Z');
    const oldEvents = Array.from({ length: 20 }, (_, index) =>
      makeFeedbackEvent(`fb-old-${String(index + 1)}`, {
        createdAt: `2026-12-14T10:${String(index).padStart(2, '0')}:00.000Z`,
      }),
    );
    const newEvents = (count: number): ReturnType<typeof makeFeedbackEvent>[] =>
      Array.from({ length: count }, (_, index) =>
        makeFeedbackEvent(`fb-new-${String(index + 1)}`, {
          createdAt: `2026-12-14T13:${String(index).padStart(2, '0')}:00.000Z`,
        }),
      );
    const lastPassAt = '2026-12-14T12:00:00.000Z';

    // All open events predate the pass, as after a pass that left them uncited.
    const stale = checkLearningPassDue({
      formatId: 'format-1',
      config,
      feedbackEvents: oldEvents,
      proposals: [],
      lastPassAt,
      now,
    });
    expect(stale.due).toBe(false);
    expect(stale.trigger).toBeUndefined();
    expect(stale.openEventIds).toEqual(oldEvents.map((event) => event.id));

    // Old uncited events do not count toward the threshold; only new ones do.
    const belowThreshold = checkLearningPassDue({
      formatId: 'format-1',
      config,
      feedbackEvents: [...oldEvents, ...newEvents(19)],
      proposals: [],
      lastPassAt,
      now,
    });
    expect(belowThreshold.due).toBe(false);

    const atThreshold = checkLearningPassDue({
      formatId: 'format-1',
      config,
      feedbackEvents: [...oldEvents, ...newEvents(20)],
      proposals: [],
      lastPassAt,
      now,
    });
    expect(atThreshold).toMatchObject({ due: true, trigger: 'events' });
  });

  it('decides a weekly learning pass from the schedule and format creation time', () => {
    const config = DEFAULT_LEARNING_CONFIG;
    const now = new Date('2026-12-15T08:27:00.000Z');
    const events = [makeFeedbackEvent('fb-1')];

    expect(
      checkLearningPassDue({
        formatId: 'format-1',
        config,
        feedbackEvents: events,
        proposals: [],
        lastPassAt: '2026-12-10T00:00:00.000Z',
        formatCreatedAt: '2026-12-01T00:00:00.000Z',
        now,
      }),
    ).toMatchObject({ due: true, trigger: 'schedule' });

    expect(
      checkLearningPassDue({
        formatId: 'format-1',
        config,
        feedbackEvents: events,
        proposals: [],
        lastPassAt: '2026-12-14T00:00:00.000Z',
        now,
      }).due,
    ).toBe(false);

    expect(
      checkLearningPassDue({
        formatId: 'format-1',
        config,
        feedbackEvents: events,
        proposals: [],
        lastPassAt: null,
        formatCreatedAt: '2026-12-14T00:00:00.000Z',
        now,
      }).due,
    ).toBe(false);

    expect(
      checkLearningPassDue({
        formatId: 'format-1',
        config,
        feedbackEvents: events,
        proposals: [],
        lastPassAt: null,
        formatCreatedAt: '2026-12-01T00:00:00.000Z',
        now,
      }),
    ).toMatchObject({ due: true, trigger: 'schedule' });

    expect(
      checkLearningPassDue({
        formatId: 'format-1',
        config,
        feedbackEvents: [],
        proposals: [],
        lastPassAt: null,
        now,
      }).due,
    ).toBe(false);

    expect(
      checkLearningPassDue({
        formatId: 'format-1',
        config,
        feedbackEvents: events,
        proposals: [],
        now,
      }),
    ).toMatchObject({ due: true, trigger: 'schedule' });
  });

  it('builds a background learning pass job in the agent pool', () => {
    expect(buildLearningPassJob('format-1', 'events')).toEqual({
      pool: 'agent',
      kind: 'learning-pass',
      background: true,
      formatId: 'format-1',
      payload: { formatId: 'format-1', trigger: 'events' },
    });
    const blank = expectLearningError(() => buildLearningPassJob('  ', 'schedule'));
    expect(blank.finding.code).toBe('CR-E1104');
  });
});
