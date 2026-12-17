import { NoteInputSchema } from '@cutwright/schema';
import type { Note, NoteInput, NoteTopic, StationName, StationState } from '@cutwright/schema';

import type { ApiFinding } from '../api/findings.js';
import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { translateStation } from './messages.js';
import { streamRanges } from './stream.js';
import type { StationStreamEventView } from './stream.js';
import type {
  DraftFindingView,
  JudgeProblemView,
  StationFrameRange,
  StationHoldView,
  StationSummary,
} from './types.js';

/**
 * The pure station frame state and rules (task P10.03): holds and
 * presence, the notes panel order and resolve state, which station
 * actions the frozen transitions allow, changed ranges after an
 * invalidation, frame links for findings and judge problems, and the
 * keyboard shortcuts of design spec section 12. The React frame
 * (`./StationFrame.tsx`) renders this state; the async calls live in
 * `./actions.ts`; stream payloads are parsed in `./stream.ts` and
 * applied here, so a second browser converges on the same state
 * without a reload.
 */

/**
 * What the frame tells the viewer about a station state change that
 * matters (design spec section 8: motion is never the only signal).
 */
export interface StationFrameNotice {
  kind: 'holdTakenOver' | 'holdExpired' | 'holdReleased';
  /** The holder the notice is about: the new holder on a takeover. */
  userId?: string;
  /** The previous holder, on a takeover. */
  previousUserId?: string;
}

/**
 * The frame state one viewer sees for one station.
 */
export interface StationFrameState {
  viewerId: string;
  stationId: string;
  stationName: StationName;
  stationState: StationState;
  rounds: number;
  hold: StationHoldView | null;
  notes: Note[];
  changedRanges: StationFrameRange[];
  invalidated: boolean;
  notice: StationFrameNotice | null;
  actionFindings: ApiFinding[];
}

/**
 * Input for {@link createStationFrameState}.
 */
export interface CreateStationFrameStateInput {
  viewerId: string;
  station: StationSummary;
  hold?: StationHoldView | null;
  notes?: readonly Note[];
  changedRanges?: readonly StationFrameRange[];
}

/**
 * Builds the initial frame state from the station row and whatever
 * the caller already loaded (hold, notes, invalidation ranges).
 *
 * @param input - Viewer, station and loaded frame data.
 * @returns The initial state.
 */
export function createStationFrameState(input: CreateStationFrameStateInput): StationFrameState {
  const changedRanges = mergeFrameRanges(input.changedRanges ?? []);
  return {
    viewerId: input.viewerId,
    stationId: input.station.id,
    stationName: input.station.name,
    stationState: input.station.state,
    rounds: input.station.rounds,
    hold: input.hold ?? null,
    notes: [...(input.notes ?? [])],
    changedRanges,
    invalidated: changedRanges.length > 0,
    notice: null,
    actionFindings: [],
  };
}

/**
 * What can happen to the frame state: a person's own action result, or
 * a live stream event already translated by
 * {@link applyStationStreamEvent}.
 */
export type StationFrameAction =
  | { type: 'stationLoaded'; station: StationSummary }
  | { type: 'holdAcquired'; hold: StationHoldView }
  | { type: 'holdRenewed'; hold: StationHoldView }
  | { type: 'holdReleased'; stationId: string; userId: string }
  | { type: 'holdExpired'; stationId: string; userId: string }
  | { type: 'holdTakenOver'; hold: StationHoldView; previousUserId: string }
  | { type: 'noteAdded'; note: Note }
  | { type: 'noteResolved'; noteId: string; versionId: string }
  | { type: 'approveSucceeded'; stationState?: StationState }
  | { type: 'changesRequestedSucceeded' }
  | { type: 'redoSucceeded' }
  | { type: 'actionSucceeded' }
  | { type: 'actionFailed'; findings: readonly ApiFinding[] };

/**
 * Advances the frame state. An action for another station, a replayed
 * note and a resolve for an unknown note leave the state untouched
 * (same reference), because the stream resumes with `Last-Event-ID`
 * replays and several stations share one stream.
 *
 * @param state - The current frame state.
 * @param action - The action to apply.
 * @returns The next frame state.
 */
