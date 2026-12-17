import type { FastifyReply } from 'fastify';

import { CutwrightError } from '@cutwright/core';

import type { RouteDefinition } from '../routes/route-table.js';
import { SYNC_EVENT_CONFLICT_CODE } from '../sync/store.js';
import type { SyncEventStore } from '../sync/index.js';
import { INTAKE_REFUSED_CODE, IntakeUploadStore } from '../intake/index.js';
import type { UploadRecord } from '../uploads/index.js';
import { sendEnvelope } from './http.js';

/**
 * Parsed issue-event body after the route schema accepts it (P9.12).
 * `edit`/`run` keep the frozen section 16 wire names here; the handler
 * maps them to the stored `editId`/`runId` column names.
 */
export interface IssueEventBody {
  id?: string;
  source: 'run' | 'qa' | 'judge' | 'agent' | 'person' | 'sync';
  kind: string;
  text: string;
  fingerprint?: string;
  code?: string;
  nodeKind?: string;
  edit?: string;
  run?: string;
  frame?: number;
  data?: Record<string, unknown>;
  at?: string;
}

/**
 * Parsed feedback-event body after the route schema accepts it (P9.12).
 * Its `authorId`, when present, is the client's unverified claim; the
 * handler never stores it as the verified author.
 */
export interface FeedbackEventBody {
  id?: string;
  kind: 'note' | 'direct-change' | 'redo' | 'approve';
  text: string;
  editId?: string;
  formatId?: string;
  station?: string;
  authorId?: string;
  range?: { start: number; end: number };
  topic?: string;
  responseDiff?: Record<string, unknown>;
  outcome?: 'approved-next' | 'changed-again' | 'pending';
  createdAt?: string;
}

/**
 * Handles `POST /api/issue-events` (architecture section 16) for the
 * sync client and the app's flag button. The client owns the event id,
 * so a push that resends after a lost acknowledgement stores nothing
 * new; without an id the store mints one. Only the id goes back: the
 * client marks the line `pushedAt` from it.
 *
 * @param route - The route being served (for the envelope command).
 * @param body - The validated request body.
 * @param authorId - Session user id that pushed or flagged the event.
 * @param store - Accepted-event store to insert through.
 * @param reply - The reply to send through.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply sent.
 */
export async function handleIssueEventCreate(
  route: RouteDefinition,
  body: IssueEventBody,
  authorId: string,
  store: SyncEventStore,
  reply: FastifyReply,
  startedAtMs: number,
): Promise<FastifyReply> {
  const { id: clientId, edit, run, data, ...fields } = body;
  // Audit B2: a non-UUID edit/run (an edit folder path from
  // `cutwright report --edit <dir>`) is preserved in `data` and omitted
  // from the id columns, so one such line cannot fail the push.
  const preservedData: Record<string, unknown> = { ...(data ?? {}) };
  let editId: string | undefined;
  let runId: string | undefined;
  if (edit !== undefined) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(edit)) {
      editId = edit;
    } else {
      preservedData.editPath ??= edit;
    }
  }
  if (run !== undefined) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(run)) {
      runId = run;
    } else {
      preservedData.runRef ??= run;
    }
  }
  let id: string;
  try {
    id = await store.insertIssueEvent({
      ...fields,
      ...(Object.keys(preservedData).length > 0 ? { data: preservedData } : {}),
      // Section 16 wire names map to the stored column names here, after
      // the boundary, so a core-shaped push is accepted verbatim.
      ...(editId !== undefined ? { editId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      authorId,
      ...(clientId !== undefined ? { id: clientId } : {}),
    });
  } catch (error) {
    if (error instanceof CutwrightError && error.finding.code === SYNC_EVENT_CONFLICT_CODE) {
      return sendEnvelope(reply, 409, route.id, undefined, [error.finding], startedAtMs);
    }
    throw error;
  }
  return sendEnvelope(reply, 200, route.id, { id }, [], startedAtMs);
}

/**
 * Handles `POST /api/feedback-events` (architecture section 11) with the
 * same client-owned id contract as {@link handleIssueEventCreate}: a
 * resent feedback line is stored once. The session user is always the
 * stored (verified) author: a body `authorId` is only the pushing
 * client's claim, so it is kept separately as an unverified claim and
 * can never attribute feedback to another account.
 *
 * @param route - The route being served (for the envelope command).
 * @param body - The validated request body.
 * @param sessionAuthorId - Session user id that ran the push.
 * @param store - Accepted-event store to insert through.
 * @param reply - The reply to send through.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply sent.
 */
export async function handleFeedbackEventCreate(
  route: RouteDefinition,
  body: FeedbackEventBody,
  sessionAuthorId: string,
  store: SyncEventStore,
  reply: FastifyReply,
  startedAtMs: number,
): Promise<FastifyReply> {
  const { id: clientId, authorId: claimedAuthorId, ...fields } = body;
  let id: string;
  try {
    id = await store.insertFeedbackEvent({
      ...fields,
      sessionAuthorId,
      ...(claimedAuthorId !== undefined ? { claimedAuthorId } : {}),
      ...(clientId !== undefined ? { id: clientId } : {}),
    });
  } catch (error) {
    if (error instanceof CutwrightError && error.finding.code === SYNC_EVENT_CONFLICT_CODE) {
      return sendEnvelope(reply, 409, route.id, undefined, [error.finding], startedAtMs);
    }
    throw error;
  }
  return sendEnvelope(reply, 200, route.id, { id }, [], startedAtMs);
}

/**
 * The upload store of a dev app with no intake configuration: a
 * completed upload whose edit has no intake plan (`CR-E9505`) stays
 * complete instead of failing the tus finalize, because the dev
 * server has no plan source to queue from. Any other intake failure
 * (a failed station write) still propagates, and an explicitly
 * injected intake service or store is never wrapped this way.
 */
export class DefaultIntakeUploadStore extends IntakeUploadStore {
  /**
   * Applies one patch, running intake on completion unless the edit
   * simply has no plan in the default store.
   *
   * @param tusId - The session id the patch belongs to.
   * @param patch - Bytes, hash or state to apply.
   * @returns The updated record.
   */
  override async update(
    tusId: string,
    patch: Partial<Pick<UploadRecord, 'bytesReceived' | 'mediaSha256' | 'state'>>,
  ): Promise<UploadRecord | undefined> {
    try {
      return await super.update(tusId, patch);
    } catch (error) {
      if (error instanceof CutwrightError && error.finding.code === INTAKE_REFUSED_CODE) {
        return this.getByTusId(tusId);
      }
      throw error;
    }
  }
}
