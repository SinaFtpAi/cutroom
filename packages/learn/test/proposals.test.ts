import { describe, expect, it } from 'vitest';

import { CutroomError } from '../../core/src/findings.js';
import {
  DEFAULT_LEARNING_CONFIG,
  InMemoryProposalStore,
  PROPOSAL_KINDS,
  PROPOSAL_STATES,
  buildLearningBundle,
  buildLearningPassJob,
  checkLearningPassDue,
  filterProposedChanges,
  nextScheduledLearningRun,
  parseLearningConfig,
  parseLearningOutputText,
  previousScheduledLearningRun,
  proposalsMatch,
  selectOpenFeedbackEvents,
  selectRejectedProposals,
  validateLearningOutput,
} from '../src/proposals/index.js';
import { makeCandidate, makeFeedbackEvent, makeProposal } from './proposals-helpers.js';

/**
 * Captures the finding a call is expected to throw.
 *
 * @param action - Call expected to throw a CutroomError.
 * @returns The thrown CutroomError.
 */
function expectCutroomError(action: () => unknown): CutroomError {
  try {
    action();
  } catch (error) {
    if (error instanceof CutroomError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the call to throw a CutroomError.');
}

/**
 * Builds a deterministic bundle with one playbook and one rejected
 * proposal for validation tests.
 *
 * @returns The bundle with one open event.
 */
function sampleBundle() {
  const event = makeFeedbackEvent('fb-1');
  const rejected = makeProposal('rejected-1', {
    state: 'rejected',
    title: 'Highlight numbers in blue',
    change: { station: 'captions', rule: 'Highlight numbers in blue' },
    decidedNote: 'No blue.',
  });
  return buildLearningBundle({
    formatId: 'format-1',
    preset: { captions: { style: 'band' } },
    playbook: '# Playbook\nUse red for numbers.',
    feedbackEvents: [event],
    proposals: [rejected],
  });
}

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
    const unknownKey = expectCutroomError(() =>
      parseLearningConfig({ every_events: 20, bogus: true }),
    );
    expect(unknownKey.finding.code).toBe('CR-E1101');
    expect(unknownKey.finding.location).toEqual({
      file: 'factory.yaml',
      keyPath: 'learning.bogus',
    });

    const wrongType = expectCutroomError(() => parseLearningConfig({ every_events: '20' }));
    expect(wrongType.finding.code).toBe('CR-E1102');
    expect(wrongType.finding.location?.keyPath).toBe('learning.every_events');

    const zeroEvents = expectCutroomError(() => parseLearningConfig({ every_events: 0 }));
    expect(zeroEvents.finding.code).toBe('CR-E1104');
    expect(zeroEvents.finding.location?.keyPath).toBe('learning.every_events');

    const badReplays = expectCutroomError(() => parseLearningConfig({ replay_edits: 1.5 }));
    expect(badReplays.finding.code).toBe('CR-E1104');
    expect(badReplays.finding.location?.keyPath).toBe('learning.replay_edits');

    const badSchedule = expectCutroomError(() =>
      parseLearningConfig({ schedule: 'weekly someday 25:00' }),
    );
    expect(badSchedule.finding.code).toBe('CR-E1104');
    expect(badSchedule.finding.location?.keyPath).toBe('learning.schedule');

    const notRecord = expectCutroomError(() => parseLearningConfig([]));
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
      lastPassAt: '2026-12-14T12:00:00.000Z',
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
      lastPassAt: '2026-12-14T12:00:00.000Z',
      now,
    });
    expect(underThreshold.due).toBe(false);
    expect(underThreshold.nextScheduledAt).toBe('2026-12-20T03:00:00.000Z');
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
    const blank = expectCutroomError(() => buildLearningPassJob('  ', 'schedule'));
    expect(blank.finding.code).toBe('CR-E1104');
  });
});

