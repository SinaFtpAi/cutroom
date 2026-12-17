import type { FrameRange } from '@cutwright/core';
import type { Actor, Note, StationEventKind, StationName, StationState } from '@cutwright/schema';

/**
 * The station contract (P9.09, `plan/factory.md` sections 3 to 3.2 and
 * 4a): the state machine, holds, notes, direct changes and invalidation
 * events. Frozen by the contract freeze so P10 (the app) and P12 (agents)
 * build against it while P9.09 implements it; changing a shape needs a
 * root ruling in `plan/decisions.md`.
 *
 * The station, state and note vocabulary lives in `@cutwright/schema`,
 * because `app` may import only `schema` and `agents` sits below `server`
 * in the package direction; it is re-exported here so server code has one
 * import.
 */
export {
  NOTE_SCOPES,
  NOTE_TOPICS,
  NoteInputSchema,
  NoteSchema,
  STATION_EVENT_KINDS,
  STATION_NAMES,
  STATION_STATES,
  StationEventKindSchema,
  StationNameSchema,
  StationStateSchema,
} from '@cutwright/schema';
export type {
  Actor,
  Note,
  NoteInput,
  NoteScope,
  NoteTopic,
  StationEventKind,
  StationName,
  StationState,
} from '@cutwright/schema';

/**
 * The state machine of `plan/factory.md` section 3.2, as data:
 * `STATION_TRANSITIONS[from][event]` is the next state, and a missing
 * entry means the event is not allowed in that state (the server answers
 * it with a finding, never a silent no-op).
 *
 * ```
 * queued -> drafting -> rendering -> checking -> awaiting-approval -> approved
 *                           ^            | checks-failed       |  request-changes
 *                           |            v                      v
 *                           +------- revising <---------- changes-requested
 * ```
 *
 * The diagram in `factory.md` draws the revision arrow back towards
 * `drafting`; `revising` is that agent work, so it leaves for `rendering`
 * exactly as `drafting` does, and `redo` is the way back to `drafting`.
 *
 * The events (`STATION_EVENT_KINDS` in `@cutwright/schema`):
 * - `start-draft`: a drafter (the manual drafter until P12, then the
 *   station agent) takes the queued station.
 * - `drafted`: the draft spec is written; its render starts.
 * - `rendered`: the proxy (or, at `final`, the full render) is done.
 * - `checks-passed`: lint, QA and the judge passed, or the automatic fix
 *   rounds ran out ({@link MAX_AUTO_FIX_ROUNDS}) and the draft is shown
 *   with its findings marked, never hidden.
 * - `checks-failed`: a check failed and a fix round is left; the agent
 *   revises.
 * - `approve`, `request-changes`, `redo`: a person's decision
 *   (`plan/factory.md` section 3.1). `redo` throws the draft away.
 * - `direct-change`: a person's small exact change (take, caption text,
 *   cut nudge, cue toggle) is applied and the affected range re-renders.
 * - `start-revision`: the agent takes the requested changes.
 * - `revised`: the revision is written; its render starts.
 * - `invalidate`: a later change altered this approved station's output
 *   hashes; it goes back for approval of the changed ranges only (F-123).
 * - `reopen`: a note at a later station names this approved one.
 */
export const STATION_TRANSITIONS: Readonly<
  Record<StationState, Readonly<Partial<Record<StationEventKind, StationState>>>>
> = {
  queued: { 'start-draft': 'drafting' },
  drafting: { drafted: 'rendering' },
  rendering: { rendered: 'checking' },
  checking: { 'checks-passed': 'awaiting-approval', 'checks-failed': 'revising' },
  'awaiting-approval': {
    approve: 'approved',
    'request-changes': 'changes-requested',
    redo: 'drafting',
    'direct-change': 'rendering',
  },
  'changes-requested': { 'start-revision': 'revising', redo: 'drafting' },
  revising: { revised: 'rendering' },
  approved: { invalidate: 'awaiting-approval', reopen: 'changes-requested' },
};

/**
 * How many times a failed check goes back to the agent before a person
 * sees the draft with its findings marked (`plan/factory.md` section 3.2).
 */
export const MAX_AUTO_FIX_ROUNDS = 2;

/**
 * The next state after `event` in state `from`.
 *
 * @param from - The station's current state.
 * @param event - The event that happened.
 * @returns The next state, or `undefined` when the event is not allowed
 * in `from`.
 */