export function stationFrameReducer(
  state: StationFrameState,
  action: StationFrameAction,
): StationFrameState {
  switch (action.type) {
    case 'stationLoaded':
      return action.station.id === state.stationId
        ? {
            ...state,
            stationName: action.station.name,
            stationState: action.station.state,
            rounds: action.station.rounds,
          }
        : state;
    case 'holdAcquired':
    case 'holdRenewed':
      if (action.hold.stationId !== state.stationId) {
        return state;
      }
      return {
        ...state,
        hold: action.hold,
        // Taking the hold myself ends any expiry or takeover notice.
        notice: action.hold.userId === state.viewerId ? null : state.notice,
      };
    case 'holdReleased':
      if (action.stationId !== state.stationId || state.hold?.userId !== action.userId) {
        return state;
      }
      return {
        ...state,
        hold: null,
        notice:
          action.userId === state.viewerId ? null : { kind: 'holdReleased', userId: action.userId },
      };
    case 'holdExpired':
      if (action.stationId !== state.stationId || state.hold?.userId !== action.userId) {
        return state;
      }
      return {
        ...state,
        hold: null,
        notice: { kind: 'holdExpired', userId: action.userId },
      };
    case 'holdTakenOver':
      if (action.hold.stationId !== state.stationId) {
        return state;
      }
      return {
        ...state,
        hold: action.hold,
        notice: {
          kind: 'holdTakenOver',
          previousUserId: action.previousUserId,
          userId: action.hold.userId,
        },
      };
    case 'noteAdded':
      if (action.note.stationId !== state.stationId) {
        return state;
      }
      if (state.notes.some((note) => note.id === action.note.id)) {
        return state;
      }
      return { ...state, notes: [...state.notes, action.note], actionFindings: [] };
    case 'noteResolved': {
      if (!state.notes.some((note) => note.id === action.noteId)) {
        return state;
      }
      return {
        ...state,
        notes: state.notes.map((note) =>
          note.id === action.noteId ? { ...note, resolvedByVersionId: action.versionId } : note,
        ),
      };
    }
    case 'approveSucceeded':
      // Approving an invalidated station re-covers its changed
      // ranges, so none of them stay highlighted afterwards.
      return {
        ...state,
        stationState: action.stationState ?? 'approved',
        changedRanges: [],
        invalidated: false,
        actionFindings: [],
      };
    case 'changesRequestedSucceeded':
      return { ...state, stationState: 'changes-requested', actionFindings: [] };
    case 'redoSucceeded':
      // A redo throws the draft away; the next draft is a new round
      // and no earlier invalidation range belongs to it.
      return {
        ...state,
        stationState: 'drafting',
        rounds: state.rounds + 1,
        changedRanges: [],
        invalidated: false,
        actionFindings: [],
      };
    case 'actionSucceeded':
      return state.actionFindings.length === 0 ? state : { ...state, actionFindings: [] };
    case 'actionFailed':
      return { ...state, actionFindings: [...action.findings] };
  }
}

/**
 * Applies one parsed stream event to the frame state. Events for
 * another station leave the state untouched (same reference).
 *
 * @param state - The current frame state.
 * @param event - One parsed station stream event.
 * @returns The next frame state.
 */
export function applyStationStreamEvent(
  state: StationFrameState,
  event: StationStreamEventView,
): StationFrameState {
  switch (event.type) {
    case 'station.changed': {
      if (event.event.stationId !== state.stationId) {
        return state;
      }
      const isApprove = event.event.event === 'approve';
      const isRedo = event.event.event === 'redo';
      // A stream approve after an invalidation re-covers the changed
      // ranges, exactly like the local approve path above. A stream
      // redo throws the draft away the same way (audit #5b m4): no
      // earlier invalidation range belongs to the new round, and the
      // round count advances like the local redo path.
      const changed =
        isApprove || isRedo
          ? []
          : event.event.event === 'invalidate'
            ? mergeFrameRanges([...state.changedRanges, ...streamRanges(event.event.changedRanges)])
            : state.changedRanges;
      return {
        ...state,
        stationState: event.event.toState,
        rounds: isRedo ? state.rounds + 1 : state.rounds,
        changedRanges: changed,
        invalidated:
          isApprove || isRedo
            ? false
            : changed.length > 0
              ? state.invalidated || event.event.event === 'invalidate'
              : false,
      };
    }
    case 'station.invalidated':
      if (event.station !== state.stationId) {
        return state;
      }
      // An approved station whose output changed goes back to
      // awaiting approval for the changed ranges only (F-123).
      return {
        ...state,
        stationState: 'awaiting-approval',
        changedRanges: mergeFrameRanges([...state.changedRanges, ...event.changedRanges]),
        invalidated: true,
      };
    case 'hold.acquired':
      return stationFrameReducer(state, { type: 'holdAcquired', hold: event.hold });
    case 'hold.renewed':
      return stationFrameReducer(state, { type: 'holdRenewed', hold: event.hold });
    case 'hold.released':
      return stationFrameReducer(state, {
        type: 'holdReleased',
        stationId: event.station,
        userId: event.userId,
      });
    case 'hold.expired':
      return stationFrameReducer(state, {
        type: 'holdExpired',
        stationId: event.station,
        userId: event.userId,
      });
    case 'hold.taken-over':
      return stationFrameReducer(state, {
        type: 'holdTakenOver',
        hold: event.hold,
        previousUserId: event.previousUserId,
      });
    case 'note.added':
      return stationFrameReducer(state, { type: 'noteAdded', note: event.note });
    case 'note.resolved':
      return event.station === state.stationId
        ? stationFrameReducer(state, {
            type: 'noteResolved',
            noteId: event.noteId,
            versionId: event.versionId,
          })
        : state;
  }
}

