import { CutwrightError, finding } from '@cutwright/core';
import type { FrameRange } from '@cutwright/core';
import { NoteInputSchema } from '@cutwright/schema';
import type { Actor, Note, NoteInput, StationName } from '@cutwright/schema';

import {
  MAX_AUTO_FIX_ROUNDS,
  changedOutputKeys,
  directChangeTarget,
} from '../contracts/stations.js';
import type { DirectChange } from '../contracts/stations.js';
import { DIRECT_CHANGE_CONFLICT_CODE, DIRECT_CHANGE_INVALID_CODE } from './codes.js';
import { applyDirectChangeToSpec, directChangeSummary } from './direct-change.js';
import {
  buildResponseDiff,
  feedbackRangeForDirectChange,
  feedbackRangeForNote,
  feedbackTopicForDirectChange,
} from './feedback.js';
import { computeStationOutputHashes } from './hashes.js';
import { diffSpecs } from '../versions/diff.js';
import type { StationRecord } from './store.js';
import { StationServiceHolds } from './service-holds.js';
import type {
  ApplyDirectChangeOptions,
  DirectChangeOutcome,
  StationDraftOptions,
} from './service-types.js';

export type {
  ApplyDirectChangeOptions,
  CreateEditStationsInput,
  DirectChangeOutcome,
  StationDraftOptions,
  StationServiceOptions,
} from './service-types.js';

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
export class StationService extends StationServiceHolds {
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
    return this.withStationLock(stationId, () =>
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
   * @throws {CutwrightError} `CR-E9621` when the station is not queued.
   */
  async #runManualDraftLocked(
    stationId: string,
    actor: Actor = 'server',
    options: StationDraftOptions = {},
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    const latest = await this.latestVersion(station.editId);
    station.draftVersionId = latest.id;
    const drafting = await this.transition(
      station,
      'start-draft',
      actor,
      'Manual drafter renders the current spec.',
    );
    const rendering = await this.transition(
      drafting,
      'drafted',
      actor,
      'Draft spec written; render started.',
    );
    return this.finishRenderCycle(rendering, actor, options);
  }

  /**
   * Serializes check passes per station: see {@link recordChecksPassed}.
   *
   * @param stationId - Station to pass.
   * @param actor - Who ran the checks.
   * @returns The station awaiting approval, inside the station lock.
   */
  async recordChecksPassed(stationId: string, actor: Actor = 'server'): Promise<StationRecord> {
    return this.withStationLock(stationId, () => this.#recordChecksPassedLocked(stationId, actor));
  }

  /**
   * Passes the checks of a station paused in `checking`.
   *
   * @param stationId - Station to pass.
   * @param actor - Who ran the checks.
   * @returns The station awaiting approval.
   * @throws {CutwrightError} `CR-E9621` when the station is not checking.
   */
  async #recordChecksPassedLocked(
    stationId: string,
    actor: Actor = 'server',
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    return this.transition(station, 'checks-passed', actor, 'Checks passed.');
  }

