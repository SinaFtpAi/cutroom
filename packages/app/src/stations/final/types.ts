import type { StationName } from '@cutwright/schema';

import type { DraftFindingView, JudgeProblemView } from '../../station/types.js';

/**
 * App-side shapes for the final station (task P10.09, F-116): the
 * full-resolution review pack, frame-linked QA and judge results,
 * the cover, stills at cuts, and the earlier station a reopen note
 * names. The app may import only `@cutwright/schema` among Cutwright
 * packages, so frame positions are plain frame numbers normalized
 * at the boundary in `./final.js`.
 */

/**
 * Overall outcome of one QA report.
 */
export type FinalQaStatus = 'pass' | 'fail';

/**
 * One export or cue QA report for the final draft. Findings reuse
 * the station frame's draft-finding shape so codes, messages,
 * hints and frame links render the same way everywhere.
 */
export interface FinalQaReport {
  /**
   * Overall outcome. When omitted, findings decide it: an error
   * finding or one without a severity fails the report.
   */
  status?: FinalQaStatus | undefined;
  /** Integrated loudness in LUFS, shown as a Latin island. */
  loudnessLufs?: number | undefined;
  /** Frame-linked findings; empty on a clean pass. */
  findings?: readonly DraftFindingView[] | undefined;
}

/**
 * The judge report for the final draft. The judge never approves;
 * its problems link to the frames they name.
 */
export interface FinalJudgeReport {
  /** Score the judge gave, when it reports one. */
  score?: number | undefined;
  /** Maximum score, when the judge names one. */
  maxScore?: number | undefined;
  /** Problems found, each linked to its frame or frame range. */
  problems?: readonly JudgeProblemView[] | undefined;
}

/**
 * One full-resolution still at a cut of the final draft.
 */
export interface FinalStill {
  /** Stable still id, such as `still-shot-close`. */
  id: string;
  /** The frame the still shows, at the edit rate. */
  frame: number;
  /** Label shown beside the image, when the draft names one. */
  label?: string | undefined;
  /** Full-resolution image source, when the still is rendered. */
  src?: string | undefined;
}

/**
 * The cover of the final draft: the chosen frame and its rendered
 * image when available.
 */
export interface FinalCover {
  /** The frame the cover comes from. */
  frame: number;
  /** Label shown with the cover, when one is supplied. */
  label?: string | undefined;
  /** Rendered cover image source, when it exists. */
  src?: string | undefined;
}

/**
 * One station the reopen note form may name. It mirrors the station
 * summary's id, name and line ordinal so the final station needs no
 * direct import from the server contract.
 */
export interface FinalStationTarget {
  /** Station id the note posts to. */
  id: string;
  /** Station name from the shared station vocabulary. */
  name: StationName;
  /** Line ordinal, when the server sends one for ordering. */
  ordinal?: number | undefined;
}