/**
 * Whether a hold has expired at `now`. An unparseable expiry counts
 * as expired: the server sends ISO times, and a hold whose end cannot
 * be read must not lock everyone else out forever.
 *
 * @param hold - The hold to check.
 * @param now - The current time.
 * @returns True when the hold has expired.
 */
function isHoldExpired(hold: StationHoldView, now: Date): boolean {
  const expiresAtMs = Date.parse(hold.expiresAt);
  return Number.isNaN(expiresAtMs) || expiresAtMs <= now.getTime();
}

/**
 * The viewer's relation to the current hold.
 */
export type HoldDerivation =
  { kind: 'none' } | { kind: 'mine' | 'theirs'; hold: StationHoldView; expired: boolean };

/**
 * Derives who holds the station for the viewer, and whether that hold
 * has expired. Colour or wording alone never carries this: the frame
 * renders the derivation as a sentence plus a take-over button.
 *
 * @param state - The frame state.
 * @param now - The current time.
 * @returns The hold derivation.
 */
export function deriveHold(state: StationFrameState, now: Date): HoldDerivation {
  if (state.hold === null) {
    return { kind: 'none' };
  }
  return {
    kind: state.hold.userId === state.viewerId ? 'mine' : 'theirs',
    hold: state.hold,
    expired: isHoldExpired(state.hold, now),
  };
}

/**
 * Whether the viewer may take the hold now: the station is free, or
 * the other person's hold has expired (factory section 4a: a takeover
 * after expiry, with a visible notice). A live hold by someone else
 * and one's own hold both refuse.
 *
 * @param state - The frame state.
 * @param now - The current time.
 * @returns True when taking the hold is allowed.
 */
export function canTakeHold(state: StationFrameState, now: Date): boolean {
  const derivation = deriveHold(state, now);
  return derivation.kind === 'none' || (derivation.kind === 'theirs' && derivation.expired);
}

/**
 * One person present at the station for the presence line.
 */
export interface PresenceEntry {
  userId: string;
  isViewer: boolean;
  isHolder: boolean;
}

/**
 * The people present at the station: the holder first (when there is
 * one), then the other user ids the caller supplies (watchers), each
 * once. The frame renders names from its user-name map and falls back
 * to the id.
 *
 * @param state - The frame state.
 * @param additionalUserIds - Other present user ids, holder excluded
 * automatically when repeated.
 * @returns The presence entries in display order.
 */
export function presenceForState(
  state: StationFrameState,
  additionalUserIds: readonly string[] = [],
): PresenceEntry[] {
  const entries: PresenceEntry[] = [];
  const seen = new Set<string>();
  if (state.hold !== null) {
    entries.push({
      userId: state.hold.userId,
      isViewer: state.hold.userId === state.viewerId,
      isHolder: true,
    });
    seen.add(state.hold.userId);
  }
  for (const userId of additionalUserIds) {
    if (seen.has(userId)) {
      continue;
    }
    seen.add(userId);
    entries.push({ userId, isViewer: userId === state.viewerId, isHolder: false });
  }
  return entries;
}

