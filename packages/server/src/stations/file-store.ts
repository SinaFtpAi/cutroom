import { z } from 'zod';

import {
  ActorSchema,
  NoteSchema,
  STATION_KINDS,
  StationEventKindSchema,
  StationNameSchema,
  StationStateSchema,
} from '@cutwright/schema';
import type { Note } from '@cutwright/schema';

import type { StationHold } from '../contracts/stations.js';
import { JsonFileStore, upsertBy } from '../local/json-file.js';
import type {
  DirectChangeRecord,
  StationEditRecord,
  StationEventRecord,
  StationHoldHistoryRecord,
  StationRecord,
  StationStore,
  StationVersionRecord,
} from './store.js';

/** Serialized edit record schema (section 11 `edits`). */
const StationEditRecordSchema = z.strictObject({
  id: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  kind: z.enum(STATION_KINDS),
  formatId: z.string().min(1).nullable().optional(),
  fps: z.number().positive(),
  latestVersionId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

/** Serialized station row schema. */
const StationRecordSchema = z.strictObject({
  id: z.string().min(1),
  editId: z.string().min(1),
  projectId: z.string().min(1),
  name: StationNameSchema,
  ordinal: z.number().int().nonnegative(),
  state: StationStateSchema,
  assigneeId: z.string().min(1).nullable(),
  draftVersionId: z.string().min(1).nullable(),
  approvedVersionId: z.string().min(1).nullable(),
  outputHashes: z.record(z.string(), z.string()),
  rounds: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
});

/** Serialized edit version row schema. */
const StationVersionRecordSchema = z.strictObject({
  id: z.string().min(1),
  editId: z.string().min(1),
  parentId: z.string().min(1).nullable(),
  specSha256: z.string().regex(/^[0-9a-f]{64}$/),
  spec: z.record(z.string(), z.unknown()),
  author: ActorSchema,
  reason: z.string(),
  createdAt: z.string().min(1),
});

/** One half-open frame range stored on a station event. */
const FrameRangeSchema = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});

/** Serialized station event row schema. */
const StationEventRecordSchema = z.strictObject({
  id: z.string().min(1),
  stationId: z.string().min(1),
  fromState: StationStateSchema.nullable(),
  toState: StationStateSchema,
  event: StationEventKindSchema.nullable(),
  actor: ActorSchema,
  reason: z.string(),
  changedRanges: z.array(FrameRangeSchema).nullable(),
  at: z.string().min(1),
});

/** Serialized station hold schema. */
const StationHoldSchema = z.strictObject({
  stationId: z.string().min(1),
  userId: z.string().min(1),
  acquiredAt: z.string().min(1),
  renewedAt: z.string().min(1),
  expiresAt: z.string().min(1),
});

/** Serialized finished-hold history row schema. */
const StationHoldHistoryRecordSchema = z.strictObject({
  stationId: z.string().min(1),
  userId: z.string().min(1),
  acquiredAt: z.string().min(1),
  endedAt: z.string().min(1),
  endedBy: z.enum(['released', 'expired', 'taken-over']),
});

/** Serialized direct-change record schema. */
const DirectChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('take'), line: z.string(), take: z.string() }),
  z.strictObject({ kind: z.literal('caption-text'), caption: z.string(), text: z.string() }),
  z.strictObject({ kind: z.literal('cut-nudge'), cut: z.string(), frames: z.number().int() }),
  z.strictObject({ kind: z.literal('cue-toggle'), cue: z.string(), enabled: z.boolean() }),
]);

/** Serialized direct-change history row schema. */
const DirectChangeRecordSchema = z.strictObject({
  id: z.string().min(1),
  stationId: z.string().min(1),
  editId: z.string().min(1),
  authorId: z.string().min(1),
  target: z.string().min(1),
  change: DirectChangeSchema,
  versionId: z.string().min(1),
  at: z.string().min(1),
  confirmed: z.boolean(),
});

