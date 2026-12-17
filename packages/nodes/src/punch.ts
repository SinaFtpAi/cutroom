/**
 * The `punch` node kind (task P3.02): per-shot framing of a cut video.
 * Every shot tiles its span of the input exactly (the first shot starts
 * at frame 0, each shot starts where the previous ended, and the last
 * ends at the final frame), and each shot is framed on its own: a crop
 * rectangle is cut from the full-resolution source around the shot
 * anchor at the shot zoom, then scaled to the output size with lanczos,
 * sharpened with the preset `unsharp`, and stamped with `format`, in
 * the order Studio's Demo2 `build.py` runs its punch
 * (`crop=iw/ZOOM:ih/ZOOM:(iw-ow)/2:(ih-oh)*0.42,scale=1080:1920:flags=lanczos,setsar=1,unsharp=5:5:0.45:5:5:0.0,format=yuv420p,fps=25` - the
 * `setsar=1` stamp is this node's addition so concat accepts every
 * branch, see the shot chain below). Two deviations guard frame
 * identity and aspect (findings 5 and 6): each branch stamps
 * monotonic PTS from its joined frame index before its CFR `fps`
 * stamp (and the joined stream stamps monotonically again after
 * `concat`), and the crop is fitted to the
 * output aspect (through the source SAR) around the anchor so the
 * scale never stretches a mismatched source.
 * One ffmpeg pass decodes the source once (`split` feeds one trimmed
 * branch per shot into `concat`), so a 4K source costs one 4K decoder,
 * held via `decoders4k: 1` (constitution C9). The output is an
 * intermediate encode: the source audio is copied untouched (shots tile
 * the whole input, so nothing is dropped or reordered) and the picture
 * is encoded at a high-quality CRF the later final encode replaces.
 * Like every node, it writes its output under `ctx.tmpDir` and returns
 * that path; the executor publishes it into the store.
 *
 * Anchors: `centre` keeps the source centre, `manual` names the anchor
 * as shares of the source width and height, and `head` reads the head
 * centre from the JSON head-track input. Port contract: `headTrack` is
 * declared like every other input, and core graph semantics require
 * every declared input to be wired (`buildPlan` in graph.ts and the
 * executor both refuse an unwired port); there is no optional-port
 * concept. Anyone planning or executing this kind must therefore
 * always wire `headTrack`: the real track when any shot anchors on the
 * head, otherwise a dummy json asset, which `execute` never reads on
 * the centre/manual path. The P3.09 run wiring owns emitting that dummy
 * (see the TODO(#P3.09|lane-b) on `createPunchNode`). The crop window is
 * centred on the anchor point and clamped inside the source, so the
 * anchor lands on the output centre unless the clamp moves it. The
 * rectangle is snapped down to even pixels because ffmpeg's `crop`
 * snaps sizes and offsets to even internally for subsampled formats
 * such as yuv420p; snapping here first keeps the computed geometry
 * the geometry the encode actually uses. A head
 * anchor is resolved at the shot's first frame: the head track entries
 * are per-frame data, but a punch crop is static within a shot (the
 * build.py form above), and per-frame following belongs to the camera
 * rows of P4.06, which depend on the P4.08a head track.
 * TODO(P4.06): follow the head track per frame inside a head-anchored
 * shot; fix when the P4.08a head-track node supplies the track this
 * node consumes and the P4.06 camera rows define per-frame crop
 * following for it.
 */
export {
  PUNCH_MEMORY_MB,
  PUNCH_DEFAULT_UNSHARP,
  PunchUnsharpSchema,
  PunchAnchorSchema,
  PunchShotParamsSchema,
  PunchDeclaredShotSchema,
  PunchParamsSchema,
  PunchHeadTrackFrameSchema,
  PunchHeadTrackSchema,
} from './punch-types.js';
export type {
  PunchUnsharpParams,
  PunchAnchor,
  PunchShotParams,
  PunchDeclaredShotParams,
  PunchParams,
  PunchHeadTrackFrame,
  PunchHeadTrack,
  PunchCropRectangleOptions,
  PunchCropRectangle,
  BuildPunchArgsOptions,
} from './punch-types.js';
export {
  derivePunchShotsFromTimeline,
  punchCropRectangle,
  anchorShareForShot,
} from './punch-geometry.js';
export { buildPunchArgs, assertPunchOutput } from './punch-args.js';
export type { AssertPunchOutputOptions } from './punch-args.js';
export { createPunchNode, punchNode } from './punch-node.js';
