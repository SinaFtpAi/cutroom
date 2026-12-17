import type { FrameRange } from '@cutwright/core';
import type { DirectChange, StationHold } from '../contracts/stations.js';
import type {
  Actor,
  Note,
  StationEventKind,
  StationKind,
  StationName,
  StationState,
} from '@cutwright/schema';

/**
 * One edit known to the station service (P9.09): the project it belongs
 * to (the event-stream audience), its kind and frame rate, and the head
 * of its version chain. Projects and edits themselves are created by
 * P9.11; this record is the station line's view of one edit once intake
 * hands it to the line.
 */
export interface StationEditRecord {
  /** Stable edit id (UUID). */
  id: string;
  /** Owning project id; station events stream to its members. */
  projectId: string;
  /** Human title of the edit. */
  title: string;
  /** Edit kind, which picks the default station line. */
  kind: StationKind;
  /** Owning format id, when known, for feedback events. */
  formatId?: string | null | undefined;
  /** Frame rate of the edit, for direct-change frame math at the edge. */
  fps: number;
  /** Id of the newest `edit_versions` row, or null before the first. */
  latestVersionId: string | null;
  /** When the edit entered the station line (ISO 8601). */
  createdAt: string;
}

/**
 * One station row (`stations`, section 11): its line position, current
 * state of the factory section 3.2 machine, the draft and approved
 * versions, and the output hashes stored on approval for invalidation.
 */
export interface StationRecord {
  /** Stable station id (UUID). */
  id: string;
  /** Owning edit id. */
  editId: string;
  /** Owning project id, denormalised here so events need no edit lookup. */
  projectId: string;
  /** Station name (`script`, `takes`, ...). */
  name: StationName;
  /** Position in the line, 0-based. */
  ordinal: number;
  /** Current state of the section 3.2 machine. */
  state: StationState;
  /** Assigned person id, or null when any approver may take it. */
  assigneeId: string | null;
  /** Draft `edit_versions` row id, or null before the first draft. */
  draftVersionId: string | null;
  /** Approved `edit_versions` row id, stored on approval. */
  approvedVersionId: string | null;
  /** Asset key to SHA-256 of this station's output, stored on approval. */
  outputHashes: Readonly<Record<string, string>>;
  /** Automatic fix rounds already spent on the current draft. */
  rounds: number;
  /** When the station row was created (ISO 8601). */
  createdAt: string;
}

/**
 * One `edit_versions` row: every write to an edit is a new version with
 * parent, author and reason (factory section 2), never an edit in place.
 */
export interface StationVersionRecord {
  /** Stable version id (UUID). */
  id: string;
  /** Owning edit id. */
  editId: string;
  /** Parent version id, or null for the first version. */
  parentId: string | null;
  /** SHA-256 of the canonical spec JSON. */
  specSha256: string;
  /** The full edit spec as written. */
  spec: Record<string, unknown>;
  /** Who wrote it: a person, an agent run, the server, or an import. */
  author: Actor;
  /** One line saying why this version exists. */
  reason: string;
  /** When the version was written (ISO 8601). */
  createdAt: string;
}

/**
 * One `station_events` row: every state change with who, when and why.
 * Only the creating row carries a null `fromState` and `event` (the
 * table's CHECK enforces the pair); the contract's stream shape never
 * carries that row, so this record widens `event` to nullable here where
 * the database row is the truth.
 */
export interface StationEventRecord {
  /** Stable event id (UUID). */
  id: string;
  /** Station the event belongs to. */
  stationId: string;
  /** Previous state, null only on the creating row. */
  fromState: StationState | null;
  /** State after the event. */
  toState: StationState;
  /** What caused the move, null only on the creating row. */
  event: StationEventKind | null;
  /** Who caused it: a person, an agent run, the server, or an import. */
  actor: Actor;
  /** One line: the redo reason, the note summary, the invalidating change. */
  reason: string;
  /** Changed frame ranges for invalidate and direct-change; else null. */
  changedRanges: FrameRange[] | null;
  /** When the change happened (ISO 8601). */
  at: string;
}

/**
 * One finished hold, kept so the inbox can learn review time from real
 * hold durations (P9.11): a hold ends when released, expires after its
 * idle timeout, or is taken over. Times are ISO 8601.
 */
export interface StationHoldHistoryRecord {
  /** Station the hold belonged to. */
  stationId: string;
  /** Account that held the station. */
  userId: string;
  /** When the hold was acquired. */
  acquiredAt: string;
  /** When the hold ended (release, expiry instant or takeover). */
  endedAt: string;
  /** What ended the hold. */
  endedBy: 'released' | 'expired' | 'taken-over';
}

/**
 * One applied direct change, kept so a second person changing the same
 * target is shown the first one's result and asked to confirm
 * (factory section 4a).
 */