describe('learning bundle (P13.05)', () => {
  it('selects open feedback events and rejected proposals deterministically', () => {
    const cited = makeProposal('cited-1', {
      state: 'approved',
      evidenceEventIds: ['fb-cited'],
    });
    const rejectedA = makeProposal('rejected-a', {
      state: 'rejected',
      createdAt: '2026-12-13T09:00:00.000Z',
      change: { rule: 'Rule A' },
    });
    const rejectedB = makeProposal('rejected-b', {
      state: 'rejected',
      createdAt: '2026-12-12T09:00:00.000Z',
      change: { rule: 'Rule B' },
    });
    const otherRejected = makeProposal('rejected-other', {
      formatId: 'format-2',
      state: 'rejected',
    });
    const events = [
      makeFeedbackEvent('fb-late', { createdAt: '2026-12-14T12:00:00.000Z' }),
      makeFeedbackEvent('fb-cited'),
      makeFeedbackEvent('fb-early', { createdAt: '2026-12-14T08:00:00.000Z' }),
      makeFeedbackEvent('fb-other', { formatId: 'format-2' }),
    ];
    const proposals = [cited, rejectedA, rejectedB, otherRejected];
    expect(
      selectOpenFeedbackEvents('format-1', events, proposals).map((event) => event.id),
    ).toEqual(['fb-early', 'fb-late']);
    expect(selectRejectedProposals('format-1', proposals).map((proposal) => proposal.id)).toEqual([
      'rejected-b',
      'rejected-a',
    ]);

    const bundle = buildLearningBundle({
      formatId: 'format-1',
      preset: { language: { digits: 'persian' } },
      playbook: '# Playbook\nUse red for numbers.',
      feedbackEvents: events,
      proposals,
    });
    expect(bundle.openEventIds).toEqual(['fb-early', 'fb-late']);
    expect(bundle.rejectedProposals.map((proposal) => proposal.id)).toEqual([
      'rejected-b',
      'rejected-a',
    ]);
    expect(bundle.promptText).toContain('playbook');
    expect(bundle.promptText).toContain('fb-early');
    expect(bundle.promptText).toContain('rejected-a');
    expect(bundle.promptText).toContain('persian');

    const reversedBundle = buildLearningBundle({
      formatId: 'format-1',
      preset: { language: { digits: 'persian' } },
      playbook: '# Playbook\nUse red for numbers.',
      feedbackEvents: [...events].reverse(),
      proposals: [...proposals].reverse(),
    });
    expect(reversedBundle.promptText).toBe(bundle.promptText);
  });
});

