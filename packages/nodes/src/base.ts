/**
 * The `base` node kind (task P4.07, feature F-35): renders
 * `base.mp4` from P4.06 camera rows, porting the Studio series kit
 * `build.py` `base` command. Per frame the node area-downscales the
 * source to the `work` share (kit WORK 0.6; reel 15 overrides to
 * 0.75 so zoom 1.30 stays a downscale), then warps sub-pixel onto
 * the output grid with that frame's camera row: bicubic (Keys,
 * A = -0.75, the OpenCV INTER_CUBIC kernel the kit uses), border
 * replicate for layouts `F` and `P`, black border for `S` (its top
 * band sits under the bench, above the source). When an alpha is
 * wired, the kit matte-split grade is applied on the warped frame:
 * the person carries the S-curve contrast, the background carries
 * desaturation and exposure, blended by the warped, feather-blurred
 * alpha mask (kit `person_contrast`, `bg_saturation`,
 * `bg_exposure_stops`, `bg_feather_px`). The output is a master
 * encode (CRF 12, dense keyframes: one GOP per second, bt709 tv)
 * holding exactly one frame per camera row, so the frame count is
 * the timeline frame count by construction; a short input refuses
 * with CR-E3503 instead of padding.
 *
 * Inputs: `video` is the cut, graded picture on the reel timeline
 * at source size (the row x0/y0/scale geometry is in source
 * pixels); `camera` is the P4.06 `camera.json` document. The
 * optional `alpha` is a gray video on the same reel timeline at
 * `alphaScale` of the source size (the kit takes-alpha shape,
 * already segment-cut onto reel frames by its producer); it is
 * warped bilinearly with a black border like the kit, blurred to
 * the feather width, and only then blended. Without an alpha the
 * warp is a plain resample of the (already graded) input.
 *
 * The render profile (task P8.08) sizes the output picture: draft
 * derives the 720p proxy size from the format, final keeps the
 * explicit width and height pair or the format size. Without a
 * wired format or camera the kind performs the profile encode of
 * its wired video directly (draft `veryfast` CRF 23, final `medium`
 * CRF 12, dense keyframes), which is the profile-sized base the
 * matte and camera nodes read.
 */
export {
  BASE_DECODER_MEMORY_MB,
  BASE_ALPHA_DECODER_MEMORY_MB,
  BASE_ENCODER_MEMORY_MB,
  BASE_MEMORY_MB,
  BaseParamsSchema,
  buildBaseDecodeArgs,
  buildBaseAlphaDecodeArgs,
  buildBaseEncodeArgs,
  validateBaseCameraRows,
} from './base-params.js';
export type {
  BaseParams,
  BuildBaseDecodeArgsOptions,
  BuildBaseAlphaDecodeArgsOptions,
  BuildBaseEncodeArgsOptions,
} from './base-params.js';
export { warpRgbFrame, warpAlphaFrame, blurAlphaMask, applySplitGrade } from './base-frames.js';
export type {
  WarpRgbFrameOptions,
  WarpAlphaFrameOptions,
  ApplySplitGradeOptions,
} from './base-frames.js';
export { baseChildFailure } from './base-child.js';
export type { BaseChildOutcome, BaseChildFailureOptions } from './base-child.js';
export { createBaseNode, baseNode } from './base-node.js';
export type { CreateBaseNodeOptions, BaseNodeResult, BaseNodeKind } from './base-node.js';