export function nextStationState(
  from: StationState,
  event: StationEventKind,
): StationState | undefined {
  return STATION_TRANSITIONS[from][event];
}

/**
 * One row of `station_events`: every state change, with who, when and
 * why, so the history of each edit is complete (`plan/factory.md` section
 * 3.2). Ids are UUID v7 strings; `at` is an ISO 8601 time.
 */
export interface StationEvent {
  id: string;
  stationId: string;
  /** `null` only for the row that creates the station in `queued`. */
  fromState: StationState | null;
  toState: StationState;
  event: StationEventKind;
  actor: Actor;
  /** One line: the redo reason, the note summary, the invalidating change. */
  reason: string;
  /** The changed ranges for `invalidate` and `direct-change`; else `null`. */
  changedRanges: FrameRange[] | null;
  at: string;
}

/**
 * A person's soft lock on a station (`station_holds`). One person holds a
 * station at a time; others see who and may take it over with a visible
 * notice. Times are ISO 8601.
 */
export interface StationHold {
  stationId: string;
  userId: string;
  acquiredAt: string;
  renewedAt: string;
  /** `renewedAt` plus {@link HOLD_IDLE_TIMEOUT_SECONDS}. */
  expiresAt: string;
}

/**
 * A hold expires after 10 minutes without activity from its holder
 * (`plan/factory.md` section 4a; P9.09b).
 */
export const HOLD_IDLE_TIMEOUT_SECONDS = 600;

/**
 * A small exact change that needs no agent (`plan/factory.md` section
 * 3.1), applied to a new `edit_versions` row and re-planned.
 */
export type DirectChange =
  | { kind: 'take'; line: string; take: string }
  | { kind: 'caption-text'; caption: string; text: string }
  | { kind: 'cut-nudge'; cut: string; frames: number }
  | { kind: 'cue-toggle'; cue: string; enabled: boolean };

/**
 * One direct change kind.
 */
export type DirectChangeKind = DirectChange['kind'];

/**
 * The thing a direct change edits. Two direct changes with the same
 * target from two people conflict: the second is shown the first one's
 * result and asked to confirm (`plan/factory.md` section 4a).
 *
 * @param change - A direct change.
 * @returns A stable key such as `caption-text:line-3`.
 */
export function directChangeTarget(change: DirectChange): string {
  switch (change.kind) {
    case 'take':
      return `take:${change.line}`;
    case 'caption-text':
      return `caption-text:${change.caption}`;
    case 'cut-nudge':
      return `cut-nudge:${change.cut}`;
    case 'cue-toggle':
      return `cue-toggle:${change.cue}`;
  }
}

/**
 * A station's output hashes (`stations.output_hashes`): asset key to
 * SHA-256, stored on approval. Invalidation compares them with a re-plan.
 */
export type StationOutputHashes = Readonly<Record<string, string>>;

/**
 * The asset keys whose hash differs between an approved station's stored
 * output hashes and a re-plan's, including keys present on one side only.
 * A non-empty result reopens that station only (F-123).
 *
 * @param approved - Hashes stored when the station was approved.
 * @param replanned - Hashes the re-planned edit would produce.
 * @returns The changed asset keys, sorted.
 */
export function changedOutputKeys(
  approved: StationOutputHashes,
  replanned: StationOutputHashes,
): string[] {
  const keys = new Set([...Object.keys(approved), ...Object.keys(replanned)]);
  return [...keys].filter((key) => approved[key] !== replanned[key]).sort();
}

/**
 * The event-stream messages for stations, holds and notes (P9.08 sends
 * them, P10 shows them). Names follow `<noun>.<past-verb>`
 * (`plan/architecture.md` section 20).
 */
export type StationStreamEvent =
  | { type: 'station.changed'; edit: string; event: StationEvent }
  | {
      type: 'station.invalidated';
      edit: string;
      station: string;
      name: StationName;
      changedKeys: string[];
      changedRanges: FrameRange[];
    }
  | { type: 'hold.acquired'; edit: string; hold: StationHold }
  | { type: 'hold.renewed'; edit: string; hold: StationHold }
  | { type: 'hold.released'; edit: string; station: string; userId: string }
  | { type: 'hold.expired'; edit: string; station: string; userId: string }
  | { type: 'hold.taken-over'; edit: string; hold: StationHold; previousUserId: string }
  | { type: 'note.added'; edit: string; station: string; note: Note }
  | { type: 'note.resolved'; edit: string; station: string; noteId: string; versionId: string };
