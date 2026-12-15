import { IssueTable } from '../src/issues/index.js';
import type {
  IssueActor,
  IssueRecordEventInput,
  IssueTableOptions,
  RecordIssueEventResult,
} from '../src/issues/index.js';

/** Fixed clock start for deterministic issue times. */
export const BASE_TIME = '2026-12-15T09:00:00.000Z';

/** Owner actor used by verdict tests. */
export const OWNER_ACTOR: IssueActor = { userId: 'owner-1', role: 'owner' };

/** Non-owner actor used by the idea owner-verdict rule. */
export const APPROVER_ACTOR: IssueActor = { userId: 'approver-1', role: 'approver' };

/**
 * Builds an issue table with deterministic ids and a moving clock.
 *
 * @param options - Optional overrides for the table factories and clock.
 * @returns The table.
 */
export function makeTable(options: IssueTableOptions = {}): IssueTable {
  let tick = 0;
  let eventCount = 0;
  let issueCount = 0;
  return new IssueTable({
    now: () => new Date(Date.parse(BASE_TIME) + tick++ * 1000),
    idFactory: () => `evt-${String(++eventCount)}`,
    issueIdFactory: () => `issue-${String(++issueCount)}`,
    ...options,
  });
}

/**
 * Records one simple issue event for a test.
 *
 * @param table - Table to record into.
 * @param overrides - Fields to replace on the default event.
 * @returns The recorded result.
 */
export async function record(
  table: IssueTable,
  overrides: Partial<IssueRecordEventInput> = {},
): Promise<RecordIssueEventResult> {
  return table.recordEvent({
    source: 'run',
    kind: 'crash',
    text: 'Node "encode" failed.',
    code: 'CR-E4304',
    nodeKind: 'encode',
    at: BASE_TIME,
    ...overrides,
  });
}
