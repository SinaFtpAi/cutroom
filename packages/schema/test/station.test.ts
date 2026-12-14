import { describe, expect, it } from 'vitest';

import {
  ActorSchema,
  NOTE_SCOPES,
  NoteInputSchema,
  NoteSchema,
  PROJECT_PRIORITIES,
  PROJECT_ROLES,
  ProjectPrioritySchema,
  ProjectRoleSchema,
  STATION_EVENT_KINDS,
  STATION_NAMES,
  STATION_STATES,
  StationEventKindSchema,
  StationNameSchema,
  StationStateSchema,
  isActor,
} from '../src/index.js';

/**
 * Contract-freeze tests for the station vocabulary (`plan/factory.md`
 * sections 3 to 3.2) and the actor string (`plan/architecture.md` section
 * 11). The lists are frozen: a change here needs a root ruling.
 */
describe('station vocabulary', () => {
  it('freezes the seven default stations in line order', () => {
    expect(STATION_NAMES).toEqual([
      'script',
      'takes',
      'rough-cut',
      'look',
      'captions',
      'graphics-sound',
      'final',
    ]);
    expect(StationNameSchema.safeParse('captions').success).toBe(true);
    expect(StationNameSchema.safeParse('colour').success).toBe(false);
  });

  it('freezes the eight station states of factory.md section 3.2', () => {
    expect(STATION_STATES).toEqual([
      'queued',
      'drafting',
      'rendering',
      'checking',
      'awaiting-approval',
      'approved',
      'changes-requested',
      'revising',
    ]);
    expect(StationStateSchema.safeParse('approved').success).toBe(true);
    expect(StationStateSchema.safeParse('done').success).toBe(false);
  });

  it('freezes the thirteen station event kinds', () => {
    expect(STATION_EVENT_KINDS).toHaveLength(13);
    expect(StationEventKindSchema.safeParse('invalidate').success).toBe(true);
    expect(StationEventKindSchema.safeParse('approved').success).toBe(false);
  });

  it('freezes the five note scopes', () => {
    expect(NOTE_SCOPES).toEqual(['range', 'frame', 'caption', 'take', 'station']);
  });
});

describe('NoteInputSchema', () => {
  it('accepts a range note with an end after its start', () => {
    const parsed = NoteInputSchema.parse({
      scope: 'range',
      startFrame: 120,
      endFrame: 240,
      topic: 'cut',
      text: '4 to 8 s drags, tighten',
    });
    expect(parsed).toEqual({
      scope: 'range',
      startFrame: 120,
      endFrame: 240,
      topic: 'cut',
      text: '4 to 8 s drags, tighten',
    });
  });

  it('accepts a whole-station note with no frames or ref', () => {
    expect(NoteInputSchema.safeParse({ scope: 'station', text: 'خیلی خوب' }).success).toBe(true);
  });

  it.each([
    [{ scope: 'range', endFrame: 10, text: 'x' }, 'startFrame'],
    [{ scope: 'range', startFrame: 10, text: 'x' }, 'endFrame'],
    [{ scope: 'range', startFrame: 10, endFrame: 10, text: 'x' }, 'endFrame'],
    [{ scope: 'frame', text: 'x' }, 'startFrame'],
    [{ scope: 'caption', text: 'x' }, 'ref'],
    [{ scope: 'take', text: 'x' }, 'ref'],
  ])('rejects %j at %s', (input, path) => {
    const result = NoteInputSchema.safeParse(input);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });

  it('rejects empty text, negative frames and unknown keys', () => {
    expect(NoteInputSchema.safeParse({ scope: 'station', text: '  ' }).success).toBe(false);
    expect(NoteInputSchema.safeParse({ scope: 'frame', startFrame: -1, text: 'x' }).success).toBe(
      false,
    );
    expect(NoteInputSchema.safeParse({ scope: 'station', text: 'x', colour: 'red' }).success).toBe(
      false,
    );
  });
});

describe('NoteSchema', () => {
  const storedNote = {
    id: '0193b0c4-7a2e-7c3d-8f00-000000000001',
    stationId: '0193b0c4-7a2e-7c3d-8f00-000000000002',
    authorId: '0193b0c4-7a2e-7c3d-8f00-000000000003',
    scope: 'caption',
    ref: 'line-3',
    text: 'highlight the number',
    resolvedByVersionId: null,
    createdAt: '2026-12-14T01:30:00+03:30',
  };

  it('accepts a stored caption note that is still open', () => {
    expect(NoteSchema.parse(storedNote)).toEqual(storedNote);
  });

  it('applies the same scope rules as the input', () => {
    expect(NoteSchema.safeParse({ ...storedNote, ref: undefined }).success).toBe(false);
  });

  it('rejects a time without an offset', () => {
    expect(NoteSchema.safeParse({ ...storedNote, createdAt: 'yesterday' }).success).toBe(false);
  });
});

describe('ActorSchema', () => {
  it.each(['user:0193b0c4', 'agent:run-17', 'server', 'import'])('accepts %s', (actor) => {
    expect(isActor(actor)).toBe(true);
    expect(ActorSchema.parse(actor)).toBe(actor);
  });

  it.each(['user:', 'agent: run', 'robot:1', 'Server', 42, undefined])('rejects %j', (actor) => {
    expect(isActor(actor)).toBe(false);
    expect(ActorSchema.safeParse(actor).success).toBe(false);
  });
});

describe('project vocabulary', () => {
  it('freezes the four roles and four priorities, most powerful and most urgent first', () => {
    expect(PROJECT_ROLES).toEqual(['owner', 'approver', 'operator', 'viewer']);
    expect(PROJECT_PRIORITIES).toEqual(['urgent', 'high', 'normal', 'low']);
    expect(ProjectRoleSchema.safeParse('admin').success).toBe(false);
    expect(ProjectPrioritySchema.safeParse('normal').success).toBe(true);
  });
});
