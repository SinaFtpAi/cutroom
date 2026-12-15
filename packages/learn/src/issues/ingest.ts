import type { IssueTableDeps } from './deps.js';
import { issueNotFound } from './errors.js';
import { makeIssueEvent } from './event.js';
import type { IssueEvent, IssueEventBuildInput } from './event.js';
import type { IssueRecordEventInput, SyncedIssueEventInput } from './inputs.js';
import type { IssueEventRow, IssueRow, RecordIssueEventResult } from './rows.js';
import type { IssueStore, IssueEventIngestRequest } from './store.js';
import { normaliseTimestamp } from './timestamps.js';
import { validateIssueFingerprint } from './validation.js';

/**
 * Bound event recorder used by the automatic source helpers; it is the
 * table's public `recordEvent` method so every source shares one ingest
 * path and one atomic store operation.
 */
export type RecordIssueEventHandler = (
  input: IssueRecordEventInput,
) => Promise<RecordIssueEventResult>;

/**
 * Builds the event-builder input from a table record input.
 *
 * @param input - Caller event fields.
 * @returns Fields for {@link makeIssueEvent}.
 */
function eventBuildInput(input: IssueRecordEventInput): IssueEventBuildInput {
  return {
    source: input.source,
    kind: input.kind,
    text: input.text,
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
    ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
    ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
    ...(input.editId === undefined ? {} : { edit: input.editId }),
    ...(input.runId === undefined ? {} : { run: input.runId }),
    ...(input.frame === undefined ? {} : { frame: input.frame }),
    ...(input.data === undefined ? {} : { data: { ...input.data } }),
  };
}

/**
 * Builds the event row stored beside one issue.
 *
 * @param built - Validated event with fingerprint and timestamp.
 * @param input - Caller fields that the coarser row keeps.
 * @returns Event row with an empty issue id for the store to fill.
 */
function eventRow(built: IssueEvent, input: IssueRecordEventInput): IssueEventRow {
  return {
    id: built.id,
    issueId: '',
    source: built.source,
    kind: built.kind,
    editId: input.editId ?? null,
    runId: input.runId ?? null,
    frame: input.frame ?? null,
    stillMedia: input.stillMedia ?? null,
    text: built.text,
    data: structuredClone(built.data),
    at: built.at,
  };
}

/**
 * Builds the candidate issue fields used when the fingerprint is new.
 *
 * @param input - Caller event fields.
 * @param built - Validated event.
 * @param fingerprint - Computed or client-supplied fingerprint.
 * @returns New issue fields without the id the store mints on insert.
 */
function newIssueTemplate(
  input: IssueRecordEventInput,
  built: IssueEvent,
  fingerprint: string,
): Omit<IssueRow, 'id'> {
  return {
    fingerprint,
    title: input.title ?? built.text,
    code: input.code ?? null,
    nodeKind: input.nodeKind ?? null,
    presetFamily: input.presetFamily ?? null,
    state: 'open',
    count: 1,
    firstSeen: built.at,
    lastSeen: built.at,
    verdictBy: null,
    verdictNote: null,
    fixCommit: null,
    fixTest: null,
    duplicateOf: null,
  };
}

/**
 * Builds the result for an already stored event id, keeping a repeated
 * push or sync batch idempotent without touching counts.
 *
 * @param store - Issue store to read the owning issue from.
 * @param existingEvent - Stored event row.
 * @returns The recording result with creation flags false.
 * @throws {IssueError} CR-E9801 when the stored event points at a missing issue.
 */
async function existingEventResult(
  store: IssueStore,
  existingEvent: IssueEventRow,
): Promise<RecordIssueEventResult> {
  const existingIssue = await store.getIssue(existingEvent.issueId);
  if (existingIssue === undefined) {
    throw issueNotFound(existingEvent.issueId, 'issue');
  }
  return {
    issue: existingIssue,
    event: existingEvent,
    createdIssue: false,
    createdEvent: false,
    reopenedAsRegressed: false,
  };
}

/**
 * Records one issue event through the atomic store operation: a new
 * fingerprint creates an open issue, a repeat increments count and
 * refreshes last seen, a repeat of a fixed issue reopens it as
 * regressed, and a duplicate fingerprint lands on its primary issue.
 *
 * @param deps - Store, clock and factories shared with the table.
 * @param input - Event fields supplied by the caller.
 * @returns The issue group, stored event and creation flags.
 * @throws {IssueError} CR-E4703 for an invalid event or fingerprint.
 */
export async function recordIssueEvent(
  deps: IssueTableDeps,
  input: IssueRecordEventInput,
): Promise<RecordIssueEventResult> {
  const id = input.id ?? deps.idFactory();
  const existingEvent = await deps.store.getEvent(id);
  if (existingEvent !== undefined) {
    return existingEventResult(deps.store, existingEvent);
  }
  const at = input.at === undefined ? deps.now().toISOString() : normaliseTimestamp(input.at);
  const built = makeIssueEvent(eventBuildInput(input), { id, at });
  const fingerprint =
    input.fingerprint === undefined
      ? built.fingerprint
      : validateIssueFingerprint(input.fingerprint);
  const request: IssueEventIngestRequest = {
    event: eventRow(built, input),
    newIssue: newIssueTemplate(input, built, fingerprint),
    issueIdFactory: deps.issueIdFactory,
  };
  const outcome = await deps.store.ingestEventAtomically(request);
  if (outcome.status === 'missingIssue') {
    throw issueNotFound(outcome.issueId, 'issue');
  }
  return {
    issue: outcome.issue,
    event: outcome.event,
    createdIssue: outcome.createdIssue,
    createdEvent: outcome.createdEvent,
    reopenedAsRegressed: outcome.reopenedAsRegressed,
  };
}

/**
 * Maps one P9.12 synced event input onto the table's record input.
 *
 * @param input - Synced event with client id and optional author.
 * @returns The record input for {@link recordIssueEvent}.
 */
function syncedRecordInput(input: SyncedIssueEventInput): IssueRecordEventInput {
  return {
    id: input.id,
    source: input.source ?? 'sync',
    kind: input.kind,
    text: input.text,
    ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
    ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
    ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
    ...(input.editId === undefined ? {} : { editId: input.editId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.frame === undefined ? {} : { frame: input.frame }),
    ...(input.stillMedia === undefined ? {} : { stillMedia: input.stillMedia }),
    ...(input.at === undefined ? {} : { at: input.at }),
    data: {
      ...(input.data ?? {}),
      ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
    },
  };
}

/**
 * Ingests one already-validated P9.12 standalone issue event into the
 * same table; a repeated event id keeps the first event.
 *
 * @param deps - Store, clock and factories shared with the table.
 * @param input - The synced event with its client id and fields.
 * @returns The recording result.
 */
export function recordSyncedIssueEvent(
  deps: IssueTableDeps,
  input: SyncedIssueEventInput,
): Promise<RecordIssueEventResult> {
  return recordIssueEvent(deps, syncedRecordInput(input));
}