export interface DirectChangeRecord {
  /** Stable record id (UUID). */
  id: string;
  /** Station the change was applied at. */
  stationId: string;
  /** Owning edit id. */
  editId: string;
  /** Author account id, without the `user:` actor prefix. */
  authorId: string;
  /** The target key from `directChangeTarget`. */
  target: string;
  /** The change itself, as applied. */
  change: DirectChange;
  /** The edit version the change wrote. */
  versionId: string;
  /** When the change was applied (ISO 8601). */
  at: string;
  /** True when this change overwrote another person's change on purpose. */
  confirmed: boolean;
}

/**
 * The persistence the station service needs. The PostgreSQL tables of
 * section 11 (`stations`, `station_events`, `station_holds`, `notes`,
 * `edit_versions`) replace the in-memory indexes when the `packages/db`
 * queries land, exactly as the account and upload stores did in P9.03
 * and P9.06; the service logic above this interface does not change.
 */
export interface StationStore {
  /** Stores one edit entering the line. */
  saveEdit(record: StationEditRecord): Promise<StationEditRecord>;
  /** Finds one edit by id. */
  getEdit(editId: string): Promise<StationEditRecord | undefined>;
  /** Lists every edit record. */
  listEdits(): Promise<StationEditRecord[]>;
  /** Stores one station row (create or update). */
  saveStation(record: StationRecord): Promise<StationRecord>;
  /** Finds one station by id. */
  getStation(stationId: string): Promise<StationRecord | undefined>;
  /** Lists one edit's stations in line order. */
  listStationsForEdit(editId: string): Promise<StationRecord[]>;
  /** Lists every stored station (the inbox source reads across edits). */
  listAllStations(): Promise<StationRecord[]>;
  /** Stores one edit version. */
  saveVersion(record: StationVersionRecord): Promise<StationVersionRecord>;
  /** Finds one edit version by id. */
  getVersion(versionId: string): Promise<StationVersionRecord | undefined>;
  /** Lists one edit's versions in write order. */
  listVersionsForEdit(editId: string): Promise<StationVersionRecord[]>;
  /** Appends one station event. */
  appendEvent(record: StationEventRecord): Promise<StationEventRecord>;
  /** Lists one station's events in append order. */
  listEventsForStation(stationId: string): Promise<StationEventRecord[]>;
  /** Stores the (single) hold of one station. */
  saveHold(hold: StationHold): Promise<void>;
  /** Finds the hold of one station, expired or not. */
  getHold(stationId: string): Promise<StationHold | undefined>;
  /** Removes the hold of one station. */
  deleteHold(stationId: string): Promise<void>;
  /** Lists every current hold, for the expiry sweep. */
  listHold(): Promise<StationHold[]>;
  /** Appends one finished hold to the history. */
  appendHoldHistory(record: StationHoldHistoryRecord): Promise<void>;
  /** Lists every finished hold in end order (review-time samples). */
  listHoldHistory(): Promise<StationHoldHistoryRecord[]>;
  /** Stores one note. */
  saveNote(note: Note): Promise<Note>;
  /** Lists one station's notes in write order. */
  listNotesForStation(stationId: string): Promise<Note[]>;
  /** Marks every open note of one station resolved by one version. */
  resolveNotesForStation(stationId: string, versionId: string): Promise<void>;
  /**
   * Marks only the named open notes of one station resolved by one
   * version (direct changes resolve the notes naming their own target,
   * never every note on the station).
   */
  resolveNotesById(stationId: string, versionId: string, noteIds: readonly string[]): Promise<void>;
  /** Appends one applied direct-change record. */
  appendDirectChange(record: DirectChangeRecord): Promise<DirectChangeRecord>;
  /** Lists one station's applied direct changes in write order. */
  listDirectChangesForStation(stationId: string): Promise<DirectChangeRecord[]>;
}

/**
 * Deep-copies one stored value so callers can never mutate the store's
 * records (a spec handed to a draft must not rewrite history).
 *
 * @param value - The value to copy.
 * @returns The copy.
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Process-local station store for tests and the dev server: records die
 * with the process, like the account, upload and media stores before it.
 */
export class InMemoryStationStore implements StationStore {
  /** Edits by id. */
  readonly #edits = new Map<string, StationEditRecord>();
  /** Stations by id. */
  readonly #stations = new Map<string, StationRecord>();
  /** Versions by edit id, in write order. */
  readonly #versions = new Map<string, StationVersionRecord[]>();
  /** Events by station id, in append order. */
  readonly #events = new Map<string, StationEventRecord[]>();
  /** Holds by station id; one holder per station at a time. */
  readonly #holds = new Map<string, StationHold>();
  /** Finished holds in end order. */
  readonly #holdHistory: StationHoldHistoryRecord[] = [];
  /** Notes by station id, in write order. */
  readonly #notes = new Map<string, Note[]>();
  /** Direct-change records by station id, in write order. */
  readonly #directChanges = new Map<string, DirectChangeRecord[]>();

  /** Stores one edit. */
  saveEdit(record: StationEditRecord): Promise<StationEditRecord> {
    this.#edits.set(record.id, clone(record));
    return Promise.resolve(clone(record));
  }

