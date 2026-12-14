import { describe, expect, it } from 'vitest';

import {
  HOLD_IDLE_TIMEOUT_SECONDS,
  MAX_AUTO_FIX_ROUNDS,
  STATION_EVENT_KINDS,
  STATION_STATES,
  STATION_TRANSITIONS,
  changedOutputKeys,
  directChangeTarget,
  nextStationState,
} from '../src/index.js';
import type { DirectChange, StationEventKind, StationState } from '../src/index.js';

/**
 * Every (state, event) pair the table allows, as `[from, event, to]`.
 *
 * @returns The allowed transitions in table order.
 */
function allowedTransitions(): [StationState, StationEventKind, StationState][] {
  return STATION_STATES.flatMap((from) =>
    STATION_EVENT_KINDS.flatMap((event): [StationState, StationEventKind, StationState][] => {
      const to = nextStationState(from, event);
      return to === undefined ? [] : [[from, event, to]];
    }),
  );
}

/**
 * The states reachable from `start` by any allowed event.
 *
 * @param start - The state to walk from.
 * @returns Every reachable state, `start` included.
 */
function reachableFrom(start: StationState): Set<StationState> {
  const seen = new Set<StationState>([start]);
  const queue: StationState[] = [start];
  for (let state = queue.shift(); state !== undefined; state = queue.shift()) {
    for (const event of STATION_EVENT_KINDS) {
      const next = nextStationState(state, event);
      if (next !== undefined && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

/**
 * Runs a sequence of events from `queued`, failing on the first one the
 * table does not allow.
 *
 * @param events - Events in order.
 * @returns The state after the last event.
 */
function run(events: StationEventKind[]): StationState {
  let state: StationState = 'queued';
  for (const event of events) {
    const next = nextStationState(state, event);
    if (next === undefined) {
      throw new Error(`${event} is not allowed in ${state}`);
    }
    state = next;
  }
  return state;
}

describe('station state machine (factory.md section 3.2)', () => {
  it('has one row per state and only valid target states', () => {
    expect(Object.keys(STATION_TRANSITIONS).sort()).toEqual([...STATION_STATES].sort());
    for (const [, , to] of allowedTransitions()) {
      expect(STATION_STATES).toContain(to);
    }
  });

  it('reaches every state from queued', () => {
    expect([...reachableFrom('queued')].sort()).toEqual([...STATION_STATES].sort());
  });

  it('can reach approved from every state, so no station is stuck', () => {
    for (const state of STATION_STATES) {
      expect(reachableFrom(state).has('approved'), state).toBe(true);
    }
  });

  it('uses every event kind somewhere', () => {
    const used = new Set(allowedTransitions().map(([, event]) => event));
    expect([...used].sort()).toEqual([...STATION_EVENT_KINDS].sort());
  });

  it('lets a person approve, request changes or redo only a draft awaiting approval', () => {
    for (const event of ['approve', 'request-changes', 'direct-change'] as const) {
      const sources = allowedTransitions()
        .filter(([, candidate]) => candidate === event)
        .map(([from]) => from);
      expect(sources, event).toEqual(['awaiting-approval']);
    }
  });

  it('never lets an agent event approve a station', () => {
    const agentEvents: StationEventKind[] = [
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
      'checks-failed',
      'start-revision',
      'revised',
    ];
    for (const [, event, to] of allowedTransitions()) {
      if (agentEvents.includes(event)) {
        expect(to, event).not.toBe('approved');
      }
    }
  });

  it('runs the happy path to approved', () => {
    expect(run(['start-draft', 'drafted', 'rendered', 'checks-passed', 'approve'])).toBe(
      'approved',
    );
  });

  it('loops a failed check and a change request back through revising', () => {
    expect(
      run([
        'start-draft',
        'drafted',
        'rendered',
        'checks-failed',
        'revised',
        'rendered',
        'checks-passed',
        'request-changes',
        'start-revision',
        'revised',
        'rendered',
        'checks-passed',
        'approve',
      ]),
    ).toBe('approved');
  });

  it('reopens an approved station by invalidation or by a later note', () => {
    expect(nextStationState('approved', 'invalidate')).toBe('awaiting-approval');
    expect(nextStationState('approved', 'reopen')).toBe('changes-requested');
  });

  it('redoes from a draft or a change request, and re-renders a direct change', () => {
    expect(nextStationState('awaiting-approval', 'redo')).toBe('drafting');
    expect(nextStationState('changes-requested', 'redo')).toBe('drafting');
    expect(nextStationState('awaiting-approval', 'direct-change')).toBe('rendering');
  });

  it('refuses events the table does not list', () => {
    expect(nextStationState('queued', 'approve')).toBeUndefined();
    expect(nextStationState('approved', 'approve')).toBeUndefined();
    expect(nextStationState('rendering', 'checks-passed')).toBeUndefined();
  });

  it('freezes the fix rounds and the hold timeout', () => {
    expect(MAX_AUTO_FIX_ROUNDS).toBe(2);
    expect(HOLD_IDLE_TIMEOUT_SECONDS).toBe(600);
  });
});

describe('directChangeTarget', () => {
  it.each<[DirectChange, string]>([
    [{ kind: 'take', line: 'line-3', take: 'take-2' }, 'take:line-3'],
    [{ kind: 'caption-text', caption: 'cap-7', text: 'سلام' }, 'caption-text:cap-7'],
    [{ kind: 'cut-nudge', cut: 'seg-2.in', frames: -3 }, 'cut-nudge:seg-2.in'],
    [{ kind: 'cue-toggle', cue: 'card-1', enabled: false }, 'cue-toggle:card-1'],
  ])('keys %j as %s', (change, target) => {
    expect(directChangeTarget(change)).toBe(target);
  });

  it('gives two edits of one caption the same target, so they conflict', () => {
    expect(directChangeTarget({ kind: 'caption-text', caption: 'cap-7', text: 'a' })).toBe(
      directChangeTarget({ kind: 'caption-text', caption: 'cap-7', text: 'b' }),
    );
  });
});

describe('changedOutputKeys', () => {
  it('is empty when the re-plan produces the approved hashes', () => {
    expect(
      changedOutputKeys({ captions: 'aa', proxy: 'bb' }, { proxy: 'bb', captions: 'aa' }),
    ).toEqual([]);
  });

  it('lists changed, added and removed keys, sorted', () => {
    expect(
      changedOutputKeys(
        { proxy: 'bb', captions: 'aa', cues: 'cc' },
        { proxy: 'bb', captions: 'ff', stills: 'dd' },
      ),
    ).toEqual(['captions', 'cues', 'stills']);
  });
});