/**
 * Merges frame ranges into sorted, disjoint, end-exclusive ranges:
 * fractions truncate to whole frames (frames are integers, C3),
 * negative starts clamp to 0, empty or non-finite ranges drop, and
 * overlapping or directly adjacent ranges merge.
 *
 * @param ranges - The ranges to merge, in any order.
 * @returns The merged ranges sorted by start.
 */
export function mergeFrameRanges(ranges: readonly StationFrameRange[]): StationFrameRange[] {
  const cleaned: StationFrameRange[] = [];
  for (const range of ranges) {
    if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) {
      continue;
    }
    const start = Math.max(0, Math.trunc(range.start));
    const end = Math.trunc(range.end);
    if (end > start) {
      cleaned.push({ start, end });
    }
  }
  cleaned.sort((first, second) => first.start - second.start || first.end - second.end);
  const merged: StationFrameRange[] = [];
  for (const range of cleaned) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * Whether the frozen transitions allow approve from this state
 * (`awaiting-approval` only, `STATION_TRANSITIONS` of the server
 * contract).
 *
 * @param state - The frame state.
 * @returns True when approve is allowed.
 */
export function canApproveStation(state: StationFrameState): boolean {
  return state.stationState === 'awaiting-approval';
}

/**
 * Whether the frozen transitions allow request changes from this
 * state (`awaiting-approval` only).
 *
 * @param state - The frame state.
 * @returns True when request changes is allowed.
 */
export function canRequestChangesStation(state: StationFrameState): boolean {
  return state.stationState === 'awaiting-approval';
}

/**
 * Whether the frozen transitions allow redo from this state
 * (`awaiting-approval` or `changes-requested`).
 *
 * @param state - The frame state.
 * @returns True when redo is allowed.
 */
export function canRedoStation(state: StationFrameState): boolean {
  return state.stationState === 'awaiting-approval' || state.stationState === 'changes-requested';
}

/**
 * Whether approving this station needs the one confirmation the app
 * allows: only final, which marks the edit done and writes its final
 * version (design spec section 7, constitution C13).
 *
 * @param stationName - The station name.
 * @returns True only for `final`.
 */
export function approveNeedsConfirmation(stationName: StationName): boolean {
  return stationName === 'final';
}

/**
 * The station after `currentStationId` in the edit's station order
 * (ordinal order when every station carries one, else the given
 * order), or `undefined` after the last station.
 *
 * @param stations - The edit's stations.
 * @param currentStationId - The station to move on from.
 * @returns The next station, if any.
 */
export function nextStationAfter(
  stations: readonly StationSummary[],
  currentStationId: string,
): StationSummary | undefined {
  const allHaveOrdinal = stations.every((station) => station.ordinal !== undefined);
  const ordered = allHaveOrdinal
    ? [...stations].sort((first, second) => (first.ordinal ?? 0) - (second.ordinal ?? 0))
    : stations;
  const index = ordered.findIndex((station) => station.id === currentStationId);
  return index === -1 ? undefined : ordered[index + 1];
}

/**
 * The notes panel order: by creation time, then by id, so a live note
 * never jumps position between renders. Resolved notes stay in the
 * list (design spec section 7: resolve state is shown, never hidden).
 *
 * @param notes - The stored notes.
 * @returns A sorted copy.
 */
export function sortNotesForPanel(notes: readonly Note[]): Note[] {
  return [...notes].sort((first, second) => {
    const firstTime = Date.parse(first.createdAt);
    const secondTime = Date.parse(second.createdAt);
    if (!Number.isNaN(firstTime) && !Number.isNaN(secondTime) && firstTime !== secondTime) {
      return firstTime - secondTime;
    }
    if (first.createdAt !== second.createdAt) {
      return first.createdAt < second.createdAt ? -1 : 1;
    }
    return first.id < second.id ? -1 : first.id > second.id ? 1 : 0;
  });
}

/**
 * Whether a note has been answered by a revision version.
 *
 * @param note - The stored note.
 * @returns True when `resolvedByVersionId` is set.
 */
export function isNoteResolved(note: Note): boolean {
  return note.resolvedByVersionId !== null;
}

/**
 * Parses a note a person wrote through the frozen note schema, so the
 * frame and the server agree on what a valid scope needs (a range
 * note needs both frames, a caption note needs its line id).
 *
 * @param input - The candidate note fields.
 * @returns The parsed note input, or a refusal.
 */
