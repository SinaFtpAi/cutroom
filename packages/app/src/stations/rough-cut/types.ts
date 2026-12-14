/**
 * App-side shapes for the rough-cut station (task P10.08, split a).
 * Segments and shots arrive as timeline items at the edit rate (the
 * P10.04 timeline shapes); a cut point is the start frame of every
 * shot after the first, named by that shot's id because the frozen
 * direct change (`cut-nudge` in `packages/server/src/contracts/
 * stations.ts`) names its cut by a string the server resolves.
 */

/**
 * One cut point of the rough cut: the frame where a new shot starts,
 * identified by the starting shot's id.
 */
export interface CutPoint {
  /** Id of the shot that starts at this cut. */
  id: string;
  /** First frame of the shot starting here. */
  frame: number;
}
