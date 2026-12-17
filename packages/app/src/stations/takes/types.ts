import type { StationFrameRange } from '../../station/types.js';

/**
 * App-side shapes of the takes station (task P10.06): one script line
 * with its candidate takes as playable clips, the agent's pick and
 * its reason, and the take the draft currently uses. The app may
 * import only `@cutwright/schema`, so these views are plain data the
 * caller loads (section 12 of `plan/architecture.md` carries the
 * station routes; the P9 draft route is not built yet) and this
 * module parses at the boundary in `./api.js`.
 *
 * Times are integer frames at the edit rate, never float seconds
 * (constitution C3, as in the player of P10.04): the picks page of
 * `packages/takes` times its clips in proxy seconds for CLI mode,
 * and the server draft that feeds this station converts once, at
 * its own edge, the way the spec compiler does.
 */

/**
 * One candidate take of a line, as the station shows it: a playable
 * clip when the draft carries one, the agent's pick flag with the
 * short reason behind it, and the words spoken inside the take.
 */
export interface TakeCandidateView {
  /** Stable take id inside its line, such as `take-2`. */
  id: string;
  /** 1-based take number within its line, in file order. */
  number: number;
  /** Take start frame at the edit rate (inclusive). */
  startFrame: number;
  /** Take end frame at the edit rate (exclusive). */
  endFrame: number;
  /** Whether this is the agent's suggested take. */
  agentPick: boolean;
  /** Short reason the agent picked (or scored) this take; may be empty. */
  reason: string;
  /** Transcript words spoken inside the take; may be empty. */
  transcript: string;
  /** Preview clip URL, when the draft carries one. */
  clipSrc?: string | undefined;
}

/**
 * One script line of the takes draft, with the take the draft
 * currently uses (`selectedTakeId`, absent while the caller has not
 * loaded a choice; the station then falls back to the agent pick,
 * then the first take, exactly as the picks page defaults).
 */
export interface TakeLineView {
  /** Script line id, such as `17a`. */
  id: string;
  /** The line as written in the script, in Persian or English. */
  script: string;
  /** Whether the line may be left out of the reel. */
  optional: boolean;
  /** Candidate takes in file order; may be empty when nothing matched. */
  takes: readonly TakeCandidateView[];
  /** The take the draft currently uses, by id, when one is chosen. */
  selectedTakeId?: string | undefined;
}

/**
 * A person's small exact change that needs no agent, for the takes
 * station: pick another take of a line (`plan/architecture.md`
 * section 12, `POST /api/stations/:id/direct-change`; the frozen
 * `DirectChange` take variant of `@cutwright/server`). The app may not
 * import the server package, so the one variant this station sends
 * is mirrored here and parsed at the boundary in `./api.js`.
 */
export interface TakeDirectChange {
  /** Change kind discriminator. */
  kind: 'take';
  /** Script line id whose take changes. */
  line: string;
  /** Id of the take to use. */
  take: string;
}

/**
 * What a take direct change came back with, as far as this station
 * needs it: the edit-timeline frame ranges the re-planned cut
 * changed, so the rough-cut station can show the same ranges as
 * changed (the `changedRanges` of the station event for a direct
 * change). Empty when the reply names none. The station never
 * derives ranges from the takes themselves: their frames are source
 * footage, not edit-timeline frames, and the `station.changed` event
 * carries the real ranges.
 */
export interface TakeDirectChangeResult {
  /** Edit-timeline frame ranges the re-plan changed, in server order. */
  changedRanges: StationFrameRange[];
}

/**
 * The outcome of one successful take change, handed to the caller so
 * the next station (rough cut) shows the change: the line, the take
 * it used before and now, and the edit-timeline frames that changed.
 */
export interface TakeChangeOutcome {
  /** Script line id whose take changed. */
  lineId: string;
  /** Take in the cut before the change, when there was one. */
  previousTakeId?: string | undefined;
  /** Take now in the cut. */
  takeId: string;
  /** Edit-timeline ranges the reply named; empty when it named none. */
  changedRanges: StationFrameRange[];
}