  /**
   * Serializes check failures per station: see {@link recordChecksFailed}.
   *
   * @param stationId - Station whose checks failed.
   * @param actor - Who ran the checks.
   * @returns The station after the failure, inside the station lock.
   */
  async recordChecksFailed(stationId: string, actor: Actor = 'server'): Promise<StationRecord> {
    return this.withStationLock(stationId, () => this.#recordChecksFailedLocked(stationId, actor));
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
   * @throws {CutwrightError} `CR-E9621` when the station is not checking.
   */
  async #recordChecksFailedLocked(
    stationId: string,
    actor: Actor = 'server',
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    if (station.rounds < MAX_AUTO_FIX_ROUNDS) {
      station.rounds += 1;
      return this.transition(station, 'checks-failed', actor, 'Checks failed; agent revises.');
    }
    return this.transition(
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
    return this.withStationLock(stationId, () =>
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
   * @throws {CutwrightError} `CR-E9621` outside changes-requested/revising.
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
      this.requireTransition(station, 'revised');
    }
    if (station.state === 'changes-requested') {
      // A requested-changes revision starts a new draft cycle, so the
      // fix rounds spent on the previous draft no longer count against
      // it; the revising path (checks-failed) keeps accumulating.
      station.rounds = 0;
      station = await this.transition(station, 'start-revision', actor, 'Revision started.');
    }
    const edit = await this.requireEdit(station.editId);
    const latest = await this.latestVersion(station.editId);
    const version = await this.appendVersion(
      edit,
      latest.spec,
      actor,
      `Manual revision of ${station.name}.`,
    );
    station.draftVersionId = version.id;
    await this.store.saveStation(station);
    const rendering = await this.transition(
      station,
      'revised',
      actor,
      'Revision written; render started.',
    );
    // The revision landed: attach its spec diff to every pending feedback
    // row of this station that still waited for the response.
    await this.attachStationRevisionResponse(
      station,
      latest.id,
      version.id,
      diffSpecs(latest.spec, version.spec),
    );
    const finished = await this.finishRenderCycle(rendering, actor, options);
    // Collect the open note ids before resolving: afterwards every note
    // looks resolved, so the ids the stream must announce would be lost.
    // Live clients clear a note only on its `note.resolved` event, so
    // each newly resolved note publishes one, in write order.
    const openNoteIds = (await this.store.listNotesForStation(station.id))
      .filter((note) => note.resolvedByVersionId === null)
      .map((note) => note.id);
    await this.store.resolveNotesForStation(station.id, version.id);
    for (const noteId of openNoteIds) {
      await this.publish(finished.projectId, {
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
    return this.withStationLock(stationId, () =>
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
   * @throws {CutwrightError} `CR-E9621` outside awaiting-approval.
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
        : await this.store.getVersion(station.draftVersionId);
    const version = draft ?? (await this.latestVersion(station.editId));
    station.approvedVersionId = version.id;
    station.outputHashes = computeStationOutputHashes(version.spec, station.name);
    const approvalText = reason?.trim() ? reason.trim() : 'Approved.';
    const approved = await this.transition(
      station,
      'approve',
      `user:${userId}` as Actor,
      approvalText,
    );
    // Approval is the next decision on this station: settle the pending
    // feedback it accepted, then record the approval itself.
    await this.settleStationFeedback(station, 'approve');
    await this.recordStationFeedback(station, {
      kind: 'approve',
      authorId: userId,
      text: approvalText,
    });
    const siblings = await this.store.listStationsForEdit(station.editId);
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
    return this.withStationLock(stationId, () =>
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
   * @throws {CutwrightError} `CR-E9621` outside awaiting-approval.
   */
  async #requestChangesStationLocked(
    stationId: string,
    userId: string,
    reason?: string,
  ): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    const requested = await this.transition(
      station,
      'request-changes',
      `user:${userId}` as Actor,
      reason?.trim() ? reason.trim() : 'Changes requested.',
    );
    // Requesting changes is the next decision on responded feedback;
    // unanswered notes stay pending for the revision it starts.
    await this.settleStationFeedback(station, 'request-changes');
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
    return this.withStationLock(stationId, () =>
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
   * @throws {CutwrightError} `CR-E9625` without a reason, `CR-E9621`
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
      throw new CutwrightError(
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
    const drafting = await this.transition(station, 'redo', `user:${userId}` as Actor, text);
    // Redo throws the draft away: pending feedback on it changed again,
    // and the redo reason itself becomes a new pending feedback row.
    await this.settleStationFeedback(station, 'redo');
    await this.recordStationFeedback(station, {
      kind: 'redo',
      authorId: userId,
      text,
    });
    const rendering = await this.transition(
      drafting,
      'drafted',
      'server',
      'Redraft spec written; render started.',
    );
    return this.finishRenderCycle(rendering, 'server', {});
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
    return this.withStationLock(stationId, () => this.#addNoteLocked(stationId, userId, input));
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
   * @throws {CutwrightError} `CR-E9625` when the scope fields are invalid.
   */
  async #addNoteLocked(stationId: string, userId: string, input: NoteInput): Promise<Note> {
    const station = await this.requireStation(stationId);
    const parsed = NoteInputSchema.safeParse(input);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new CutwrightError(
        finding(DIRECT_CHANGE_INVALID_CODE, {
          message: `Invalid note: ${details}`,
          hint: 'Give a range note startFrame and endFrame, a frame note startFrame, and a caption or take note its ref.',
          data: { stationId },
        }),
      );
    }
    const data = parsed.data;
    const note: Note = {
      id: this.idFactory(),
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
    const saved = await this.store.saveNote(note);
    await this.publish(station.projectId, {
      type: 'note.added',
      edit: station.editId,
      station: stationId,
      note: saved,
    });
    if (station.state === 'approved') {
      await this.transition(
        station,
        'reopen',
        `user:${userId}` as Actor,
        `Note: ${saved.text.slice(0, 120)}`,
      );
      // Reopening an approved station changes its output again: earlier
      // pending feedback, including the approval row, is changed-again.
      await this.settleStationFeedback(station, 'reopen');
    }
    await this.recordStationFeedback(station, {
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
   * @throws {CutwrightError} `CR-E9620` for an unknown station.
   */
  async listNotes(stationId: string): Promise<Note[]> {
    await this.requireStation(stationId);
    return this.store.listNotesForStation(stationId);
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
   * @throws {CutwrightError} `CR-E9621` when an approved station lost its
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
    for (const listed of await this.store.listStationsForEdit(editId)) {
      if (listed.state !== 'approved') {
        continue;
      }
      // One station at a time inside its lock, re-read there: a caller
      // holding the lock of the station it just changed never waits on
      // itself, because that station is no longer approved by now.
      const reopened = await this.withStationLock(listed.id, async () => {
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
        await this.transition(station, 'invalidate', actor, reason, changedRanges);
        // An invalidated approval did not hold: settle its pending rows.
        await this.settleStationFeedback(station, 'invalidate');
        await this.publish(station.projectId, {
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
    return this.withStationLock(stationId, () =>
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
    const notes = await this.store.listNotesForStation(stationId);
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
      await this.store.resolveNotesById(stationId, versionId, matchingIds);
      // Live clients clear a note only on its `note.resolved` event, so
      // publish one per newly resolved note after the store write.
      for (const noteId of matchingIds) {
        await this.publish(station.projectId, {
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
   * @throws {CutwrightError} `CR-E9623` on an unconfirmed conflict,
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
    const prior = (await this.store.listDirectChangesForStation(stationId))
      .filter((record) => record.target === target)
      .at(-1);
    if (prior !== undefined && prior.authorId !== userId && options.confirm !== true) {
      throw new CutwrightError(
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
    this.requireTransition(station, 'direct-change');
    const actor = `user:${userId}` as Actor;
    const version = await this.appendVersion(
      edit,
      applied.spec,
      actor,
      `Direct change ${target} at ${station.name}.`,
    );
    station.draftVersionId = version.id;
    const rendering = await this.transition(
      station,
      'direct-change',
      actor,
      `Direct change: ${directChangeSummary(change)}`,
      applied.changedRanges,
    );
    const finished = await this.finishRenderCycle(rendering, 'server', {});
    // A direct change answers waiting notes with its own spec diff and is
    // itself a feedback row; earlier responded rows changed again.
    const directChanges = diffSpecs(latest.spec, applied.spec);
    const directResponseDiff = buildResponseDiff(latest.id, version.id, directChanges);
    await this.settleStationFeedback(station, 'direct-change');
    await this.attachStationRevisionResponse(station, latest.id, version.id, directChanges);
    await this.recordStationFeedback(station, {
      kind: 'direct-change',
      authorId: userId,
      range: feedbackRangeForDirectChange(applied.changedRanges),
      topic: feedbackTopicForDirectChange(change),
      text: directChangeSummary(change),
      responseDiff: directResponseDiff,
      createdAt: version.createdAt,
    });
    await this.#resolveMatchingNotes(finished, change, applied.changedRanges, version.id);
    await this.store.appendDirectChange({
      id: this.idFactory(),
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
