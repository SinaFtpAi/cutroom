/**
 * The `camera` node kind (task P4.06, feature F-35): one camera row
 * per reel frame, ported from the Studio series kit `build.py`
 * `camera` command. For every frame the row names its segment,
 * layout (`F`, `S` or `P`), shot and shot start, the drifted zoom,
 * the source window (`x0`, `y0`, `scale`) that maps output pixels to
 * source pixels, the eye anchor in output pixels, and the head
 * position and shoulder width in output pixels, so the base node
 * (P4.07) warps the footage with one row per frame and graphics can
 * follow the head without re-deriving the framing.
 *
 * The pure planner ({@link planCameraRows}) owns every frame
 * decision; `execute` only reads the tighten timeline and the matte
 * head document, maps them onto planner segments, and writes
 * `camera.json` in the kit document shape (`{fps, frames, rows}`).
 *
 * Shot starts follow the 2026-11-11 playbook lesson: every shot's
 * start frame is computed before any end frame, because computing
 * them in one loop once left the first shot's end at 0 and silently
 * skipped every layout switch and punch inside a take. Layout `P`
 * (paper, 2026-11-27) frames like `F` but its rows are flagged
 * `personFree`, because the paper sheet covers the person in the
 * base render; a frame whose head row measures nobody is flagged
 * the same way and carries null head fields instead of invented
 * numbers.
 */
export {
  CAMERA_MEMORY_MB,
  CAMERA_DEFAULT_EYE_F,
  CAMERA_DEFAULT_EYE_S,
  CameraEyeTableSchema,
  CameraParamsSchema,
  CameraRowSchema,
  CameraDocumentSchema,
} from './camera-types.js';
export type {
  CameraEyeTable,
  CameraParams,
  CameraLayout,
  CameraHeadOffset,
  CameraShotInput,
  CameraSegmentInput,
  CameraPlanInput,
  CameraRow,
  CameraDocument,
} from './camera-types.js';
export { takeIdForSegment, planCameraRows } from './camera-plan.js';
export { createCameraNode, cameraNode } from './camera-node.js';