describe('learning output validation (P13.05)', () => {
  it('accepts a valid bare or fenced JSON reply and trims proposal titles', () => {
    const bundle = sampleBundle();
    const payload = {
      proposals: [makeCandidate({ title: '  Highlight numbers in red  ' })],
    };
    const bare = parseLearningOutputText(JSON.stringify(payload), bundle);
    expect(bare.ok).toBe(true);
    if (bare.ok) {
      expect(bare.value.proposals[0]?.title).toBe('Highlight numbers in red');
    }
    const fenced = parseLearningOutputText(
      `Here is the result:\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``,
      bundle,
    );
    expect(fenced.ok).toBe(true);
    const braced = parseLearningOutputText(`prefix ${JSON.stringify(payload)} suffix`, bundle);
    expect(braced.ok).toBe(true);
  });

  it('rejects malformed JSON and non-object replies', () => {
    const bundle = sampleBundle();
    expect(parseLearningOutputText('', bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The learning final message is not valid JSON.' }],
    });
    expect(parseLearningOutputText('not json', bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The learning final message is not valid JSON.' }],
    });
    expect(validateLearningOutput([], bundle)).toEqual({
      ok: false,
      issues: [{ path: '$', message: 'The learning output must be a JSON object.' }],
    });
  });

  it('rejects every proposal contract violation with its path', () => {
    const bundle = sampleBundle();
    const base = { proposals: [makeCandidate()] };
    const pathsOf = (value: unknown): string[] => {
      const result = validateLearningOutput(value, bundle);
      return result.ok ? [] : result.issues.map((issue) => issue.path);
    };
    const mutate = (change: (proposal: Record<string, unknown>) => void): string[] => {
      const output = structuredClone(base) as unknown as {
        proposals: Record<string, unknown>[];
      };
      const first = output.proposals[0];
      if (first === undefined) {
        throw new Error('Expected one seeded proposal.');
      }
      change(first);
      return pathsOf(output);
    };

    expect(pathsOf({ ...base, extra: true })).toContain('extra');
    expect(pathsOf({})).toContain('proposals');
    expect(pathsOf({ proposals: 'nope' })).toContain('proposals');
    expect(pathsOf({ proposals: [null] })).toContain('proposals[0]');
    expect(
      mutate((proposal) => {
        proposal.kind = 'unknown';
      }),
    ).toContain('proposals[0].kind');
    expect(
      mutate((proposal) => {
        proposal.title = '   ';
      }),
    ).toContain('proposals[0].title');
    expect(
      mutate((proposal) => {
        proposal.title = 'x'.repeat(301);
      }),
    ).toContain('proposals[0].title');
    expect(
      mutate((proposal) => {
        proposal.change = [];
      }),
    ).toContain('proposals[0].change');
    expect(
      mutate((proposal) => {
        proposal.change = {};
      }),
    ).toContain('proposals[0].change');
    expect(
      mutate((proposal) => {
        proposal.evidenceEventIds = [];
      }),
    ).toContain('proposals[0].evidenceEventIds');
    expect(
      mutate((proposal) => {
        proposal.evidenceEventIds = ['fb-1', 'fb-1'];
      }),
    ).toContain('proposals[0].evidenceEventIds[1]');
    expect(
      mutate((proposal) => {
        proposal.evidenceEventIds = ['fb-unknown'];
      }),
    ).toContain('proposals[0].evidenceEventIds[0]');
    expect(
      mutate((proposal) => {
        Reflect.set(proposal, 'unexpected', true);
      }),
    ).toContain('proposals[0].unexpected');
  });
});

describe('proposal matching against rejected ideas (P13.05)', () => {
  it('matches by kind and normalized title or by canonical change', () => {
    const rejected = makeProposal('rejected-1', {
      kind: 'playbook',
      title: 'Highlight numbers in blue',
      change: { station: 'captions', rule: 'Use blue' },
    });
    expect(
      proposalsMatch(
        makeCandidate({ title: '  HIGHLIGHT   numbers in blue ', change: { other: true } }),
        rejected,
      ),
    ).toBe(true);
    expect(
      proposalsMatch(
        makeCandidate({
          title: 'Different wording',
          change: { rule: 'Use blue', station: 'captions' },
        }),
        rejected,
      ),
    ).toBe(true);
    expect(proposalsMatch(makeCandidate({ kind: 'preset', title: rejected.title }), rejected)).toBe(
      false,
    );
    expect(proposalsMatch(makeCandidate(), rejected)).toBe(false);
  });

  it('filters rejected and repeated candidates, keeping the first accepted one', () => {
    const rejected = makeProposal('rejected-1', {
      title: 'Highlight numbers in blue',
      change: { station: 'captions', rule: 'Highlight numbers in blue' },
      state: 'rejected',
    });
    const rejectedCandidate = makeCandidate({
      title: rejected.title,
      change: rejected.change,
    });
    const acceptedCandidate = makeCandidate();
    const duplicateCandidate = makeCandidate({ title: acceptedCandidate.title });
    const result = filterProposedChanges(
      [rejectedCandidate, acceptedCandidate, duplicateCandidate],
      [rejected],
    );
    expect(result.accepted).toEqual([acceptedCandidate]);
    expect(result.skipped).toEqual([
      { reason: 'rejected', proposal: rejectedCandidate },
      { reason: 'duplicate', proposal: duplicateCandidate },
    ]);
  });
});

describe('in-memory proposal store (P13.05)', () => {
  it('clones rows in and out, filters by format and rejects duplicate ids', async () => {
    const store = new InMemoryProposalStore();
    const first = makeProposal('proposal-1');
    const second = makeProposal('proposal-2', { formatId: 'format-2' });
    await store.insert(first);
    await store.insert(second);
    first.change = { mutated: true };
    expect((await store.findById('proposal-1'))?.change).toEqual({ rule: 'Rule from proposal-1' });
    expect((await store.list()).map((proposal) => proposal.id)).toEqual([
      'proposal-1',
      'proposal-2',
    ]);
    expect((await store.listByFormat('format-1')).map((proposal) => proposal.id)).toEqual([
      'proposal-1',
    ]);
    expect(await store.findById('missing')).toBeUndefined();
    const duplicate = await store
      .insert(makeProposal('proposal-1'))
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(duplicate).toBeInstanceOf(CutroomError);
  });
});
