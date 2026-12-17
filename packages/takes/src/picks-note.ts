import { FeedbackStore, makeFeedbackEvent } from '@cutwright/core';
import type { FeedbackStoreOptions } from '@cutwright/core';
import type { FeedbackEvent, FeedbackEventRange } from '@cutwright/schema';

/**
 * Station name stamped on every event these writers record: picks
 * changes and picks notes are made at the takes station, so the
 * learning loop can group them by station (architecture section 11,
 * `feedback_events.station`).
 */
export const PICKS_FEEDBACK_STATION = 'takes' as const;

/**
 * Options shared by the picks feedback writers: the store append
 * signal, plus id and timestamp overrides the event factory accepts
 * (tests pass fixed values).
 */
export interface PicksFeedbackOptions {
  /** Aborts the store append; the store then raises CR-E4705. */
  signal?: AbortSignal;
  /** Event id override; the factory mints a UUID when absent. */
  id?: string;
  /** Timestamp override; the factory stamps the recording time when absent. */
  at?: string;
}

/**
 * One picks change made on the picks page: the line whose take
 * changed, the take now picked, and the take it replaced when the
 * page knows it. `text` is free-form words for the change; when the
 * caller gives none, the writer synthesises one from the line and
 * take ids so the stored line always reads as a sentence.
 */
export interface PicksChangeInput {
  /** Edit folder or edit id the change belongs to, when known. */
  edit?: string;
  /** Format id the change belongs to, when known. */
  formatId?: string;
  /** Author id of the person who made the change, when known. */
  authorId?: string;
  /** Script line whose pick changed. */
  lineId: string;
  /** Take now picked for the line, when the change names one. */
  takeId?: string;
  /** Take the new pick replaced, when known. */
  previousTakeId?: string;
  /** Change text in plain words; synthesised from line and take when absent. */
  text?: string;
  /** Timeline frame range the change points at, when known. */
  range?: FeedbackEventRange;
}

/**
 * One note written on the picks page: the line it is about when it
 * has one, and the note text. A note without text records nothing,
 * so the core factory refuses it (CR-E4706).
 */
export interface PicksNoteInput {
  /** Edit folder or edit id the note belongs to, when known. */
  edit?: string;
  /** Format id the note belongs to, when known. */
  formatId?: string;
  /** Author id of the person who wrote the note, when known. */
  authorId?: string;
  /** Script line the note is about, when it has one; becomes the topic. */
  lineId?: string;
  /** Note topic; defaults to `lineId` when the caller gives none. */
  topic?: string;
  /** Note text, in plain words; must be non-blank. */
  text: string;
  /** Timeline frame range the note points at, when known. */
  range?: FeedbackEventRange;
}

/**
 * Maps writer options onto the store append options.
 *
 * @param options - Writer options, when given.
 * @returns Store options carrying only the signal, when set.
 */
function storeOptionsFrom(options: PicksFeedbackOptions | undefined): FeedbackStoreOptions {
  return options?.signal === undefined ? {} : { signal: options.signal };
}

/**
 * Maps writer options onto the event factory overrides.
 *
 * @param options - Writer options, when given.
 * @returns Factory overrides carrying only the fields that were set.
 */
function factoryOptionsFrom(options: PicksFeedbackOptions | undefined): {
  id?: string;
  at?: string;
} {
  return {
    ...(options?.id === undefined ? {} : { id: options.id }),
    ...(options?.at === undefined ? {} : { at: options.at }),
  };
}

/**
 * Records one picks change as one standalone feedback event: builds a
 * `direct-change` event at the takes station whose topic is the
 * script line and whose `responseDiff` names the line, the take now
 * picked and the take it replaced, then appends it as one line to
 * `<workspace>/.cutwright/feedback.jsonl` (task P7.10 done criteria).
 * When the caller gives no text, the writer synthesises one sentence
 * from the line and take ids.
 *
 * @param workspaceDirectory - Workspace folder owning `.cutwright`.
 * @param change - The picks change to record.
 * @param options - Append signal and event id/timestamp overrides.
 * @returns The recorded event.
 * @throws {CutwrightError} CR-E4706 when the change does not satisfy
 *   the section 11 schema; CR-E4705 when the append fails.
 */
export async function recordPicksChange(
  workspaceDirectory: string,
  change: PicksChangeInput,
  options?: PicksFeedbackOptions,
): Promise<FeedbackEvent> {
  const responseDiff: Record<string, unknown> = {
    lineId: change.lineId,
    ...(change.takeId === undefined ? {} : { takeId: change.takeId }),
    ...(change.previousTakeId === undefined ? {} : { previousTakeId: change.previousTakeId }),
  };
  const text =
    change.text ??
    (change.takeId === undefined
      ? `Changed the pick for line ${change.lineId}.`
      : `Picked take ${change.takeId} for line ${change.lineId}.`);
  const event = makeFeedbackEvent(
    {
      kind: 'direct-change',
      station: PICKS_FEEDBACK_STATION,
      topic: change.lineId,
      text,
      responseDiff,
      ...(change.edit === undefined ? {} : { edit: change.edit }),
      ...(change.formatId === undefined ? {} : { formatId: change.formatId }),
      ...(change.authorId === undefined ? {} : { authorId: change.authorId }),
      ...(change.range === undefined ? {} : { range: change.range }),
    },
    factoryOptionsFrom(options),
  );
  await new FeedbackStore(workspaceDirectory).append(event, storeOptionsFrom(options));
  return event;
}

/**
 * Records one picks note as one standalone feedback event: builds a
 * `note` event at the takes station (topic defaults to the script
 * line the note is about) and appends it as one line to
 * `<workspace>/.cutwright/feedback.jsonl`. The core factory refuses a
 * note with blank text (CR-E4706) before anything is written.
 *
 * @param workspaceDirectory - Workspace folder owning `.cutwright`.
 * @param note - The picks note to record.
 * @param options - Append signal and event id/timestamp overrides.
 * @returns The recorded event.
 * @throws {CutwrightError} CR-E4706 when the note text is blank or the
 *   event fails the section 11 schema; CR-E4705 when the append fails.
 */
export async function recordPicksNote(
  workspaceDirectory: string,
  note: PicksNoteInput,
  options?: PicksFeedbackOptions,
): Promise<FeedbackEvent> {
  const topic = note.topic ?? note.lineId;
  const event = makeFeedbackEvent(
    {
      kind: 'note',
      station: PICKS_FEEDBACK_STATION,
      text: note.text,
      ...(topic === undefined ? {} : { topic }),
      ...(note.edit === undefined ? {} : { edit: note.edit }),
      ...(note.formatId === undefined ? {} : { formatId: note.formatId }),
      ...(note.authorId === undefined ? {} : { authorId: note.authorId }),
      ...(note.range === undefined ? {} : { range: note.range }),
    },
    factoryOptionsFrom(options),
  );
  await new FeedbackStore(workspaceDirectory).append(event, storeOptionsFrom(options));
  return event;
}
