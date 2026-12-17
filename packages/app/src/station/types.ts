import type { StationName, StationState } from '@cutwright/schema';

/**
 * App-side shapes for the station frame (task P10.03). The app may
 * import only `@cutwright/schema` among Cutwright packages
 * (`plan/architecture.md` section 2), so the frame ranges and rows the
 * server contract carries (`@cutwright/core` `FrameRange`, the database
 * `JsonFrameRange`) are mirrored here as plain numbers and parsed at
 * the boundary in `./api.js` and `./stream.js`.
 */

/**
 * One end-exclusive span of frames, as the server contract sends it
 * (`FrameRange` in `@cutwright/core`, `changed_ranges` jsonb in the
 * database). Fields are plain numbers because the branded `Frame`
 * type lives in a package the app may not import.
 */
export interface StationFrameRange {
  start: number;
  end: number;
}

/**
 * One station of an edit, as `GET /api/edits/:id/stations` returns it
 * (the `stations` table of `plan/architecture.md` section 11, with the
 * name and state vocabulary of `@cutwright/schema`). `rounds` is the
 * station's round count shown in the frame head; it defaults to 0
 * when a reply omits it.
 */
export interface StationSummary {
  id: string;
  editId?: string;
  name: StationName;
  state: StationState;
  ordinal?: number;
  rounds: number;
}

/**
 * A person's soft lock on a station (`station_holds`), with the
 * holder's display name when the server or the caller can supply one:
 * the frozen hold event carries only the user id, so the name is
 * optional and the frame falls back to the id.
 */
export interface StationHoldView {
  stationId: string;
  userId: string;
  // Boundary parsers infer zod optionals as `string | undefined`, so
  // this field admits the explicit undefined they produce.
  userName?: string | undefined;
  acquiredAt: string;
  renewedAt: string;
  expiresAt: string;
}

/**
 * One finding on the current draft, linked to a frame or a frame
 * range when the checker could name one. The shape mirrors a finding
 * of the app API (`./api/findings.js` in the shell) reduced to what
 * the frame shows: code, message, hint and position.
 */
export interface DraftFindingView {
  code: string;
  message: string;
  hint?: string;
  severity?: 'error' | 'warning' | 'info';
  frame?: number;
  startFrame?: number;
  endFrame?: number;
}

/**
 * One problem the judge found on the current draft, linked to a frame
 * or a frame range (`judge_scores.problems` of `plan/architecture.md`
 * section 11). The judge never approves; the frame only links each
 * problem to its frames.
 */
export interface JudgeProblemView {
  message: string;
  frame?: number;
  startFrame?: number;
  endFrame?: number;
}
