/**
 * The `overlay` node kind (task P3.07): one image card composited over a
 * video. The card is cropped (in source pixels, before scaling), scaled
 * with lanczos, optionally ringed with a border (a `pad` of the border
 * colour around the scaled card), and placed at an explicit pixel
 * position. Visibility is timed in frames: the card shows on frames
 * `startFrame` to `endFrame - 1` and nowhere else, with optional alpha
 * fade-in and fade-out frame counts inside that window. An optional
 * scrim (off by default, per Demo's v3 decision) darkens a padded
 * rectangle behind the card for the same window; it does not fade.
 *
 * Timing uses the frame number (`between(n,...)`) rather than seconds so
 * the window is exact at any rate, as constitution C3 requires, and the
 * end frame is exclusive, the timeline convention used across Cutroom
 * (a shot ending at frame 45 is not on frame 45). The card input is
 * looped at the timeline rate and re-timed with `setpts`, so card frame
 * numbers line up with video frame numbers. The output is an
 * intermediate encode: the source audio is copied untouched and the
 * picture is encoded at a high-quality CRF the later final encode
 * replaces. Like every node, it writes its output under `ctx.tmpDir`
 * and returns that path; the executor publishes it into the store.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe both inputs, composite, verify
 * the output and stamp its asset in one dispatch (the same shape as the
 * other node kinds in this package).
 */
export { OVERLAY_MEMORY_MB, OverlayParamsSchema, scaledCardSize } from './overlay-types.js';
export type { OverlayParams, BuildOverlayArgsOptions } from './overlay-types.js';
export { buildCardPrepareArgs, buildOverlayArgs, assertOverlayOutput } from './overlay-args.js';
export type { BuildCardPrepareArgsOptions, AssertOverlayOutputOptions } from './overlay-args.js';
export { createOverlayNode, overlayNode } from './overlay-node.js';
