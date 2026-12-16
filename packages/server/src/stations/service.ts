import { randomUUID } from 'node:crypto';

import { CutroomError, finding } from '@cutroom/core';
import type { FrameRange } from '@cutroom/core';
import { NoteInputSchema, StationListSchema, resolveStationNames } from '@cutroom/schema';
import type { Actor, Note, NoteInput, StationName, StationKind } from '@cutroom/schema';

import {
  HOLD_IDLE_TIMEOUT_SECONDS,
  MAX_AUTO_FIX_ROUNDS,
  changedOutputKeys,
  directChangeTarget,
  nextStationState,
} from '../contracts/stations.js';
import type {
  DirectChange,
  StationEventKind,
  StationHold,
  StationStreamEvent,
} from '../contracts/stations.js';
import type { EventHub } from '../events/hub.js';
import {
  DIRECT_CHANGE_CONFLICT_CODE,
  DIRECT_CHANGE_INVALID_CODE,
  EDIT_NOT_FOUND_CODE,
  STATION_HOLD_CONFLICT_CODE,
  STATION_NOT_FOUND_CODE,
  STATION_TRANSITION_CODE,
} from './codes.js';
import { applyDirectChangeToSpec, directChangeSummary } from './direct-change.js';
import {
  FeedbackEventTable,
  buildResponseDiff,
  feedbackRangeForDirectChange,
  feedbackRangeForNote,
  feedbackTopicForDirectChange,
} from './feedback.js';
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
import { canonicalJson, computeStationOutputHashes, sha256HexOf } from './hashes.js';
import { diffSpecs } from '../versions/diff.js';
import { InMemoryStationStore } from './store.js';
import type {
  StationEditRecord,
  StationEventRecord,
  StationHoldHistoryRecord,
  StationRecord,
  StationStore,
  StationVersionRecord,
} from './store.js';

/**
 * Knobs for {@link StationService}: persistence, clock, id factory and
 * the optional event hub stations publish to (P9.08). Every field has a
 * safe default, so tests pass only the clock they pin.
 */
export interface StationServiceOptions {
  /** Station persistence; in-memory when unset. */
  store?: StationStore;
  /** Clock, injectable so hold-expiry tests stay fast. */
  now?: () => Date;
  /** Id factory for stations, versions, events and notes. */
  idFactory?: () => string;
  /** Hub station, hold and note events publish to; silent when unset. */
  eventHub?: Pick<EventHub, 'publishStation'>;
  /**
   * Feedback table the station hooks write to (P13.01); an in-memory
   * table over the same clock when unset.
   */
  feedbackEvents?: StationFeedbackSink;
}

/**
 * Input for {@link StationService.createEditStations}: one edit entering
 * the line with its first spec version (what intake hands over, P9.07).
 */
export interface CreateEditStationsInput {
  /** Stable edit id (UUID). */
  editId: string;
  /** Owning project id; events stream to its members. */
  projectId: string;
  /** Human title of the edit. */
  title: string;
  /** Edit kind, for the default station line. */
  kind: StationKind;
  /** Preset `stations:` list, when the format sets one. */
  presetStations?: readonly StationName[] | undefined;
  /** Owning format id, when known, recorded on feedback events. */
  formatId?: string | null | undefined;
  /** The full first edit spec. */
  spec: Readonly<Record<string, unknown>>;
  /** Frame rate of the edit; defaults to 30 (the reel/story presets). */
  fps?: number | undefined;
  /** Account id that created the edit (the first version's author). */
  authorId: string;
  /** Why the first version exists; a default names the station entry. */
  reason?: string | undefined;
}

/**
 * Options for one manual draft or revision cycle.
 */
export interface StationDraftOptions {
  /**
   * Stop in `checking` instead of passing checks, so the check-round
   * rules (at most 2 automatic fix rounds) can be exercised by the
   * caller, exactly as a failing lint or judge would stop a real draft.
   */
  pauseAtChecking?: boolean | undefined;
}

/**
 * Options for {@link StationService.applyDirectChange}.
 */
export interface ApplyDirectChangeOptions {
  /**
   * Confirm overwriting another person's change to the same target
   * (factory section 4a): without it the change is refused and shown
   * the earlier result instead.
   */
  confirm?: boolean | undefined;
}

/**
 * What a direct change produced: the station after its re-render, the
 * new edit version it wrote, and the ranges it touched.
 */
export interface DirectChangeOutcome {
  /** The station after the change, back awaiting approval. */
  station: StationRecord;
  /** Id of the new `edit_versions` row. */
  versionId: string;
  /** Changed frame ranges, or null when the change names none. */
  changedRanges: FrameRange[] | null;
}

/**
 * The station line (P9.09, `plan/factory.md` sections 3 to 3.2 and 4a):
 * the state machine with every transition recorded, station holds with
 * 10-minute idle expiry and takeover notice, notes with scopes and
 * frames, direct changes applied to a new edit version and re-planned,
 * conflict confirmation between two people, and invalidation of approved
 * stations by output hashes with changed ranges (F-123).
 *
 * Until P12 station agents exist, drafts come from the manual drafter:
 * it renders the current spec through the same transitions an agent
 * draft would take, so the whole line works with people only.
 *
 * File-size budget exception (review P9.09 item 15): this file runs past
 * the roughly 300-line guide on purpose, because every mutation shares
 * one transition helper, one per-station lock and one store, and
 * splitting holds, notes and draft cycles into sibling modules would
 * scatter that single state machine behind a facade with no gain.
 * Revisit when P12 station agents replace the manual drafter (the
 * draft-cycle code is the natural first split then); expires at the
 * P12 station-agent task or the P10 app integration, whichever lands
 * first.
 */
export class StationService {
  /** Station persistence. */
  readonly #store: StationStore;
  /** Clock used for every stamp. */
  readonly #now: () => Date;
  /** Id factory for every new record. */
  readonly #idFactory: () => string;
  /** Optional hub station events publish to. */
  readonly #eventHub: Pick<EventHub, 'publishStation'> | undefined;
  /** Feedback event table every station hook writes to. */
  readonly #feedbackEvents: StationFeedbackSink;
  /**
   * Per-station mutation chains: every mutating method runs inside the
   * chain for its station, so two concurrent changes (or two hold
   * acquisitions) cannot both read the same prior state and both write.
   */
  readonly #stationLocks = new Map<string, Promise<void>>();

