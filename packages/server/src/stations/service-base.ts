import { randomUUID } from 'node:crypto';

import { CutwrightError, finding } from '@cutwright/core';
import type { FrameRange } from '@cutwright/core';
import { StationListSchema, resolveStationNames } from '@cutwright/schema';
import type { Actor } from '@cutwright/schema';

import { nextStationState } from '../contracts/stations.js';
import type { StationEventKind, StationStreamEvent } from '../contracts/stations.js';
import type { EventHub } from '../events/hub.js';
import {
  DIRECT_CHANGE_INVALID_CODE,
  EDIT_NOT_FOUND_CODE,
  STATION_NOT_FOUND_CODE,
  STATION_TRANSITION_CODE,
} from './codes.js';
import { FeedbackEventTable } from './feedback.js';
import type {
  FeedbackDiffChange,
  FeedbackEventKind,
  FeedbackEventRow,
  FeedbackFrameRange,
  FeedbackTopic,
  StationDecision,
  StationFeedbackSink,
  SyncedFeedbackEventInput,
  SyncedIngestResult,
} from './feedback.js';
import { canonicalJson, sha256HexOf } from './hashes.js';
import { InMemoryStationStore } from './store.js';
import type {
  StationEditRecord,
  StationEventRecord,
  StationRecord,
  StationStore,
  StationVersionRecord,
} from './store.js';
import type {
  CreateEditStationsInput,
  StationDraftOptions,
  StationServiceOptions,
} from './service-types.js';

export class StationServiceBase {
  /** Station persistence. */
  protected readonly store: StationStore;
  /** Clock used for every stamp. */
  protected readonly now: () => Date;
  /** Id factory for every new record. */
  protected readonly idFactory: () => string;
  /** Optional hub station events publish to. */
  protected readonly eventHub: Pick<EventHub, 'publishStation'> | undefined;
  /** Feedback event table every station hook writes to. */
  protected readonly feedbackEvents: StationFeedbackSink;
  /**
   * Per-station mutation chains: every mutating method runs inside the
   * chain for its station, so two concurrent changes (or two hold
   * acquisitions) cannot both read the same prior state and both write.
   */
  protected readonly stationLocks = new Map<string, Promise<void>>();

  /**
   * @param options - Store, clock, id factory and event hub knobs.
   */
  constructor(options: StationServiceOptions = {}) {
    this.store = options.store ?? new InMemoryStationStore();
    this.now = options.now ?? ((): Date => new Date());
    this.idFactory = options.idFactory ?? ((): string => randomUUID());
    this.eventHub = options.eventHub;
    this.feedbackEvents = options.feedbackEvents ?? new FeedbackEventTable({ now: this.now });
  }

  /** The current time as an ISO 8601 stamp. */
  nowIso(): string {
    return this.now().toISOString();
  }

  /**
   * Loads one station or throws the not-found finding (`CR-E9620`).
   *
   * @param stationId - Station id to load.
   * @returns The station record.
   * @throws {CutwrightError} `CR-E9620` when the id is unknown.
   */
  async requireStation(stationId: string): Promise<StationRecord> {
    const station = await this.store.getStation(stationId);
    if (station === undefined) {
      throw new CutwrightError(
        finding(STATION_NOT_FOUND_CODE, {
          message: `No station with id ${stationId} exists.`,
          hint: 'Run cutwright station status <edit> --server <url> to list the station ids of the edit.',
          data: { stationId },
        }),
      );
    }
    return station;
  }

  /**
   * Reads one station by id (the read used by queries and tests).
   *
   * @param stationId - Station id to read.
   * @returns The station record.
   * @throws {CutwrightError} `CR-E9620` when the id is unknown.
   */
  async getStation(stationId: string): Promise<StationRecord> {
    return this.requireStation(stationId);
  }

  /**
   * Loads one edit or throws the not-found finding (`CR-E9624`).
   *
   * @param editId - Edit id to load.
   * @returns The edit record.
   * @throws {CutwrightError} `CR-E9624` when the id is unknown.
   */
  async requireEdit(editId: string): Promise<StationEditRecord> {
    const edit = await this.store.getEdit(editId);
    if (edit === undefined) {
      throw new CutwrightError(
        finding(EDIT_NOT_FOUND_CODE, {
          message: `No edit with id ${editId} has entered the station line.`,
          hint: 'Check the edit id against the edit list, then retry with a known edit id.',
          data: { editId },
        }),
      );
    }
    return edit;
  }

  /**
   * Publishes one station stream event when a hub is wired.
   *
   * @param projectId - Owning project (the delivery audience).
   * @param event - The stream payload.
   */
  protected async publish(projectId: string, event: StationStreamEvent): Promise<void> {
    if (this.eventHub !== undefined) {
      await this.eventHub.publishStation(projectId, event);
    }
  }

