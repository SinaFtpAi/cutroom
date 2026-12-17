/**
 * The `tighten` node kind (task P4.04, feature F-32): the silence-cut
 * pass over an assembled cut reel, ported from the Studio series kit
 * `build.py audio` step. Every segment is shrunk to its real speech
 * frames measured on the assembled audio, the preset gaps are laid
 * between the speech pieces (the act range inside segments and
 * between acts, the chapter range before a segment a marker in
 * `edit.yaml` opens), and a setup segment may run faster through
 * `atempo`. Word membership follows the shrunk speech times the cut
 * used, never the original ASR midpoints (playbook 2026-10-21), so
 * the word count in equals the word count out for every word inside
 * a segment. Any cut that lands inside an ASR word span is checked
 * at 20 ms level resolution for a loud burst no measured speech
 * claims, and is flagged `CR-W3302` instead of passing silently
 * (the 2026-10-21 sound-burst lesson).
 *
 * Outputs follow the kit step: `voice.wav` (32-bit float PCM, the
 * tightened voice track), `words.json` (the same words on reel
 * times), and `timeline.json` (segments with `f0`, `f1`, `src_in`
 * and mapped shots in output frames) for the camera and base work
 * downstream. The node trims audio only, exactly like the kit step:
 * the picture is rebuilt from the timeline by the base node, so no
 * video stream is decoded here and the kind declares no 4K decoder.
 *
 * The pure planner ({@link planTightenedReel}) owns every frame
 * decision; `execute` only measures, plans, renders the planned
 * pieces and writes the documents, so the gap and word-count
 * properties are pinned without ffmpeg.
 */
export {
  TIGHTEN_MEMORY_MB,
  UNCLAIMED_BURST_CODE,
  TIGHTEN_SAMPLE_RATE_HZ,
  TightenParamsSchema,
} from './tighten-types.js';
export type {
  TightenParams,
  TightenSegmentBlueprint,
  TightenGapRange,
  TightenWordInput,
  TightenSpeechSpan,
  TightenSegmentInput,
  TightenPlanInput,
  TightenedAction,
  TightenedPiece,
  TightenedWord,
  TightenedShotRow,
  TightenedSegmentRow,
  TightenedGap,
  TightenPlan,
} from './tighten-types.js';
export { planTightenedReel } from './tighten-plan.js';
export {
  findUnclaimedBursts,
  buildTightenAtempoChain,
  buildTightenPieceArgs,
  buildTightenSilenceArgs,
} from './tighten-args.js';
export type {
  TightenCutBoundary,
  TightenedBurst,
  FindUnclaimedBurstsOptions,
  BuildTightenPieceArgsOptions,
  BuildTightenSilenceArgsOptions,
} from './tighten-args.js';
export { createTightenNode, tightenNode } from './tighten-node.js';