/** Complete on-disk station store state. */
interface StationFileState {
  edits: StationEditRecord[];
  stations: StationRecord[];
  versions: StationVersionRecord[];
  events: StationEventRecord[];
  holds: StationHold[];
  holdHistory: StationHoldHistoryRecord[];
  notes: Note[];
  directChanges: DirectChangeRecord[];
}

/** Boundary schema validating every collection in the station file. */
const StationFileStateSchema = z.strictObject({
  edits: z.array(StationEditRecordSchema),
  stations: z.array(StationRecordSchema),
  versions: z.array(StationVersionRecordSchema),
  events: z.array(StationEventRecordSchema),
  holds: z.array(StationHoldSchema),
  holdHistory: z.array(StationHoldHistoryRecordSchema),
  notes: z.array(NoteSchema),
  directChanges: z.array(DirectChangeRecordSchema),
}) as unknown as z.ZodType<StationFileState>;

/**
 * Empty station-store state a missing file reads as.
 *
 * @returns Fresh empty collections.
 */
function emptyStationState(): StationFileState {
  return {
    edits: [],
    stations: [],
    versions: [],
    events: [],
    holds: [],
    holdHistory: [],
    notes: [],
    directChanges: [],
  };
}

/**
 * JSON-file {@link StationStore} for local mode: one file under the
 * workspace's `.cutwright/local/` folder rewritten atomically on every
 * mutation, so projects, edits, stations, versions, events, holds,
 * notes and direct changes survive a restart with no database.
 */
export class FileStationStore implements StationStore {
  /** Validated whole-file state behind the queue. */
  readonly #file: JsonFileStore<StationFileState>;