  /**
   * Records one feedback row for a station action (P13.01), taking the
   * edit's format id from the stored edit so every row carries format,
   * station, author and the action's own fields.
   *
   * @param station - Station the action happened at.
   * @param fields - Kind, author and optional range/topic/text/diff.
   */
  protected async recordStationFeedback(
    station: StationRecord,
    fields: {
      kind: FeedbackEventKind;
      authorId: string;
      range?: FeedbackFrameRange | null | undefined;
      topic?: FeedbackTopic | null | undefined;
      text?: string | undefined;
      responseDiff?: Readonly<Record<string, unknown>> | null | undefined;
      createdAt?: string | undefined;
    },
  ): Promise<void> {
    const edit = await this.requireEdit(station.editId);
    await this.feedbackEvents.record({
      editId: edit.id,
      formatId: edit.formatId ?? null,
      station: station.name,
      kind: fields.kind,
      authorId: fields.authorId,
      range: fields.range ?? null,
      topic: fields.topic ?? null,
      text: fields.text ?? '',
      responseDiff: fields.responseDiff ?? null,
      ...(fields.createdAt === undefined ? {} : { createdAt: fields.createdAt }),
    });
  }

  /**
   * Settles earlier pending feedback rows of one station after a decision
   * happens there (P13.01).
   *
   * @param station - Station the decision happened on.
   * @param decision - The decision that happened.
   */
  protected async settleStationFeedback(
    station: StationRecord,
    decision: StationDecision,
  ): Promise<void> {
    await this.feedbackEvents.settleDecision({
      editId: station.editId,
      station: station.name,
      decision,
    });
  }

  /**
   * Attaches one landed revision's spec diff to the pending feedback
   * rows of its station (P13.01).
   *
   * @param station - Station the revision belongs to.
   * @param fromVersionId - Version the revision started from.
   * @param toVersionId - Version the revision produced.
   * @param changes - Deterministic leaf changes of the revision.
   */
  protected async attachStationRevisionResponse(
    station: StationRecord,
    fromVersionId: string,
    toVersionId: string,
    changes: readonly FeedbackDiffChange[],
  ): Promise<void> {
    await this.feedbackEvents.attachRevisionResponse({
      editId: station.editId,
      station: station.name,
      fromVersionId,
      toVersionId,
      changes,
    });
  }

  /**
   * Runs one mutation inside its station's chain, in registration
   * order: a second concurrent caller waits for the first to finish, so
   * a conflict check that reads prior direct changes (or a live hold)
   * cannot race the first caller's append. The chain entry is dropped
   * when the last queued mutation settles, so the map stays small.
   * Callers must not nest this for the same station; the unlocked
   * private helpers are the inner path.
   *
   * @param stationId - Station whose mutations serialize.
   * @param task - The mutation to run alone for this station.
   * @returns The task result.
   */
  async withStationLock<T>(stationId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.stationLocks.get(stationId) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    this.stationLocks.set(stationId, tail);
    try {
      return await result;
    } finally {
      if (this.stationLocks.get(stationId) === tail) {
        this.stationLocks.delete(stationId);
      }
    }
  }

  /**
   * Checks one event against the frozen transition table without
   * moving anything: callers that write a version before transitioning
   * (direct changes, revisions) validate here first, so a refused
   * transition never leaves an orphan version or a wrong draft pointer.
   *
   * @param station - The station to check, unmutated.
   * @param event - The event the caller intends to send.
   * @returns The state the event would move to.
   * @throws {CutwrightError} `CR-E9621` when the event is not allowed.
   */
  protected requireTransition(
    station: StationRecord,
    event: StationEventKind,
  ): StationRecord['state'] {
    const toState = nextStationState(station.state, event);
    if (toState === undefined) {
      throw new CutwrightError(
        finding(STATION_TRANSITION_CODE, {
          message: `Station ${station.name} is ${station.state}; ${event} is not allowed there.`,
          hint: 'Send only a change the current state allows (see the state machine of factory.md section 3.2).',
          data: { stationId: station.id, fromState: station.state, event },
        }),
      );
    }
    return toState;
  }