export function parseNoteInput(input: unknown): { ok: true; value: NoteInput } | { ok: false } {
  const parsed = NoteInputSchema.safeParse(input);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}

/**
 * Builds the whole-station note the frame's rail form sends (range
 * notes belong to the timeline of P10.04, which supplies its frames).
 *
 * @param text - The note text in Persian or English.
 * @param topic - The optional topic.
 * @returns The note input, text trimmed.
 */
export function buildStationScopeNoteInput(text: string, topic?: NoteTopic): NoteInput {
  return {
    scope: 'station',
    text: text.trim(),
    ...(topic === undefined ? {} : { topic }),
  };
}

/**
 * Validates a redo reason: required, one line (design spec section
 * 7: redo takes its one-line reason in the rail field).
 *
 * @param text - The reason as typed.
 * @returns The trimmed reason, or a refusal.
 */
export function validateRedoReason(text: string): { ok: true; reason: string } | { ok: false } {
  const reason = text.trim();
  if (reason === '' || /[\r\n]/u.test(reason)) {
    return { ok: false };
  }
  return { ok: true, reason };
}

/**
 * The frame a finding links to: its single frame, else the start of
 * its range, else nothing (the finding renders unlinked).
 *
 * @param finding - The draft finding.
 * @returns The seek frame, if any.
 */
export function seekFrameForFinding(finding: DraftFindingView): number | undefined {
  return finding.frame ?? finding.startFrame;
}

/**
 * The frame a judge problem links to: its single frame, else the
 * start of its range, else nothing.
 *
 * @param problem - The judge problem.
 * @returns The seek frame, if any.
 */
export function seekFrameForJudgeProblem(problem: JudgeProblemView): number | undefined {
  return problem.frame ?? problem.startFrame;
}

/**
 * Sorts draft findings by their linked frame (frameless findings
 * last), then code and message for a stable order.
 *
 * @param findings - The draft findings.
 * @returns A sorted copy.
 */
export function sortDraftFindings(findings: readonly DraftFindingView[]): DraftFindingView[] {
  return [...findings].sort((first, second) => {
    const firstFrame = seekFrameForFinding(first) ?? Number.POSITIVE_INFINITY;
    const secondFrame = seekFrameForFinding(second) ?? Number.POSITIVE_INFINITY;
    if (firstFrame !== secondFrame) {
      return firstFrame - secondFrame;
    }
    if (first.code !== second.code) {
      return first.code < second.code ? -1 : 1;
    }
    return first.message < second.message ? -1 : first.message > second.message ? 1 : 0;
  });
}

/**
 * Sorts judge problems by their linked frame (frameless problems
 * last), then message for a stable order.
 *
 * @param problems - The judge problems.
 * @returns A sorted copy.
 */
export function sortJudgeProblems(problems: readonly JudgeProblemView[]): JudgeProblemView[] {
  return [...problems].sort((first, second) => {
    const firstFrame = seekFrameForJudgeProblem(first) ?? Number.POSITIVE_INFINITY;
    const secondFrame = seekFrameForJudgeProblem(second) ?? Number.POSITIVE_INFINITY;
    if (firstFrame !== secondFrame) {
      return firstFrame - secondFrame;
    }
    return first.message < second.message ? -1 : first.message > second.message ? 1 : 0;
  });
}

/**
 * A frame range in words for the language: `Frames 96 to 192` in
 * English, Persian digits for Persian (constitution C8).
 *
 * @param range - The frame range.
 * @param language - The language to write in.
 * @returns The label.
 */
export function frameRangeLabel(range: StationFrameRange, language: AppLanguage): string {
  return translateStation(language, 'station.frameRange', {
    start: formatNumber(range.start, language),
    end: formatNumber(range.end, language),
  });
}

/**
 * The position label of a finding or judge problem: its range when it
 * carries both frames, else its single frame, else nothing.
 *
 * @param position - The frame position fields.
 * @param language - The language to write in.
 * @returns The label, or undefined when the item names no frame.
 */
export function framePositionLabel(
  position: { frame?: number; startFrame?: number; endFrame?: number },
  language: AppLanguage,
): string | undefined {
  if (position.startFrame !== undefined && position.endFrame !== undefined) {
    return frameRangeLabel({ start: position.startFrame, end: position.endFrame }, language);
  }
  const frame = position.frame ?? position.startFrame;
  return frame === undefined
    ? undefined
    : translateStation(language, 'station.frame', { frame: formatNumber(frame, language) });
}

