/**
 * The `cut-reel` node kind (pulled forward from task P4.03 by the
 * P3.09 fix round, finding 1): assembles the measured cut-plan
 * timeline into one cut video. Each measured clip is trimmed by
 * frame from its own source file (the timeline clip's `sourcePath`,
 * written by cut-plan), scaled to the first clip's canvas, stamped
 * at the timeline rate, one clip per ffmpeg invocation so only one
 * source decodes at a time under the declared single 4K decoder, then
 * joined by stream copy in timeline order with its audio trimmed to
 * the same span. The output is a near-lossless intermediate: punch
 * reframes it per shot and the final encode replaces it, so the
 * assembly encode never decides delivery quality. Gaps, mixed audio
 * presence and mixed displayed source sizes refuse `CR-E3003`
 * instead of fabricating black or silent frames the cut plan never
 * measured, or distorting a source onto a foreign canvas.
 *
 * Measured edges (task P4.03): when `wordsPath` is given, every
 * clip edge is proved against silence measured on the raw mic
 * audio (plus the aligned words) before assembly, and a clipped
 * onset or tail, a breath or click burst, or a verdict word across
 * a join refuses `CR-E3301` with the RMS edge trace. Every audio
 * clip carries the 8 ms join fades, so no splice click survives
 * the join. When `segmentsPath` is given, the assembled segments
 * are written there as the generated `edit/segments.yaml` list
 * `edit.yaml` references, which the agent then refines.
 */
export {
  CUT_REEL_MEMORY_MB,
  CutReelParamsSchema,
  renderSegmentsYaml,
  planSegmentsFromChoices,
} from './cut-reel-params.js';
export type {
  CutReelParams,
  CutReelSegmentRow,
  CutReelChoiceInput,
  PlanSegmentsFromChoicesResult,
  CutReelClip,
  BuildCutReelClipArgsOptions,
  BuildCutReelConcatArgsOptions,
} from './cut-reel-params.js';
export {
  buildCutReelClipArgs,
  buildCutReelConcatArgs,
  buildCutReelAudioArgs,
  buildCutReelFinalMuxArgs,
} from './cut-reel-args.js';
export type {
  BuildCutReelAudioArgsOptions,
  BuildCutReelFinalMuxArgsOptions,
} from './cut-reel-args.js';
export { createCutReelNode, cutReelNode } from './cut-reel-node.js';
