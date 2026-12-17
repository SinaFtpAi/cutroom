/**
 * The `audio-chain` node kind (task P3.08): the story audio finish that
 * runs after the overlay. Every shot of the timeline is trimmed from the
 * input audio, highpassed at 80 Hz, faded in over 0.02 s and out over
 * 0.04 s, and the faded branches are concatenated back into one stream
 * in shot order. An optional limiter (the preset master ceiling) guards
 * the concat, and the whole
 * stream is then mastered with two-pass `loudnorm`: a measurement pass
 * (`print_format=json`) reads the integrated loudness, true peak, LRA
 * and threshold from ffmpeg's stderr report, and the apply pass bakes
 * those measured values into the second loudnorm filter, so the output
 * lands on the preset master instead of guessing one gain.
 *
 * Inputs and outputs: the node takes the overlaid video and returns a
 * video carrying the chained audio. The picture stream is copied
 * untouched (`-c:v copy`); only the audio is decoded, so no second 4K
 * picture decode happens here (constitution C9). The audio is written
 * as float PCM in a MOV intermediate that the final encode re-encodes
 * to AAC. Shots tile the input exactly (the punch rule): a gap would
 * drop audio and an overlap would repeat it, and neither may pass
 * silently. When no shots are declared, the whole input is one shot, so
 * the chain fades only the head and tail.
 *
 * Measured spans (task P3.08 fix round, finding 3): when the
 * `timeline` input is wired, shot spans are recomputed from the
 * measured cut-plan timeline by {@link deriveAudioShotsFromTimeline}
 * - measured segment edges supersede the declared edit spans, so a
 * declared tiling that no longer matches the measured input never
 * reaches the tiling refusal. Derivation places children with the
 * core timeline placement and refuses a measured timeline whose
 * rate disagrees with the run rate (task P3.08 review round 2,
 * finding 6). The `timeline` port follows the punch
 * head-track precedent: core requires every declared input wired, so
 * direct callers that wire no timeline keep the params `shots`
 * fallback instead of an optional port the graph cannot spell.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, measure, apply, verify and
 * stamp its asset in one dispatch (the same shape as the other node
 * kinds in this package).
 */
export {
  AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS,
  AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS,
  AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ,
  AUDIO_CHAIN_MEMORY_MB,
  STORY_AUDIO_HIGHPASS_HZ,
  STORY_FADE_IN_SECONDS,
  STORY_FADE_OUT_SECONDS,
  AudioChainShotParamsSchema,
  AudioChainDeclaredShotSchema,
  AudioChainParamsSchema,
} from './audio-chain-types.js';
export type {
  AudioChainShotParams,
  AudioChainDeclaredShotParams,
  AudioChainParams,
  BuildAudioChainArgsOptions,
  BuildAudioChainMeasureArgsOptions,
} from './audio-chain-types.js';
export {
  timelineVideoSpans,
  deriveAudioShotsFromTimeline,
  readMeasuredTimeline,
} from './audio-chain-timeline.js';
export type { TimelineSpan } from './audio-chain-timeline.js';
export {
  buildAudioChainMeasureArgs,
  buildAudioChainArgs,
  assertAudioChainOutput,
} from './audio-chain-args.js';
export type { AssertAudioChainOutputOptions } from './audio-chain-args.js';
export { createAudioChainNode, audioChainNode } from './audio-chain-node.js';

// Re-exported so `@cutwright/nodes` consumers keep one import path; the
// parser home is beside the loudnorm builders in `@cutwright/media`
// (task P3.08 review, finding 11).
export { parseLoudnormMeasurement } from '@cutwright/media';