/**
 * The round count in words for the station head, always visible
 * (design spec section 8).
 *
 * @param rounds - The station's round count.
 * @param language - The language to write in.
 * @returns The label.
 */
export function roundCountLabel(rounds: number, language: AppLanguage): string {
  return translateStation(language, 'station.round', {
    count: formatNumber(rounds, language),
  });
}

/**
 * The fields of a keyboard event the shortcut map reads, structural
 * so tests and the browser handler share one shape.
 */
export interface StationKeyEventLike {
  key: string;
  /**
   * The physical key (`KeyboardEvent.code`, such as `KeyA`), the same
   * on every layout. Used when `key` is not a Latin letter, so the
   * shortcuts still work with a Persian layout active.
   */
  code?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  /** True when a text field, textarea, select or editable element has focus. */
  targetIsField?: boolean;
}

/**
 * The station context a shortcut needs beyond the key itself.
 */
export interface StationShortcutContext {
  stationName: StationName;
  stationState: StationState;
  /** Whether a next station exists for the viewer to move to. */
  hasNextStation: boolean;
  /**
   * Whether a station action is in flight. No shortcut fires while it
   * is, so a second `A` press cannot send a duplicate approve.
   */
  busy?: boolean;
}

/**
 * One station shortcut the frame acts on.
 */
export type StationShortcut =
  'approve' | 'approveFinal' | 'requestChanges' | 'newNote' | 'nextStation';

/**
 * The lowercase Latin letter one key event stands for: `key` itself
 * when it is a single Latin letter, else the letter of a `KeyX`
 * physical code (a non-Latin layout such as Persian), else `key`
 * unchanged (named keys such as `Enter`).
 *
 * @param event - The key event fields.
 * @returns The letter, or the raw key when no letter applies.
 */
function shortcutLetter(event: StationKeyEventLike): string {
  if (/^[a-z]$/iu.test(event.key)) {
    return event.key.toLowerCase();
  }
  const physical = /^Key([A-Z])$/u.exec(event.code ?? '');
  if (physical?.[1] !== undefined && event.key.length === 1) {
    return physical[1].toLowerCase();
  }
  return event.key;
}

/**
 * Maps a keyboard event to a station shortcut (design spec section
 * 12, confirmed for P10.03): `A` approves (never at final, where
 * `Ctrl+Enter` opens the final confirmation), `R` requests changes by
 * focusing the note field, `N` starts a new note, and
 * `Alt+ArrowRight` moves to the next station once this one is
 * approved. No shortcut fires while a field has focus, while a key
 * repeats, while an action is in flight, or with a modifier held, so
 * typing a letter in Persian or English never approves a station by
 * accident. The letter is read from `key` when it is a Latin letter
 * (so `A` is the key labelled A on any Latin layout) and otherwise
 * from the physical `code`, so with a Persian layout active the A key
 * (`ش`, code `KeyA`) still approves.
 *
 * @param event - The key event fields.
 * @param context - The station the frame is showing.
 * @returns The shortcut, or undefined when the key is not one.
 */
export function stationShortcutForKey(
  event: StationKeyEventLike,
  context: StationShortcutContext,
): StationShortcut | undefined {
  if (event.targetIsField === true || event.repeat === true || context.busy === true) {
    return undefined;
  }
  const awaitingApproval = context.stationState === 'awaiting-approval';
  if (event.ctrlKey === true || event.metaKey === true) {
    return event.key === 'Enter' && context.stationName === 'final' && awaitingApproval
      ? 'approveFinal'
      : undefined;
  }
  if (event.altKey === true) {
    return event.key === 'ArrowRight' &&
      context.stationState === 'approved' &&
      context.hasNextStation
      ? 'nextStation'
      : undefined;
  }
  const letter = shortcutLetter(event);
  if (letter === 'a') {
    return awaitingApproval && context.stationName !== 'final' ? 'approve' : undefined;
  }
  if (letter === 'r') {
    return awaitingApproval ? 'requestChanges' : undefined;
  }
  if (letter === 'n') {
    return awaitingApproval ? 'newNote' : undefined;
  }
  return undefined;
}