  /** Finds one edit by id. */
  getEdit(editId: string): Promise<StationEditRecord | undefined> {
    const found = this.#edits.get(editId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists every edit record. */
  listEdits(): Promise<StationEditRecord[]> {
    return Promise.resolve(clone([...this.#edits.values()]));
  }

  /** Stores one station. */
  saveStation(record: StationRecord): Promise<StationRecord> {
    this.#stations.set(record.id, clone(record));
    return Promise.resolve(clone(record));
  }

  /** Finds one station by id. */
  getStation(stationId: string): Promise<StationRecord | undefined> {
    const found = this.#stations.get(stationId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists one edit's stations in line order. */
  listStationsForEdit(editId: string): Promise<StationRecord[]> {
    const stations = [...this.#stations.values()]
      .filter((station) => station.editId === editId)
      .sort((left, right) => left.ordinal - right.ordinal);
    return Promise.resolve(clone(stations));
  }

  /** Lists every stored station in creation order. */
  listAllStations(): Promise<StationRecord[]> {
    return Promise.resolve(clone([...this.#stations.values()]));
  }

  /** Stores one edit version at the end of its edit's chain. */
  saveVersion(record: StationVersionRecord): Promise<StationVersionRecord> {
    const versions = this.#versions.get(record.editId) ?? [];
    versions.push(clone(record));
    this.#versions.set(record.editId, versions);
    return Promise.resolve(clone(record));
  }

  /** Finds one edit version by id, scanning because ids are the rare lookup. */
  getVersion(versionId: string): Promise<StationVersionRecord | undefined> {
    for (const versions of this.#versions.values()) {
      for (const version of versions) {
        if (version.id === versionId) {
          return Promise.resolve(clone(version));
        }
      }
    }
    return Promise.resolve(undefined);
  }

  /** Lists one edit's versions in write order. */
  listVersionsForEdit(editId: string): Promise<StationVersionRecord[]> {
    return Promise.resolve(clone(this.#versions.get(editId) ?? []));
  }

  /** Appends one station event. */
  appendEvent(record: StationEventRecord): Promise<StationEventRecord> {
    const events = this.#events.get(record.stationId) ?? [];
    events.push(clone(record));
    this.#events.set(record.stationId, events);
    return Promise.resolve(clone(record));
  }

  /** Lists one station's events in append order. */
  listEventsForStation(stationId: string): Promise<StationEventRecord[]> {
    return Promise.resolve(clone(this.#events.get(stationId) ?? []));
  }

  /** Stores the hold of one station. */
  saveHold(hold: StationHold): Promise<void> {
    this.#holds.set(hold.stationId, clone(hold));
    return Promise.resolve();
  }

  /** Finds the hold of one station. */
  getHold(stationId: string): Promise<StationHold | undefined> {
    const found = this.#holds.get(stationId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Removes the hold of one station. */
  deleteHold(stationId: string): Promise<void> {
    this.#holds.delete(stationId);
    return Promise.resolve();
  }

  /** Lists every current hold. */
  listHold(): Promise<StationHold[]> {
    return Promise.resolve(clone([...this.#holds.values()]));
  }

  /** Appends one finished hold to the history. */
  appendHoldHistory(record: StationHoldHistoryRecord): Promise<void> {
    this.#holdHistory.push(clone(record));
    return Promise.resolve();
  }

  /** Lists every finished hold in end order. */
  listHoldHistory(): Promise<StationHoldHistoryRecord[]> {
    return Promise.resolve(clone(this.#holdHistory));
  }

  /** Stores one note. */
  saveNote(note: Note): Promise<Note> {
    const notes = this.#notes.get(note.stationId) ?? [];
    notes.push(clone(note));
    this.#notes.set(note.stationId, notes);
    return Promise.resolve(clone(note));
  }

  /** Lists one station's notes in write order. */
  listNotesForStation(stationId: string): Promise<Note[]> {
    return Promise.resolve(clone(this.#notes.get(stationId) ?? []));
  }

  /** Marks every open note of one station resolved by one version. */
  resolveNotesForStation(stationId: string, versionId: string): Promise<void> {
    for (const note of this.#notes.get(stationId) ?? []) {
      note.resolvedByVersionId ??= versionId;
    }
    return Promise.resolve();
  }

  /** Marks only the named open notes of one station resolved by one version. */
  resolveNotesById(
    stationId: string,
    versionId: string,
    noteIds: readonly string[],
  ): Promise<void> {
    const wanted = new Set(noteIds);
    for (const note of this.#notes.get(stationId) ?? []) {
      if (wanted.has(note.id)) {
        note.resolvedByVersionId ??= versionId;
      }
    }
    return Promise.resolve();
  }

  /** Appends one applied direct-change record. */
  appendDirectChange(record: DirectChangeRecord): Promise<DirectChangeRecord> {
    const records = this.#directChanges.get(record.stationId) ?? [];
    records.push(clone(record));
    this.#directChanges.set(record.stationId, records);
    return Promise.resolve(clone(record));
  }

  /** Lists one station's applied direct changes in write order. */
  listDirectChangesForStation(stationId: string): Promise<DirectChangeRecord[]> {
    return Promise.resolve(clone(this.#directChanges.get(stationId) ?? []));
  }
}