  /**
   * @param filePath - JSON file to read and rewrite.
   */
  constructor(filePath: string) {
    this.#file = new JsonFileStore({
      filePath,
      schema: StationFileStateSchema,
      empty: emptyStationState,
    });
  }

  /** Stores one edit entering the line. */
  saveEdit(record: StationEditRecord): Promise<StationEditRecord> {
    return this.#file.update((state) => {
      upsertBy(state.edits, record, (existing, incoming) => existing.id === incoming.id);
      return structuredClone(record);
    });
  }

  /** Finds one edit by id. */
  getEdit(editId: string): Promise<StationEditRecord | undefined> {
    return this.#file.read((state) => {
      const found = state.edits.find((edit) => edit.id === editId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists every edit record. */
  listEdits(): Promise<StationEditRecord[]> {
    return this.#file.read((state) => state.edits.map((edit) => structuredClone(edit)));
  }

  /** Stores one station row (create or update). */
  saveStation(record: StationRecord): Promise<StationRecord> {
    return this.#file.update((state) => {
      upsertBy(state.stations, record, (existing, incoming) => existing.id === incoming.id);
      return structuredClone(record);
    });
  }

  /** Finds one station by id. */
  getStation(stationId: string): Promise<StationRecord | undefined> {
    return this.#file.read((state) => {
      const found = state.stations.find((station) => station.id === stationId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists one edit's stations in line order. */
  listStationsForEdit(editId: string): Promise<StationRecord[]> {
    return this.#file.read((state) =>
      state.stations
        .filter((station) => station.editId === editId)
        .sort((left, right) => left.ordinal - right.ordinal)
        .map((station) => structuredClone(station)),
    );
  }

  /** Lists every stored station in creation order. */
  listAllStations(): Promise<StationRecord[]> {
    return this.#file.read((state) => state.stations.map((station) => structuredClone(station)));
  }

  /** Stores one edit version at the end of its edit's chain. */
  saveVersion(record: StationVersionRecord): Promise<StationVersionRecord> {
    return this.#file.update((state) => {
      state.versions.push(record);
      return structuredClone(record);
    });
  }

  /** Finds one edit version by id. */
  getVersion(versionId: string): Promise<StationVersionRecord | undefined> {
    return this.#file.read((state) => {
      const found = state.versions.find((version) => version.id === versionId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists one edit's versions in write order. */
  listVersionsForEdit(editId: string): Promise<StationVersionRecord[]> {
    return this.#file.read((state) =>
      state.versions
        .filter((version) => version.editId === editId)
        .map((version) => structuredClone(version)),
    );
  }

  /** Appends one station event. */
  appendEvent(record: StationEventRecord): Promise<StationEventRecord> {
    return this.#file.update((state) => {
      state.events.push(record);
      return structuredClone(record);
    });
  }

  /** Lists one station's events in append order. */
  listEventsForStation(stationId: string): Promise<StationEventRecord[]> {
    return this.#file.read((state) =>
      state.events
        .filter((event) => event.stationId === stationId)
        .map((event) => structuredClone(event)),
    );
  }

  /** Stores the (single) hold of one station. */
  saveHold(hold: StationHold): Promise<void> {
    return this.#file.update((state) => {
      upsertBy(
        state.holds,
        hold,
        (existing, incoming) => existing.stationId === incoming.stationId,
      );
    });
  }

  /** Finds the hold of one station, expired or not. */
  getHold(stationId: string): Promise<StationHold | undefined> {
    return this.#file.read((state) => {
      const found = state.holds.find((hold) => hold.stationId === stationId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Removes the hold of one station. */
  deleteHold(stationId: string): Promise<void> {
    return this.#file.update((state) => {
      state.holds = state.holds.filter((hold) => hold.stationId !== stationId);
    });
  }

  /** Lists every current hold, for the expiry sweep. */
  listHold(): Promise<StationHold[]> {
    return this.#file.read((state) => state.holds.map((hold) => structuredClone(hold)));
  }

  /** Appends one finished hold to the history. */
  appendHoldHistory(record: StationHoldHistoryRecord): Promise<void> {
    return this.#file.update((state) => {
      state.holdHistory.push(record);
    });
  }

  /** Lists every finished hold in end order. */
  listHoldHistory(): Promise<StationHoldHistoryRecord[]> {
    return this.#file.read((state) => state.holdHistory.map((record) => structuredClone(record)));
  }

  /** Stores one note. */
  saveNote(note: Note): Promise<Note> {
    return this.#file.update((state) => {
      state.notes.push(note);
      return structuredClone(note);
    });
  }

  /** Lists one station's notes in write order. */
  listNotesForStation(stationId: string): Promise<Note[]> {
    return this.#file.read((state) =>
      state.notes
        .filter((note) => note.stationId === stationId)
        .map((note) => structuredClone(note)),
    );
  }

  /** Marks every open note of one station resolved by one version. */
  resolveNotesForStation(stationId: string, versionId: string): Promise<void> {
    return this.#file.update((state) => {
      for (const note of state.notes) {
        if (note.stationId === stationId) {
          note.resolvedByVersionId ??= versionId;
        }
      }
    });
  }

  /** Marks only the named open notes of one station resolved by one version. */
  resolveNotesById(
    stationId: string,
    versionId: string,
    noteIds: readonly string[],
  ): Promise<void> {
    return this.#file.update((state) => {
      const wanted = new Set(noteIds);
      for (const note of state.notes) {
        if (note.stationId === stationId && wanted.has(note.id)) {
          note.resolvedByVersionId ??= versionId;
        }
      }
    });
  }

  /** Appends one applied direct-change record. */
  appendDirectChange(record: DirectChangeRecord): Promise<DirectChangeRecord> {
    return this.#file.update((state) => {
      state.directChanges.push(record);
      return structuredClone(record);
    });
  }

  /** Lists one station's applied direct changes in write order. */
  listDirectChangesForStation(stationId: string): Promise<DirectChangeRecord[]> {
    return this.#file.read((state) =>
      state.directChanges
        .filter((record) => record.stationId === stationId)
        .map((record) => structuredClone(record)),
    );
  }
}
