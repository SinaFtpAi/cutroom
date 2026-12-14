import { describe, expect, it } from 'vitest';

import {
  ISSUE_EVENT_SOURCES,
  ISSUE_REPORT_KINDS,
  IssueEventSchema,
  IssueEventSourceSchema,
  IssueReportKindSchema,
} from '../src/index.js';
import type { IssueEvent } from '../src/index.js';

/** A full valid issue event (architecture section 16) for schema tests. */
const fullEvent: IssueEvent = {
  id: '11111111-2222-4333-8444-555555555555',
  fingerprint: 'a'.repeat(64),
  source: 'run',
  kind: 'crash',
  code: 'CR-E4304',
  nodeKind: 'encode-final',
  edit: '/workspace/edits/reel-01',
  run: 'run-current',
  frame: 90,
  text: 'Node "encode" failed.',
  data: { node: 'encode', hint: 'Read the node error.' },
  at: '2026-12-14T10:00:00.000Z',
  pushedAt: '2026-12-14T11:00:00.000Z',
};

/** A minimal valid issue event: only the required fields are set. */
const minimalEvent: IssueEvent = {
  id: 'event-1',
  fingerprint: 'b'.repeat(64),
  source: 'agent',
  kind: 'slowed',
  text: 'The render took long.',
  data: {},
  at: '2026-12-14T10:00:00.000Z',
};

describe('issue event schema (P7.09, architecture section 16)', () => {
  it('lists the issue event sources of section 11', () => {
    expect(ISSUE_EVENT_SOURCES).toEqual(['run', 'qa', 'judge', 'agent', 'person', 'sync']);
    for (const source of ISSUE_EVENT_SOURCES) {
      expect(IssueEventSourceSchema.safeParse(source).success).toBe(true);
    }
    expect(IssueEventSourceSchema.safeParse('nobody').success).toBe(false);
  });

  it('lists the kit report kinds plus crash', () => {
    expect(ISSUE_REPORT_KINDS).toEqual([
      'slowed',
      'wrong',
      'missing',
      'conflict',
      'dead-weight',
      'idea',
      'crash',
    ]);
    for (const kind of ISSUE_REPORT_KINDS) {
      expect(IssueReportKindSchema.safeParse(kind).success).toBe(true);
    }
    expect(IssueReportKindSchema.safeParse('oops').success).toBe(false);
  });

  it('parses a full event and a minimal event', () => {
    expect(IssueEventSchema.parse(fullEvent)).toEqual(fullEvent);
    expect(IssueEventSchema.parse(minimalEvent)).toEqual(minimalEvent);
  });

  it('rejects malformed events', () => {
    const badEvents: unknown[] = [
      { ...minimalEvent, id: '' },
      { ...minimalEvent, fingerprint: 'not-a-hash' },
      { ...minimalEvent, fingerprint: 'A'.repeat(64) },
      { ...minimalEvent, source: 'nobody' },
      { ...minimalEvent, kind: 'oops' },
      { ...minimalEvent, code: 'E4304' },
      { ...minimalEvent, code: 'CR-X4304' },
      { ...minimalEvent, nodeKind: '' },
      { ...minimalEvent, edit: '' },
      { ...minimalEvent, run: '' },
      { ...minimalEvent, frame: -1 },
      { ...minimalEvent, frame: 1.5 },
      { ...minimalEvent, text: '' },
      { ...minimalEvent, data: [] },
      { ...minimalEvent, data: null },
      { ...minimalEvent, at: '' },
      { ...minimalEvent, surprise: true },
      { ...minimalEvent, id: undefined },
    ];
    for (const badEvent of badEvents) {
      expect(IssueEventSchema.safeParse(badEvent).success).toBe(false);
    }
  });

  it('requires data and text on every event', () => {
    const withoutData: Record<string, unknown> = { ...minimalEvent };
    delete withoutData.data;
    expect(IssueEventSchema.safeParse(withoutData).success).toBe(false);
    const withoutText: Record<string, unknown> = { ...minimalEvent };
    delete withoutText.text;
    expect(IssueEventSchema.safeParse(withoutText).success).toBe(false);
  });
});