  /**
   * Moves one station by one event: computes the next state from the
   * frozen transition table, saves the station, appends the
   * `station_events` row and publishes `station.changed`. An event the
   * table does not allow in the current state is refused with
   * `CR-E9621`, never a silent no-op. The station object passed in is
   * mutated (state plus any fields the caller set beforehand) and saved
   * by this method, so callers set approval fields before calling.
   *
   * @param station - The station record to move.
   * @param event - The event causing the move.
   * @param actor - Who caused it (`user:<id>`, `agent:<run>`, `server`).
   * @param reason - One line saying why.
   * @param changedRanges - Changed ranges for invalidate/direct-change.
   * @returns The saved station record.
   * @throws {CutwrightError} `CR-E9621` when the event is not allowed.
   */
  protected async transition(
    station: StationRecord,
    event: StationEventKind,
    actor: Actor,
    reason: string,
    changedRanges: FrameRange[] | null = null,
  ): Promise<StationRecord> {
    const toState = this.requireTransition(station, event);
    const fromState = station.state;
    station.state = toState;
    const saved = await this.store.saveStation(station);
    const record: StationEventRecord = {
      id: this.idFactory(),
      stationId: station.id,
      fromState,
      toState,
      event,
      actor,
      reason,
      changedRanges,
      at: this.nowIso(),
    };
    await this.store.appendEvent(record);
    await this.publish(station.projectId, {
      type: 'station.changed',
      edit: station.editId,
      event: {
        id: record.id,
        stationId: record.stationId,
        fromState: record.fromState,
        toState: record.toState,
        event: record.event ?? event,
        actor: record.actor,
        reason: record.reason,
        changedRanges: record.changedRanges,
        at: record.at,
      },
    });
    return saved;
  }

  /**
   * Appends one edit version and advances the edit head to it.
   *
   * @param edit - The owning edit record.
   * @param spec - The full new spec.
   * @param actor - Who wrote it.
   * @param reason - Why this version exists.
   * @returns The stored version record.
   */
  protected async appendVersion(
    edit: StationEditRecord,
    spec: Readonly<Record<string, unknown>>,
    actor: Actor,
    reason: string,
  ): Promise<StationVersionRecord> {
    const version: StationVersionRecord = {
      id: this.idFactory(),
      editId: edit.id,
      parentId: edit.latestVersionId,
      specSha256: sha256HexOf(canonicalJson(spec)),
      spec: structuredClone(spec),
      author: actor,
      reason,
      createdAt: this.nowIso(),
    };
    const saved = await this.store.saveVersion(version);
    edit.latestVersionId = saved.id;
    await this.store.saveEdit(edit);
    return saved;
  }

  /**
   * Loads the newest version of one edit.
   *
   * @param editId - Owning edit id.
   * @returns The newest version record.
   * @throws {CutwrightError} `CR-E9624` for an unknown edit.
   */
  async latestVersion(editId: string): Promise<StationVersionRecord> {
    const edit = await this.requireEdit(editId);
    if (edit.latestVersionId === null) {
      throw new CutwrightError(
        finding(EDIT_NOT_FOUND_CODE, {
          message: `Edit ${editId} has no spec version yet.`,
          hint: 'Seed the edit with its first spec version before drafting a station.',
          data: { editId },
        }),
      );
    }
    const version = await this.store.getVersion(edit.latestVersionId);
    if (version === undefined) {
      throw new CutwrightError(
        finding(EDIT_NOT_FOUND_CODE, {
          message: `Edit ${editId} names version ${edit.latestVersionId} as its head, but that version is missing.`,
          hint: 'Repair the edit so its head names a stored version, then retry.',
          data: { editId, versionId: edit.latestVersionId },
        }),
      );
    }
    return version;
  }

