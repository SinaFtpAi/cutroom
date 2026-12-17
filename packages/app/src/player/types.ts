/**
 * App-side shapes for the player and timeline (task P10.04). The app
 * may import only `@cutwright/schema` among Cutwright packages
 * (`plan/architecture.md` section 2), so the rational edit rate and
 * the frame selection the server contract carries (branded `Rate`
 * and `FrameRange` in `@cutwright/core`) are mirrored here as plain
 * numbers and parsed at the boundary in `./rate.js`. Internal time
 * is always integer frames at the edit rate (constitution C3);
 * seconds exist only at the edges: the video element clock, the
 * range inputs and this mirror.
 */

/**
 * The edit's rational frame rate: `num / den` frames per second, for
 * example `30 / 1` or NTSC `30000 / 1001`. Kept exact because a
 * rounded properties float drifts by a frame within seconds.
 */
export interface EditRate {
  num: number;
  den: number;
}

/**
 * One end-exclusive span of frames: `start` is included, `end` is
 * the first frame after the span, so frames 120 to 240 cover 4.0 to
 * 8.0 seconds at 30 fps.
 */
export interface FrameSelection {
  start: number;
  end: number;
}
