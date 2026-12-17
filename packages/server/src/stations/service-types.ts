import type { FrameRange } from '@cutwright/core';
import type { StationKind, StationName } from '@cutwright/schema';

import type { EventHub } from '../events/hub.js';
import type { StationFeedbackSink } from './feedback.js';
import type { StationRecord, StationStore } from './store.js';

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