  /**
   * Creates one edit's stations from its preset line (or the kind
   * default) plus its first spec version: one queued station per name,
   * in order, each with its creating event recorded. This entry step
   * runs past the roughly 50-line guide on purpose: the frame-rate and
   * preset-list refusals, the duplicate-edit refusal, the first version
   * and every station row with its creating event are one atomic
   * entry sequence, and splitting it would leave a half-entered edit
   * visible between modules.
   *
   * @param input - Edit, line and first spec.
   * @returns The created station records in line order.
   * @throws {CutwrightError} `CR-E9625` when the edit is already in the
   *   line, the fps is not positive, or the preset list is invalid.
   */
  async createEditStations(input: CreateEditStationsInput): Promise<StationRecord[]> {
    const fps = input.fps ?? 30;
    if (!Number.isFinite(fps) || fps <= 0) {
      throw new CutwrightError(
        finding(DIRECT_CHANGE_INVALID_CODE, {
          message: `Frame rate ${String(fps)} cannot run a station line.`,
          hint: 'Pass a positive frame rate such as 30 for reel and story presets.',
          data: { editId: input.editId },
        }),
      );
    }
    if (input.presetStations !== undefined) {
      const parsed = StationListSchema.safeParse(input.presetStations);
      if (!parsed.success) {
        const details = parsed.error.issues.map((issue) => issue.message).join('; ');
        throw new CutwrightError(
          finding(DIRECT_CHANGE_INVALID_CODE, {
            message: `Invalid preset station list: ${details}`,
            hint: 'List each station once, in line order (script, takes, rough-cut, look, captions, graphics-sound, final).',
            data: { editId: input.editId },
          }),
        );
      }
    }
    if ((await this.store.getEdit(input.editId)) !== undefined) {
      throw new CutwrightError(
        finding(DIRECT_CHANGE_INVALID_CODE, {
          message: `Edit ${input.editId} already has stations.`,
          hint: 'List its stations instead of creating them again.',
          data: { editId: input.editId },
        }),
      );
    }
    const edit: StationEditRecord = {
      id: input.editId,
      projectId: input.projectId,
      title: input.title,
      kind: input.kind,
      formatId: input.formatId ?? null,
      fps,
      latestVersionId: null,
      createdAt: this.nowIso(),
    };
    await this.store.saveEdit(edit);
    const first = await this.appendVersion(
      edit,
      input.spec,
      `user:${input.authorId}` as Actor,
      input.reason ?? 'Edit entered the station line.',
    );
    const names = resolveStationNames(input.presetStations, input.kind);
    const created: StationRecord[] = [];
    for (const [ordinal, name] of names.entries()) {
      const station: StationRecord = {
        id: this.idFactory(),
        editId: edit.id,
        projectId: edit.projectId,
        name,
        ordinal,
        state: 'queued',
        assigneeId: null,
        draftVersionId: first.id,
        approvedVersionId: null,
        outputHashes: {},
        rounds: 0,
        createdAt: this.nowIso(),
      };
      await this.store.saveStation(station);
      await this.store.appendEvent({
        id: this.idFactory(),
        stationId: station.id,
        fromState: null,
        toState: 'queued',
        event: null,
        actor: `user:${input.authorId}` as Actor,
        reason: 'Station created in queued.',
        changedRanges: null,
        at: station.createdAt,
      });
      created.push(station);
    }
    return created;
  }

  /**
   * Lists one edit's stations in line order.
   *
   * @param editId - Owning edit id.
   * @returns The station records in ordinal order.
   * @throws {CutwrightError} `CR-E9624` for an unknown edit.
   */
  async listStationsForEdit(editId: string): Promise<StationRecord[]> {
    await this.requireEdit(editId);
    return this.store.listStationsForEdit(editId);
  }

  /**
   * Lists every station in every edit of the line (the per-person inbox
   * of P9.11 reads waiting stations across projects from here).
   *
   * @returns The station records in creation order.
   */
  async listAllStations(): Promise<StationRecord[]> {
    return this.store.listAllStations();
  }

  /**
   * Lists one edit's versions in write order.
   *
   * @param editId - Owning edit id.
   * @returns The version records.
   * @throws {CutwrightError} `CR-E9624` for an unknown edit.
   */
  async listVersions(editId: string): Promise<StationVersionRecord[]> {
    await this.requireEdit(editId);
    return this.store.listVersionsForEdit(editId);
  }

  /**
   * Lists one station's recorded transitions in append order.
   *
   * @param stationId - Station id.
   * @returns The event records, creating row first.
   * @throws {CutwrightError} `CR-E9620` for an unknown station.
   */
  async listEvents(stationId: string): Promise<StationEventRecord[]> {
    await this.requireStation(stationId);
    return this.store.listEventsForStation(stationId);
  }

  /**
   * Lists every feedback row the station hooks wrote (P13.01), in write
   * order. The app exposes this service, so readers (the learning pass,
   * diagnostics) reach the default table without a separate handle.
   *
   * @returns A copy of the stored feedback rows.
   */
  async listFeedbackEvents(): Promise<FeedbackEventRow[]> {
    return this.feedbackEvents.list();
  }

  /**
   * Ingests one already-validated synced standalone feedback event
   * (P9.12) into the same table the station hooks write to (P13.01), so
   * synced and station events are one `feedback_events` history. A
   * repeated event id keeps the first row, matching the sync contract.
   *
   * @param input - The synced event with its verified session author.
   * @returns The stored id and whether this call inserted the row.
   */
  async ingestSyncedFeedbackEvent(input: SyncedFeedbackEventInput): Promise<SyncedIngestResult> {
    return this.feedbackEvents.ingestSynced(input);
  }

  /**
   * Runs one render-and-check cycle from `rendering` to
   * `awaiting-approval`, unless the caller pauses at `checking`.
   *
   * @param station - The station in `rendering`.
   * @param actor - Who renders and checks.
   * @param options - Pause-at-checking switch.
   * @returns The station after the cycle.
   */
  protected async finishRenderCycle(
    station: StationRecord,
    actor: Actor,
    options: StationDraftOptions,
  ): Promise<StationRecord> {
    const checking = await this.transition(station, 'rendered', actor, 'Draft render finished.');
    if (options.pauseAtChecking === true) {
      return checking;
    }
    return this.transition(checking, 'checks-passed', actor, 'Checks passed.');
  }
}
