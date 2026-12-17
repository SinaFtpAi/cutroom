import type { StationName, StationState } from '@cutwright/schema';

import type { EditState, FormatKind, FormatSummary, StationSummary } from '../api/client.js';
import { formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage, MessageKey } from '../i18n/messages.js';
import { formatDurationSeconds } from '../inbox/inbox.js';

/**
 * Edit page and new-edit rules (task P10.02): the station strip
 * reads in line order, a station waiting in a queue shows its
 * position and ETA, and a new edit needs a title, a project and a
 * format before it can be created.
 */

/**
 * Orders stations by their line ordinal. The input is not mutated.
 *
 * @param stations - The stations to order.
 * @returns A new ordered array.
 */
export function sortStationsByOrdinal(stations: readonly StationSummary[]): StationSummary[] {
  return [...stations].sort((first, second) => first.ordinal - second.ordinal);
}

/**
 * The station the page leads with: the first one awaiting approval,
 * else the first one not yet approved, else none (every station is
 * approved, or the edit has no stations).
 *
 * @param stations - The edit's stations, in any order.
 * @returns The current station, or undefined.
 */
export function currentStation(stations: readonly StationSummary[]): StationSummary | undefined {
  const ordered = sortStationsByOrdinal(stations);
  return (
    ordered.find((station) => station.state === 'awaiting-approval') ??
    ordered.find((station) => station.state !== 'approved')
  );
}

/**
 * The message key naming one station.
 *
 * @param name - The station name.
 * @returns Its catalogue key.
 */
export function stationNameLabelKey(name: StationName): MessageKey {
  switch (name) {
    case 'script':
      return 'station.nameScript';
    case 'takes':
      return 'station.nameTakes';
    case 'rough-cut':
      return 'station.nameRoughCut';
    case 'look':
      return 'station.nameLook';
    case 'captions':
      return 'station.nameCaptions';
    case 'graphics-sound':
      return 'station.nameGraphicsSound';
    case 'final':
      return 'station.nameFinal';
  }
}

/**
 * The message key naming one station state.
 *
 * @param state - The station state.
 * @returns Its catalogue key.
 */
export function stationStateLabelKey(state: StationState): MessageKey {
  switch (state) {
    case 'queued':
      return 'station.stateQueued';
    case 'drafting':
      return 'station.stateDrafting';
    case 'rendering':
      return 'station.stateRendering';
    case 'checking':
      return 'station.stateChecking';
    case 'awaiting-approval':
      return 'station.stateAwaitingApproval';
    case 'approved':
      return 'station.stateApproved';
    case 'changes-requested':
      return 'station.stateChangesRequested';
    case 'revising':
      return 'station.stateRevising';
  }
}

/**
 * The message key naming one edit state.
 *
 * @param state - The edit state.
 * @returns Its catalogue key.
 */
export function editStateLabelKey(state: EditState): MessageKey {
  switch (state) {
    case 'intake':
      return 'edits.stateIntake';
    case 'in-line':
      return 'edits.stateInLine';
    case 'done':
      return 'edits.stateDone';
    case 'archived':
      return 'edits.stateArchived';
  }
}

/**
 * The message key naming one format kind.
 *
 * @param kind - The format kind.
 * @returns Its catalogue key.
 */
export function formatKindLabelKey(kind: FormatKind): MessageKey {
  switch (kind) {
    case 'reel':
      return 'edits.kindReel';
    case 'story':
      return 'edits.kindStory';
    case 'youtube':
      return 'edits.kindYoutube';
  }
}

/**
 * How a format reads in the new-edit picker: its display name when
 * the instance gave one, else its creator and kind, else just its
 * kind.
 *
 * @param format - The format summary.
 * @param language - The language to write the kind in.
 * @returns The picker label.
 */
export function formatLabel(format: FormatSummary, language: AppLanguage): string {
  if (format.displayName !== null) {
    return format.displayName;
  }
  const kindText = translate(language, formatKindLabelKey(format.kind));
  return format.creatorSlug === null ? kindText : `${format.creatorSlug}, ${kindText}`;
}

/**
 * The queue text of a waiting station: its queue position and the
 * ETA until its draft runs, with whichever part the server sent. A
 * station that is not waiting in a queue has no such text.
 *
 * @param station - The station summary.
 * @param language - The language to write in.
 * @returns The queue text, or null.
 */
export function queueText(station: StationSummary, language: AppLanguage): string | null {
  const parts: string[] = [];
  if (station.queuePosition !== null) {
    parts.push(
      `${translate(language, 'edits.queuePosition')} ${formatNumber(station.queuePosition, language)}`,
    );
  }
  if (station.etaSeconds !== null) {
    parts.push(
      `${translate(language, 'edits.eta')} ${formatDurationSeconds(station.etaSeconds, language)}`,
    );
  }
  return parts.length === 0 ? null : parts.join(', ');
}

/**
 * What a person typed for a new edit.
 */
export interface NewEditInput {
  title: string;
  projectId: string;
  formatId: string;
}

/** The new-edit form field a validation problem belongs to. */
export type NewEditField = 'title' | 'project' | 'format';

/**
 * The first problem with a new edit a person typed, with the field
 * it belongs to, so the form marks only that field invalid (task
 * P10.10 fix round).
 */
export interface NewEditInputError {
  /** The failing form field. */
  field: NewEditField;
  /** The message key naming the problem. */
  message: MessageKey;
}

/**
 * The first problem with a new edit a person typed, checked in the
 * order the form asks (title, project, format), or null when the
 * edit can be created.
 *
 * @param input - The typed form values.
 * @returns The problem with its field, or null.
 */
export function validateNewEditInput(input: NewEditInput): NewEditInputError | null {
  if (input.title.trim() === '') {
    return { field: 'title', message: 'edits.titleRequired' };
  }
  if (input.projectId === '') {
    return { field: 'project', message: 'edits.projectRequired' };
  }
  if (input.formatId === '') {
    return { field: 'format', message: 'edits.formatRequired' };
  }
  return null;
}

/**
 * The deadline to send for a date picked in the new-edit form: the
 * end of that day in the person's own time zone, as an ISO instant. A
 * bare `new Date('YYYY-MM-DD')` reads the date as UTC midnight, the
 * very start of the day, so an edit due "today" in Tehran showed as
 * overdue all day. A value that is not a real calendar date (the
 * browser date input never sends one) gives undefined.
 *
 * @param dateValue - A date input value such as `2026-12-14`.
 * @returns The ISO instant of 23:59:59 local time that day, or undefined.
 */
export function deadlineFromDateInput(dateValue: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(dateValue);
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const endOfDay = new Date(year, month - 1, day, 23, 59, 59);
  // The Date constructor rolls an impossible day (February 31) into
  // the next month; such a value is refused instead.
  if (
    endOfDay.getFullYear() !== year ||
    endOfDay.getMonth() !== month - 1 ||
    endOfDay.getDate() !== day
  ) {
    return undefined;
  }
  return endOfDay.toISOString();
}