  /**
   * @param options - Store, clock, id factory and event hub knobs.
   */
  constructor(options: StationServiceOptions = {}) {
    this.#store = options.store ?? new InMemoryStationStore();
    this.#now = options.now ?? ((): Date => new Date());
    this.#idFactory = options.idFactory ?? ((): string => randomUUID());
    this.#eventHub = options.eventHub;
    this.#feedbackEvents = options.feedbackEvents ?? new FeedbackEventTable({ now: this.#now });
  }

  /** The current time as an ISO 8601 stamp. */
  nowIso(): string {
    return this.#now().toISOString();
  }

  /**
   * Loads one station or throws the not-found finding (`CR-E9620`).
   *
   * @param stationId - Station id to load.
   * @returns The station record.
   * @throws {CutroomError} `CR-E9620` when the id is unknown.
   */
  async requireStation(stationId: string): Promise<StationRecord> {
    const station = await this.#store.getStation(stationId);
    if (station === undefined) {
      throw new CutroomError(
        finding(STATION_NOT_FOUND_CODE, {
          message: `No station with id ${stationId} exists.`,
          hint: 'Run cutroom station status <edit> --server <url> to list the station ids of the edit.',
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
   * @throws {CutroomError} `CR-E9620` when the id is unknown.
   */
  async getStation(stationId: string): Promise<StationRecord> {
    return this.requireStation(stationId);
  }

  /**
   * Loads one edit or throws the not-found finding (`CR-E9624`).
   *
   * @param editId - Edit id to load.
   * @returns The edit record.
   * @throws {CutroomError} `CR-E9624` when the id is unknown.
   */
  async requireEdit(editId: string): Promise<StationEditRecord> {
    const edit = await this.#store.getEdit(editId);
    if (edit === undefined) {
      throw new CutroomError(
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
  async #publish(projectId: string, event: StationStreamEvent): Promise<void> {
    if (this.#eventHub !== undefined) {
      await this.#eventHub.publishStation(projectId, event);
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
  async #recordStationFeedback(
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
    await this.#feedbackEvents.record({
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
  async #settleStationFeedback(station: StationRecord, decision: StationDecision): Promise<void> {
    await this.#feedbackEvents.settleDecision({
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
  async #attachStationRevisionResponse(
    station: StationRecord,
    fromVersionId: string,
    toVersionId: string,
    changes: readonly FeedbackDiffChange[],
  ): Promise<void> {
    await this.#feedbackEvents.attachRevisionResponse({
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
  async #withStationLock<T>(stationId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#stationLocks.get(stationId) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    this.#stationLocks.set(stationId, tail);
    try {
      return await result;
    } finally {
      if (this.#stationLocks.get(stationId) === tail) {
        this.#stationLocks.delete(stationId);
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
   * @throws {CutroomError} `CR-E9621` when the event is not allowed.
   */
  #requireTransition(station: StationRecord, event: StationEventKind): StationRecord['state'] {
    const toState = nextStationState(station.state, event);
    if (toState === undefined) {
      throw new CutroomError(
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
   * @throws {CutroomError} `CR-E9621` when the event is not allowed.
   */
  async #transition(
    station: StationRecord,
    event: StationEventKind,
    actor: Actor,
    reason: string,
    changedRanges: FrameRange[] | null = null,
  ): Promise<StationRecord> {
    const toState = this.#requireTransition(station, event);
    const fromState = station.state;
    station.state = toState;
    const saved = await this.#store.saveStation(station);
    const record: StationEventRecord = {
      id: this.#idFactory(),
      stationId: station.id,
      fromState,
      toState,
      event,
      actor,
      reason,
      changedRanges,
      at: this.nowIso(),
    };
    await this.#store.appendEvent(record);
    await this.#publish(station.projectId, {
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
  async #appendVersion(
    edit: StationEditRecord,
    spec: Readonly<Record<string, unknown>>,
    actor: Actor,
    reason: string,
  ): Promise<StationVersionRecord> {
    const version: StationVersionRecord = {
      id: this.#idFactory(),
      editId: edit.id,
      parentId: edit.latestVersionId,
      specSha256: sha256HexOf(canonicalJson(spec)),
      spec: structuredClone(spec),
      author: actor,
      reason,
      createdAt: this.nowIso(),
    };
    const saved = await this.#store.saveVersion(version);
    edit.latestVersionId = saved.id;
    await this.#store.saveEdit(edit);
    return saved;
  }

  /**
   * Loads the newest version of one edit.
   *
   * @param editId - Owning edit id.
   * @returns The newest version record.
   * @throws {CutroomError} `CR-E9624` for an unknown edit.
   */
  async latestVersion(editId: string): Promise<StationVersionRecord> {
    const edit = await this.requireEdit(editId);
    if (edit.latestVersionId === null) {
      throw new CutroomError(
        finding(EDIT_NOT_FOUND_CODE, {
          message: `Edit ${editId} has no spec version yet.`,
          hint: 'Seed the edit with its first spec version before drafting a station.',
          data: { editId },
        }),
      );
    }
    const version = await this.#store.getVersion(edit.latestVersionId);
    if (version === undefined) {
      throw new CutroomError(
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
   * @throws {CutroomError} `CR-E9625` when the edit is already in the
   *   line, the fps is not positive, or the preset list is invalid.
   */
  async createEditStations(input: CreateEditStationsInput): Promise<StationRecord[]> {
    const fps = input.fps ?? 30;
    if (!Number.isFinite(fps) || fps <= 0) {
      throw new CutroomError(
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
        throw new CutroomError(
          finding(DIRECT_CHANGE_INVALID_CODE, {
            message: `Invalid preset station list: ${details}`,
            hint: 'List each station once, in line order (script, takes, rough-cut, look, captions, graphics-sound, final).',
            data: { editId: input.editId },
          }),
        );
      }
    }
    if ((await this.#store.getEdit(input.editId)) !== undefined) {
      throw new CutroomError(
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
    await this.#store.saveEdit(edit);
    const first = await this.#appendVersion(
      edit,
      input.spec,
      `user:${input.authorId}` as Actor,
      input.reason ?? 'Edit entered the station line.',
    );
    const names = resolveStationNames(input.presetStations, input.kind);
    const created: StationRecord[] = [];
    for (const [ordinal, name] of names.entries()) {
      const station: StationRecord = {
        id: this.#idFactory(),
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
      await this.#store.saveStation(station);
      await this.#store.appendEvent({
        id: this.#idFactory(),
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
   * @throws {CutroomError} `CR-E9624` for an unknown edit.
   */
  async listStationsForEdit(editId: string): Promise<StationRecord[]> {
    await this.requireEdit(editId);
    return this.#store.listStationsForEdit(editId);
  }

  /**
   * Lists every station in every edit of the line (the per-person inbox
   * of P9.11 reads waiting stations across projects from here).
   *
   * @returns The station records in creation order.
   */
  async listAllStations(): Promise<StationRecord[]> {
    return this.#store.listAllStations();
  }

  /**
   * Lists one edit's versions in write order.
   *
   * @param editId - Owning edit id.
   * @returns The version records.
   * @throws {CutroomError} `CR-E9624` for an unknown edit.
   */
  async listVersions(editId: string): Promise<StationVersionRecord[]> {
    await this.requireEdit(editId);
    return this.#store.listVersionsForEdit(editId);
  }

  /**
   * Lists one station's recorded transitions in append order.
   *
   * @param stationId - Station id.
   * @returns The event records, creating row first.
   * @throws {CutroomError} `CR-E9620` for an unknown station.
   */
  async listEvents(stationId: string): Promise<StationEventRecord[]> {
    await this.requireStation(stationId);
    return this.#store.listEventsForStation(stationId);
  }

  /**
   * Lists every feedback row the station hooks wrote (P13.01), in write
   * order. The app exposes this service, so readers (the learning pass,
   * diagnostics) reach the default table without a separate handle.
   *
   * @returns A copy of the stored feedback rows.
   */
  async listFeedbackEvents(): Promise<FeedbackEventRow[]> {
    return this.#feedbackEvents.list();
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
    return this.#feedbackEvents.ingestSynced(input);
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
  async #finishRenderCycle(
    station: StationRecord,
    actor: Actor,
    options: StationDraftOptions,
  ): Promise<StationRecord> {
    const checking = await this.#transition(station, 'rendered', actor, 'Draft render finished.');
    if (options.pauseAtChecking === true) {
      return checking;
    }
    return this.#transition(checking, 'checks-passed', actor, 'Checks passed.');
  }

  /**
   * Serializes drafting per station: see {@link runManualDraft}.
   *
   * @param stationId - Station to draft.
   * @param actor - The drafter actor; `server` for the manual drafter.
   * @param options - Pause at checking for check-round exercises.
   * @returns The station after drafting, inside the station lock.
   */
  async runManualDraft(
    stationId: string,
    actor: Actor = 'server',
    options: StationDraftOptions = {},
  ): Promise<StationRecord> {
    return this.#withStationLock(stationId, () =>
      this.#runManualDraftLocked(stationId, actor, options),
    );
  }

  /**
   * Drafts one queued station with the manual drafter: the current spec
   * renders through `drafting`, `rendering` and `checking` to
   * `awaiting-approval`, exactly as an agent draft will in P12.
   *
   * @param stationId - Station to draft.
   * @param actor - The drafter actor; `server` for the manual drafter.
   * @param options - Pause at checking for check-round exercises.
   * @returns The station after drafting.
   * @throws {CutroomError} `CR-E9621` when the station is not queued.
   */
  async #runManualDraftLocked(
    stationId: string,
    actor: Actor = 'server',
    options: StationDraftOptions = {},
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    const latest = await this.latestVersion(station.editId);
    station.draftVersionId = latest.id;
    const drafting = await this.#transition(
      station,
      'start-draft',
      actor,
      'Manual drafter renders the current spec.',
    );
    const rendering = await this.#transition(
      drafting,
      'drafted',
      actor,
      'Draft spec written; render started.',
    );
    return this.#finishRenderCycle(rendering, actor, options);
  }

  /**
   * Serializes check passes per station: see {@link recordChecksPassed}.
   *
   * @param stationId - Station to pass.
   * @param actor - Who ran the checks.
   * @returns The station awaiting approval, inside the station lock.
   */
  async recordChecksPassed(stationId: string, actor: Actor = 'server'): Promise<StationRecord> {
    return this.#withStationLock(stationId, () => this.#recordChecksPassedLocked(stationId, actor));
  }

  /**
   * Passes the checks of a station paused in `checking`.
   *
   * @param stationId - Station to pass.
   * @param actor - Who ran the checks.
   * @returns The station awaiting approval.
   * @throws {CutroomError} `CR-E9621` when the station is not checking.
   */
  async #recordChecksPassedLocked(
    stationId: string,
    actor: Actor = 'server',
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    return this.#transition(station, 'checks-passed', actor, 'Checks passed.');
  }

  /**
   * Serializes check failures per station: see {@link recordChecksFailed}.
   *
   * @param stationId - Station whose checks failed.
   * @param actor - Who ran the checks.
   * @returns The station after the failure, inside the station lock.
   */
  async recordChecksFailed(stationId: string, actor: Actor = 'server'): Promise<StationRecord> {
    return this.#withStationLock(stationId, () => this.#recordChecksFailedLocked(stationId, actor));
  }

  /**
   * Fails the checks of a station paused in `checking`: while fix
   * rounds remain the draft goes back to `revising`; once
   * {@link MAX_AUTO_FIX_ROUNDS} rounds ran out it is shown awaiting
   * approval with its rounds recorded, never hidden (factory 3.2).
   *
   * @param stationId - Station whose checks failed.
   * @param actor - Who ran the checks.
   * @returns The station after the failure.
   * @throws {CutroomError} `CR-E9621` when the station is not checking.
   */
  async #recordChecksFailedLocked(
    stationId: string,
    actor: Actor = 'server',
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    if (station.rounds < MAX_AUTO_FIX_ROUNDS) {
      station.rounds += 1;
      return this.#transition(station, 'checks-failed', actor, 'Checks failed; agent revises.');
    }
    return this.#transition(
      station,
      'checks-passed',
      actor,
      'Fix rounds ran out; draft shown with its findings marked.',
    );
  }

  /**
   * Serializes revisions per station: see {@link reviseStation}.
   *
   * @param stationId - Station to revise.
   * @param actor - The revising actor.
   * @param options - Pause at checking for check-round exercises.
   * @returns The station after revision, inside the station lock.
   */
  async reviseStation(
    stationId: string,
    actor: Actor = 'server',
    options: StationDraftOptions = {},
  ): Promise<StationRecord> {
    return this.#withStationLock(stationId, () =>
      this.#reviseStationLocked(stationId, actor, options),
    );
  }

  /**
   * Revises one station whose changes were requested (or whose checks
   * failed) with the manual drafter: a new version row with the current
   * spec, open notes resolved by it, and the draft back awaiting
   * approval. Real station agents replace this identity revision in P12.
   *
   * @param stationId - Station to revise.
   * @param actor - The revising actor.
   * @param options - Pause at checking for check-round exercises.
   * @returns The station after revision.
   * @throws {CutroomError} `CR-E9621` outside changes-requested/revising.
   */
  async #reviseStationLocked(
    stationId: string,
    actor: Actor = 'server',
    options: StationDraftOptions = {},
  ): Promise<StationRecord> {
    let station = await this.requireStation(stationId);
    // Validate before writing anything: outside changes-requested and
    // revising the revision cannot proceed, and appending a version or
    // a new draft pointer first would leave both orphaned behind a 409.
    if (station.state !== 'changes-requested' && station.state !== 'revising') {
      this.#requireTransition(station, 'revised');
    }
    if (station.state === 'changes-requested') {
      // A requested-changes revision starts a new draft cycle, so the
      // fix rounds spent on the previous draft no longer count against
      // it; the revising path (checks-failed) keeps accumulating.
      station.rounds = 0;
      station = await this.#transition(station, 'start-revision', actor, 'Revision started.');
    }
    const edit = await this.requireEdit(station.editId);
    const latest = await this.latestVersion(station.editId);
    const version = await this.#appendVersion(
      edit,
      latest.spec,
      actor,
      `Manual revision of ${station.name}.`,
    );
    station.draftVersionId = version.id;
    await this.#store.saveStation(station);
    const rendering = await this.#transition(
      station,
      'revised',
      actor,
      'Revision written; render started.',
    );
    // The revision landed: attach its spec diff to every pending feedback
    // row of this station that still waited for the response.
    await this.#attachStationRevisionResponse(
      station,
      latest.id,
      version.id,
      diffSpecs(latest.spec, version.spec),
    );
    const finished = await this.#finishRenderCycle(rendering, actor, options);
    // Collect the open note ids before resolving: afterwards every note
    // looks resolved, so the ids the stream must announce would be lost.
    // Live clients clear a note only on its `note.resolved` event, so
    // each newly resolved note publishes one, in write order.
    const openNoteIds = (await this.#store.listNotesForStation(station.id))
      .filter((note) => note.resolvedByVersionId === null)
      .map((note) => note.id);
    await this.#store.resolveNotesForStation(station.id, version.id);
    for (const noteId of openNoteIds) {
      await this.#publish(finished.projectId, {
        type: 'note.resolved',
        edit: finished.editId,
        station: station.id,
        noteId,
        versionId: version.id,
      });
    }
    await this.invalidateApprovedStations(
      station.editId,
      actor,
      `Revision of ${station.name}.`,
      null,
    );
    return finished;
  }

  /**
   * Serializes approvals per station: see {@link approveStation}. The
   * next station's draft it starts locks that station separately, so
   * the two stations never wait on each other's locks.
   *
   * @param stationId - Station to approve.
   * @param userId - Approving account id.
   * @param reason - Optional one-line approval note.
   * @returns The approved station record, inside the station lock.
   */
  async approveStation(stationId: string, userId: string, reason?: string): Promise<StationRecord> {
    return this.#withStationLock(stationId, () =>
      this.#approveStationLocked(stationId, userId, reason),
    );
  }

  /**
   * Approves one awaiting station: stores the approved version and the
   * output hashes of its spec, then starts the next queued station's
   * manual draft at once (factory section 3.1). Agents never approve
   * (constitution C13); the route table keeps this approver-only.
   *
   * @param stationId - Station to approve.
   * @param userId - Approving account id.
   * @param reason - Optional one-line approval note.
   * @returns The approved station record.
   * @throws {CutroomError} `CR-E9621` outside awaiting-approval.
   */
  async #approveStationLocked(
    stationId: string,
    userId: string,
    reason?: string,
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    const draft =
      station.draftVersionId === null
        ? await this.latestVersion(station.editId)
        : await this.#store.getVersion(station.draftVersionId);
    const version = draft ?? (await this.latestVersion(station.editId));
    station.approvedVersionId = version.id;
    station.outputHashes = computeStationOutputHashes(version.spec, station.name);
    const approvalText = reason?.trim() ? reason.trim() : 'Approved.';
    const approved = await this.#transition(
      station,
      'approve',
      `user:${userId}` as Actor,
      approvalText,
    );
    // Approval is the next decision on this station: settle the pending
    // feedback it accepted, then record the approval itself.
    await this.#settleStationFeedback(station, 'approve');
    await this.#recordStationFeedback(station, {
      kind: 'approve',
      authorId: userId,
      text: approvalText,
    });
    const siblings = await this.#store.listStationsForEdit(station.editId);
    const next = siblings.find(
      (sibling) => sibling.ordinal === station.ordinal + 1 && sibling.state === 'queued',
    );
    if (next !== undefined) {
      await this.runManualDraft(next.id);
    }
    return approved;
  }

  /**
   * Serializes change requests per station: see
   * {@link requestChangesStation}.
   *
   * @param stationId - Station to send back.
   * @param userId - Requesting account id.
   * @param reason - Optional one-line summary.
   * @returns The station in changes-requested, inside the station lock.
   */
  async requestChangesStation(
    stationId: string,
    userId: string,
    reason?: string,
  ): Promise<StationRecord> {
    return this.#withStationLock(stationId, () =>
      this.#requestChangesStationLocked(stationId, userId, reason),
    );
  }

  /**
   * Requests changes on one awaiting station, with the notes the person
   * added alongside as the revision brief.
   *
   * @param stationId - Station to send back.
   * @param userId - Requesting account id.
   * @param reason - Optional one-line summary.
   * @returns The station in changes-requested.
   * @throws {CutroomError} `CR-E9621` outside awaiting-approval.
   */
  async #requestChangesStationLocked(
    stationId: string,
    userId: string,
    reason?: string,
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    const requested = await this.#transition(
      station,
      'request-changes',
      `user:${userId}` as Actor,
      reason?.trim() ? reason.trim() : 'Changes requested.',
    );
    // Requesting changes is the next decision on responded feedback;
    // unanswered notes stay pending for the revision it starts.
    await this.#settleStationFeedback(station, 'request-changes');
    return requested;
  }

  /**
   * Serializes redos per station: see {@link redoStation}.
   *
   * @param stationId - Station to redo.
   * @param userId - Account asking for the redo.
   * @param reason - Why the draft is thrown away (required).
   * @returns The redrafted station, inside the station lock.
   */
  async redoStation(stationId: string, userId: string, reason: string): Promise<StationRecord> {
    return this.#withStationLock(stationId, () =>
      this.#redoStationLocked(stationId, userId, reason),
    );
  }

  /**
   * Redoes one awaiting or changes-requested draft from scratch with a
   * one-line reason, then redrafts it with the manual drafter.
   *
   * @param stationId - Station to redo.
   * @param userId - Account asking for the redo.
   * @param reason - Why the draft is thrown away (required).
   * @returns The redrafted station awaiting approval.
   * @throws {CutroomError} `CR-E9625` without a reason, `CR-E9621`
   *   outside awaiting-approval/changes-requested.
   */
  async #redoStationLocked(
    stationId: string,
    userId: string,
    reason: string,
  ): Promise<StationRecord> {
    // Existence first: an unknown id is a not-found, never a bad-body error.
    const station = await this.requireStation(stationId);
    const text = reason.trim();
    if (text === '') {
      throw new CutroomError(
        finding(DIRECT_CHANGE_INVALID_CODE, {
          message: 'Redo needs a one-line reason.',
          hint: 'Pass the reason for throwing the draft away, such as --reason "wrong opening".',
          data: { stationId },
        }),
      );
    }
    station.rounds = 0;
    const latest = await this.latestVersion(station.editId);
    station.draftVersionId = latest.id;
    const drafting = await this.#transition(station, 'redo', `user:${userId}` as Actor, text);
    // Redo throws the draft away: pending feedback on it changed again,
    // and the redo reason itself becomes a new pending feedback row.
    await this.#settleStationFeedback(station, 'redo');
    await this.#recordStationFeedback(station, {
      kind: 'redo',
      authorId: userId,
      text,
    });
    const rendering = await this.#transition(
      drafting,
      'drafted',
      'server',
      'Redraft spec written; render started.',
    );
    return this.#finishRenderCycle(rendering, 'server', {});
  }

  /**
   * Whether one hold has idled past the 10-minute expiry.
   *
   * @param hold - The hold to judge.
   * @returns True when the hold expired by the service clock.
   */
  #isHoldExpired(hold: StationHold): boolean {
    return Date.parse(hold.expiresAt) <= this.#now().getTime();
  }

  /**
   * Deletes one station's hold when it expired, records the completed
   * hold for review-time estimates, and publishes `hold.expired`.
   *
   * @param stationId - Station whose hold may have expired.
   * @returns The expired hold, or undefined when none expired.
   */
  async #expireStaleHold(stationId: string): Promise<StationHold | undefined> {
    const hold = await this.#store.getHold(stationId);
    if (hold === undefined || !this.#isHoldExpired(hold)) {
      return undefined;
    }
    await this.#store.deleteHold(stationId);
    await this.#store.appendHoldHistory({
      stationId,
      userId: hold.userId,
      acquiredAt: hold.acquiredAt,
      endedAt: hold.expiresAt,
      endedBy: 'expired',
    });
    const station = await this.#store.getStation(stationId);
    if (station !== undefined) {
      await this.#publish(station.projectId, {
        type: 'hold.expired',
        edit: station.editId,
        station: stationId,
        userId: hold.userId,
      });
    }
    return hold;
  }

  /**
   * Builds one fresh hold for a caller at the current clock reading.
   *
   * @param stationId - Station to hold.
   * @param userId - Holding account id.
   * @returns The new hold record.
   */
  #newHold(stationId: string, userId: string): StationHold {
    const now = this.#now();
    return {
      stationId,
      userId,
      acquiredAt: now.toISOString(),
      renewedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + HOLD_IDLE_TIMEOUT_SECONDS * 1000).toISOString(),
    };
  }

  /**
   * Serializes hold acquisition per station: see {@link acquireHold}.
   *
   * @param stationId - Station to hold.
   * @param userId - Holding account id.
   * @returns The hold record, inside the station lock.
   */
  async acquireHold(stationId: string, userId: string): Promise<StationHold> {
    return this.#withStationLock(stationId, () => this.#acquireHoldLocked(stationId, userId));
  }

  /**
   * Acquires or renews the caller's hold on one station (presence, fact
   * section 4a): a live hold by another person refuses with the holder
   * named; an expired hold is taken over with a visible
   * `hold.taken-over` notice naming the previous holder.
   *
   * @param stationId - Station to hold.
   * @param userId - Holding account id.
   * @returns The hold record.
   * @throws {CutroomError} `CR-E9622` while another person holds it.
   */
  async #acquireHoldLocked(stationId: string, userId: string): Promise<StationHold> {
    const station = await this.requireStation(stationId);
    const previous = await this.#expireStaleHold(stationId);
    const current = await this.#store.getHold(stationId);
    if (current !== undefined) {
      if (current.userId !== userId) {
        throw new CutroomError(
          finding(STATION_HOLD_CONFLICT_CODE, {
            message: `Station ${station.name} is held by ${current.userId} until ${current.expiresAt}.`,
            hint: 'Wait for the holder to release it, or take it over after it expires (10 idle minutes).',
            data: { stationId, holderId: current.userId, expiresAt: current.expiresAt },
          }),
        );
      }
      const renewed: StationHold = {
        ...current,
        renewedAt: this.nowIso(),
        expiresAt: new Date(this.#now().getTime() + HOLD_IDLE_TIMEOUT_SECONDS * 1000).toISOString(),
      };
      await this.#store.saveHold(renewed);
      await this.#publish(station.projectId, {
        type: 'hold.renewed',
        edit: station.editId,
        hold: renewed,
      });
      return renewed;
    }
    const hold = this.#newHold(stationId, userId);
    await this.#store.saveHold(hold);
    if (previous !== undefined && previous.userId !== userId) {
      await this.#publish(station.projectId, {
        type: 'hold.taken-over',
        edit: station.editId,
        hold,
        previousUserId: previous.userId,
      });
    } else {
      await this.#publish(station.projectId, {
        type: 'hold.acquired',
        edit: station.editId,
        hold,
      });
    }
    return hold;
  }

  /**
   * Serializes hold takeover per station: see {@link takeOverHold}.
   *
   * @param stationId - Station to take over.
   * @param userId - New holding account id.
   * @returns The new hold record, inside the station lock.
   */
  async takeOverHold(stationId: string, userId: string): Promise<StationHold> {
    return this.#withStationLock(stationId, () => this.#takeOverHoldLocked(stationId, userId));
  }

  /**
   * Takes over one station's hold at once, even while it is live, with
   * the visible `hold.taken-over` notice. The HTTP route exposes only
   * acquire (takeover after expiry); this service method is the force
   * path for the app's explicit takeover button.
   *
   * @param stationId - Station to take over.
   * @param userId - New holding account id.
   * @returns The new hold record.
   */
  async #takeOverHoldLocked(stationId: string, userId: string): Promise<StationHold> {
    const station = await this.requireStation(stationId);
    const current = await this.#store.getHold(stationId);
    if (current === undefined || this.#isHoldExpired(current) || current.userId === userId) {
      return this.#acquireHoldLocked(stationId, userId);
    }
    const hold = this.#newHold(stationId, userId);
    await this.#store.saveHold(hold);
    await this.#store.appendHoldHistory({
      stationId,
      userId: current.userId,
      acquiredAt: current.acquiredAt,
      endedAt: this.nowIso(),
      endedBy: 'taken-over',
    });
    await this.#publish(station.projectId, {
      type: 'hold.taken-over',
      edit: station.editId,
      hold,
      previousUserId: current.userId,
    });
    return hold;
  }

  /**
   * Serializes hold release per station: see {@link releaseHold}.
   *
   * @param stationId - Station to release.
   * @param userId - Releasing account id.
   * @returns The station record, inside the station lock.
   */
  async releaseHold(stationId: string, userId: string): Promise<StationRecord> {
    return this.#withStationLock(stationId, () => this.#releaseHoldLocked(stationId, userId));
  }

  /**
   * Releases the caller's hold. Releasing a station nobody holds (or one
   * whose hold the caller let expire) is a no-op success, so clients can
   * release on page close without a round trip first.
   *
   * @param stationId - Station to release.
   * @param userId - Releasing account id.
   * @returns The station record.
   * @throws {CutroomError} `CR-E9622` when another person holds it live.
   */
  async #releaseHoldLocked(stationId: string, userId: string): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    await this.#expireStaleHold(stationId);
    const current = await this.#store.getHold(stationId);
    if (current === undefined) {
      return station;
    }
    if (current.userId !== userId) {
      throw new CutroomError(
        finding(STATION_HOLD_CONFLICT_CODE, {
          message: `Station ${station.name} is held by ${current.userId}, not by you.`,
          hint: 'Only the holder can release a live hold.',
          data: { stationId, holderId: current.userId, expiresAt: current.expiresAt },
        }),
      );
    }
    await this.#store.deleteHold(stationId);
    await this.#store.appendHoldHistory({
      stationId,
      userId,
      acquiredAt: current.acquiredAt,
      endedAt: this.nowIso(),
      endedBy: 'released',
    });
    await this.#publish(station.projectId, {
      type: 'hold.released',
      edit: station.editId,
      station: stationId,
      userId,
    });
    return station;
  }

  /**
   * Lists every finished hold (released, expired or taken over) in end
   * order, the samples the inbox learns review-time estimates from.
   *
   * @returns The completed hold records.
   */
  listHoldHistory(): Promise<StationHoldHistoryRecord[]> {
    return this.#store.listHoldHistory();
  }

  /**
   * Reads one station's live hold without mutating anything: an expired
   * hold reads as absent until the next acquire or sweep records it.
   *
   * @param stationId - Station to inspect.
   * @returns The live hold, or undefined.
   * @throws {CutroomError} `CR-E9620` for an unknown station.
   */
  async getHold(stationId: string): Promise<StationHold | undefined> {
    await this.requireStation(stationId);
    const hold = await this.#store.getHold(stationId);
    if (hold === undefined || this.#isHoldExpired(hold)) {
      return undefined;
    }
    return hold;
  }

  /**
   * Expires every idle hold across stations, publishing `hold.expired`
   * for each; {@link startHoldSweep} runs this periodically in the
   * server runtime (wired in `build-app.ts`).
   *
   * @returns The hold records that expired.
   */
  async expireStaleHolds(): Promise<StationHold[]> {
    const released: StationHold[] = [];
    for (const hold of await this.#store.listHold()) {
      // Inside the station lock, so a sweep cannot expire the same hold
      // twice alongside a concurrent acquire or release on that station.
      const expired = await this.#withStationLock(hold.stationId, () =>
        this.#expireStaleHold(hold.stationId),
      );
      if (expired !== undefined) {
        released.push(expired);
      }
    }
    return released;
  }

  /**
   * Starts the periodic hold-expiry sweep, so a hold that idles past
   * its 10 minutes publishes `hold.expired` on its own instead of only
   * when the next acquire or release happens to look. The timer is
   * unref'd (it never keeps a process alive alone) and the caller stops
   * it on shutdown, exactly like the pressure monitor's refresh cycle.
   *
   * @param intervalMs - Sweep interval; 60 s in production, so expiry
   *   notices land within a minute of the 10-minute deadline.
   * @returns A stop function that clears the timer.
   */
  startHoldSweep(intervalMs = 60_000): () => void {
    const timer = setInterval(() => {
      void this.expireStaleHolds();
    }, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }

  /**
   * Serializes note adds per station: see {@link addNote}, so a note's
   * reopen of an approved station cannot race a direct change.
   *
   * @param stationId - Station to note on.
   * @param userId - Author account id.
   * @param input - The note as written, scope fields included.
   * @returns The stored note, inside the station lock.
   */
  async addNote(stationId: string, userId: string, input: NoteInput): Promise<Note> {
    return this.#withStationLock(stationId, () => this.#addNoteLocked(stationId, userId, input));
  }

  /**
   * Adds one note to a station and publishes `note.added`. A note on an
   * approved station reopens it (`reopen` to changes-requested), because
   * the note names that station's output as needing work.
   *
   * @param stationId - Station to note on.
   * @param userId - Author account id.
   * @param input - The note as written, scope fields included.
   * @returns The stored note.
   * @throws {CutroomError} `CR-E9625` when the scope fields are invalid.
   */
  async #addNoteLocked(stationId: string, userId: string, input: NoteInput): Promise<Note> {
    const station = await this.requireStation(stationId);
    const parsed = NoteInputSchema.safeParse(input);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new CutroomError(
        finding(DIRECT_CHANGE_INVALID_CODE, {
          message: `Invalid note: ${details}`,
          hint: 'Give a range note startFrame and endFrame, a frame note startFrame, and a caption or take note its ref.',
          data: { stationId },
        }),
      );
    }
    const data = parsed.data;
    const note: Note = {
      id: this.#idFactory(),
      stationId,
      authorId: userId,
      scope: data.scope,
      ...(data.startFrame !== undefined ? { startFrame: data.startFrame } : {}),
      ...(data.endFrame !== undefined ? { endFrame: data.endFrame } : {}),
      ...(data.ref !== undefined ? { ref: data.ref } : {}),
      ...(data.topic !== undefined ? { topic: data.topic } : {}),
      text: data.text,
      resolvedByVersionId: null,
      createdAt: this.nowIso(),
    };
    const saved = await this.#store.saveNote(note);
    await this.#publish(station.projectId, {
      type: 'note.added',
      edit: station.editId,
      station: stationId,
      note: saved,
    });
    if (station.state === 'approved') {
      await this.#transition(
        station,
        'reopen',
        `user:${userId}` as Actor,
        `Note: ${saved.text.slice(0, 120)}`,
      );
      // Reopening an approved station changes its output again: earlier
      // pending feedback, including the approval row, is changed-again.
      await this.#settleStationFeedback(station, 'reopen');
    }
    await this.#recordStationFeedback(station, {
      kind: 'note',
      authorId: userId,
      range: feedbackRangeForNote(saved),
      topic: saved.topic ?? null,
      text: saved.text,
      createdAt: saved.createdAt,
    });
    return saved;
  }

  /**
   * Lists one station's notes in write order.
   *
   * @param stationId - Station to list notes for.
   * @returns The stored notes.
   * @throws {CutroomError} `CR-E9620` for an unknown station.
   */
  async listNotes(stationId: string): Promise<Note[]> {
    await this.requireStation(stationId);
    return this.#store.listNotesForStation(stationId);
  }

  /**
   * Reopens every approved station of one edit whose stored output
   * hashes no longer match the newest spec (F-123): each goes back to
   * `awaiting-approval` by an `invalidate` event carrying the changed
   * ranges, and only that station moves. Unchanged approved stations
   * stay approved.
   *
   * @param editId - Owning edit id.
   * @param actor - Who caused the re-plan.
   * @param reason - One line naming the change.
   * @param changedRanges - Ranges the change touched, for the events.
   * @returns The names of the reopened stations, in line order.
   * @throws {CutroomError} `CR-E9621` when an approved station lost its
   *   only reopening transition (cannot happen with the frozen table).
   */
  async invalidateApprovedStations(
    editId: string,
    actor: Actor,
    reason: string,
    changedRanges: FrameRange[] | null,
  ): Promise<StationName[]> {
    const latest = await this.latestVersion(editId);
    const invalidated: StationName[] = [];
    for (const listed of await this.#store.listStationsForEdit(editId)) {
      if (listed.state !== 'approved') {
        continue;
      }
      // One station at a time inside its lock, re-read there: a caller
      // holding the lock of the station it just changed never waits on
      // itself, because that station is no longer approved by now.
      const reopened = await this.#withStationLock(listed.id, async () => {
        const station = await this.requireStation(listed.id);
        if (station.state !== 'approved') {
          return false;
        }
        const fresh = computeStationOutputHashes(latest.spec, station.name);
        const changedKeys = changedOutputKeys(station.outputHashes, fresh);
        if (changedKeys.length === 0) {
          return false;
        }
        // The re-planned spec is the draft now under review, so approval
        // stores its hashes rather than the superseded draft's.
        station.draftVersionId = latest.id;
        await this.#transition(station, 'invalidate', actor, reason, changedRanges);
        // An invalidated approval did not hold: settle its pending rows.
        await this.#settleStationFeedback(station, 'invalidate');
        await this.#publish(station.projectId, {
          type: 'station.invalidated',
          edit: editId,
          station: station.id,
          name: station.name,
          changedKeys,
          changedRanges: changedRanges ?? [],
        });
        return true;
      });
      if (reopened) {
        invalidated.push(listed.name);
      }
    }
    return invalidated;
  }

  /**
   * Serializes direct changes per station: see {@link applyDirectChange}.
   *
   * @param stationId - Station the change applies at.
   * @param userId - Author account id.
   * @param change - The direct change itself.
   * @param options - Confirm flag for a conflicting earlier change.
   * @returns The change outcome, inside the station lock.
   */
  async applyDirectChange(
    stationId: string,
    userId: string,
    change: DirectChange,
    options: ApplyDirectChangeOptions = {},
  ): Promise<DirectChangeOutcome> {
    return this.#withStationLock(stationId, () =>
      this.#applyDirectChangeLocked(stationId, userId, change, options),
    );
  }

  /**
   * Resolves only the open notes one direct change answers, by the new
   * version id: a caption fix resolves caption notes naming that
   * caption, a take pick resolves take notes naming its line or take,
   * and a cut nudge or cue toggle resolves the frame notes its changed
   * ranges overlap (a nudge also resolves caption and take notes naming
   * its segment). Every other note, such as an unrelated sound note,
   * stays open for its own answer. Each newly resolved note publishes
   * one `note.resolved` event, the only signal live clients clear on.
   *
   * @param station - Station whose notes may resolve.
   * @param change - The direct change just applied.
   * @param changedRanges - Timeline ranges the change touched.
   * @param versionId - The new edit version that answers the notes.
   */
  async #resolveMatchingNotes(
    station: StationRecord,
    change: DirectChange,
    changedRanges: FrameRange[] | null,
    versionId: string,
  ): Promise<void> {
    const stationId = station.id;
    const notes = await this.#store.listNotesForStation(stationId);
    /**
     * Whether one note's frames overlap the ranges this change touched.
     *
     * @param note - The note to judge.
     * @returns True when the note points inside a changed range.
     */
    const overlapsChanged = (note: Note): boolean => {
      const startFrame = note.startFrame;
      if (startFrame === undefined || changedRanges === null || changedRanges.length === 0) {
        return false;
      }
      const noteEndFrame = note.endFrame ?? startFrame + 1;
      return changedRanges.some((range) => startFrame < range.end && range.start < noteEndFrame);
    };
    let cutSegmentId = '';
    if (change.kind === 'cut-nudge') {
      const dot = change.cut.lastIndexOf('.');
      const suffix = dot >= 0 ? change.cut.slice(dot + 1) : '';
      cutSegmentId = suffix === 'in' || suffix === 'out' ? change.cut.slice(0, dot) : change.cut;
    }
    const matchingIds = notes
      .filter((note) => {
        if (note.resolvedByVersionId !== null) {
          return false;
        }
        switch (change.kind) {
          case 'take':
            return note.scope === 'take' && (note.ref === change.line || note.ref === change.take);
          case 'caption-text':
            return note.scope === 'caption' && note.ref === change.caption;
          case 'cut-nudge':
            return (
              overlapsChanged(note) ||
              ((note.scope === 'caption' || note.scope === 'take') && note.ref === cutSegmentId)
            );
          case 'cue-toggle':
            return overlapsChanged(note);
        }
      })
      .map((note) => note.id);
    if (matchingIds.length > 0) {
      await this.#store.resolveNotesById(stationId, versionId, matchingIds);
      // Live clients clear a note only on its `note.resolved` event, so
      // publish one per newly resolved note after the store write.
      for (const noteId of matchingIds) {
        await this.#publish(station.projectId, {
          type: 'note.resolved',
          edit: station.editId,
          station: stationId,
          noteId,
          versionId,
        });
      }
    }
  }

  /**
   * Applies one direct change (take, caption text, cut nudge by frames,
   * cue toggle) to a new edit version and re-plans: the station
   * re-renders to awaiting approval, the notes matching the change
   * resolve on the new version, and approved stations whose output
   * hashes moved reopen with the changed ranges. A second person
   * changing the same target is refused with the first change shown
   * (`CR-E9623`) unless they confirm.
   *
   * @param stationId - Station the change applies at.
   * @param userId - Author account id.
   * @param change - The direct change itself.
   * @param options - Confirm flag for a conflicting earlier change.
   * @returns The station, new version id and changed ranges.
   * @throws {CutroomError} `CR-E9623` on an unconfirmed conflict,
   *   `CR-E9625` for a missing target, `CR-E9621` outside awaiting.
   */
  async #applyDirectChangeLocked(
    stationId: string,
    userId: string,
    change: DirectChange,
    options: ApplyDirectChangeOptions = {},
  ): Promise<DirectChangeOutcome> {
    const station = await this.requireStation(stationId);
    const edit = await this.requireEdit(station.editId);
    const target = directChangeTarget(change);
    const prior = (await this.#store.listDirectChangesForStation(stationId))
      .filter((record) => record.target === target)
      .at(-1);
    if (prior !== undefined && prior.authorId !== userId && options.confirm !== true) {
      throw new CutroomError(
        finding(DIRECT_CHANGE_CONFLICT_CODE, {
          message: `${userId} cannot quietly overwrite ${prior.authorId}'s change to ${target}.`,
          hint: 'Read the earlier change named in the finding data, then send yours again with confirm true to keep it.',
          data: {
            stationId,
            target,
            previousAuthorId: prior.authorId,
            previousVersionId: prior.versionId,
            previousText:
              prior.change.kind === 'caption-text'
                ? prior.change.text
                : directChangeSummary(prior.change),
          },
        }),
      );
    }
    const latest = await this.latestVersion(station.editId);
    const applied = applyDirectChangeToSpec(latest.spec, change, edit.fps);
    // Validate the transition before any write: appending the version
    // first would advance the edit head to a spec the station then
    // refuses (409), and the next draft would silently use it.
    this.#requireTransition(station, 'direct-change');
    const actor = `user:${userId}` as Actor;
    const version = await this.#appendVersion(
      edit,
      applied.spec,
      actor,
      `Direct change ${target} at ${station.name}.`,
    );
    station.draftVersionId = version.id;
    const rendering = await this.#transition(
      station,
      'direct-change',
      actor,
      `Direct change: ${directChangeSummary(change)}`,
      applied.changedRanges,
    );
    const finished = await this.#finishRenderCycle(rendering, 'server', {});
    // A direct change answers waiting notes with its own spec diff and is
    // itself a feedback row; earlier responded rows changed again.
    const directChanges = diffSpecs(latest.spec, applied.spec);
    const directResponseDiff = buildResponseDiff(latest.id, version.id, directChanges);
    await this.#settleStationFeedback(station, 'direct-change');
    await this.#attachStationRevisionResponse(station, latest.id, version.id, directChanges);
    await this.#recordStationFeedback(station, {
      kind: 'direct-change',
      authorId: userId,
      range: feedbackRangeForDirectChange(applied.changedRanges),
      topic: feedbackTopicForDirectChange(change),
      text: directChangeSummary(change),
      responseDiff: directResponseDiff,
      createdAt: version.createdAt,
    });
    await this.#resolveMatchingNotes(finished, change, applied.changedRanges, version.id);
    await this.#store.appendDirectChange({
      id: this.#idFactory(),
      stationId,
      editId: station.editId,
      authorId: userId,
      target,
      change,
      versionId: version.id,
      at: this.nowIso(),
      confirmed: prior !== undefined && prior.authorId !== userId,
    });
    await this.invalidateApprovedStations(
      station.editId,
      actor,
      `Direct change ${target} at ${station.name}.`,
      applied.changedRanges,
    );
    return { station: finished, versionId: version.id, changedRanges: applied.changedRanges };
  }
}
