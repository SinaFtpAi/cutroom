/**
 * The `sfx` node kind (task P6.03): anchored sound-effect cues mixed
 * onto the soundtrack. The soundtrack is the wired `voice` audio
 * asset when one is connected (the tighten/voice-clean chain, task
 * P6.09 fix round finding 2: the picture nodes drop audio, so the
 * processed voice travels on its own port and is muxed here, the
 * first node of the sound tail), otherwise the input video's own
 * audio stream. Each cue lands where its anchor resolves
 * in timeline frames (the same anchor kinds a graphics cue carries:
 * a frame, a segment start or end, a named marker, or a word occurrence
 * in a segment), and the sample is placed by its measured peak, never
 * by its file start: many library hits carry a quiet head before the
 * transient, so placing the file start on the anchor would put the
 * audible hit late by that head (the peak-delay lesson). Gains are in
 * decibels, applied exactly (`normalize=0` on the mix), and the picture
 * is stream-copied so no second picture decode happens. The output is
 * float PCM in a MOV intermediate like `audio-chain`; the later mix and
 * loudness steps master it.
 *
 * Sounds resolve from the workspace library directory (`sound/sfx/` by
 * default, passed absolute by the wiring) rather than arriving as input
 * assets: the edit names a sound (`click-soft`), the node finds the one
 * library file carrying that stem, and the library's credits file must
 * mention every sound used, so an uncredited effect refuses here instead
 * of reaching the final. Sample contents are not graph inputs yet, so
 * they do not enter the cache key (see the P6.09 wiring note in the task
 * report).
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, resolve anchors and library
 * sounds, measure peaks, mix, verify and stamp its asset in one
 * dispatch (the same shape as the other node kinds in this package).
 */
export {
  SFX_MEMORY_MB,
  SfxAnchorParamsSchema,
  SfxCueParamsSchema,
  SfxSegmentParamsSchema,
  SfxMarkerParamsSchema,
  SfxWordParamsSchema,
  SfxParamsSchema,
} from './sfx-types.js';
export type {
  SfxAnchorParams,
  SfxCueParams,
  SfxSegmentParams,
  SfxMarkerParams,
  SfxWordParams,
  SfxParams,
  SfxAnchorTables,
  ResolveSfxSoundFileResult,
  SfxPlacement,
  BuildSfxArgsOptions,
  MeasureSfxPeakOptions,
  MeasureSfxPeakResult,
  FindPeakSampleResult,
} from './sfx-types.js';
export { resolveSfxAnchorFrame, isSoundCredited, resolveSfxSoundFile } from './sfx-library.js';
export {
  findPeakSample,
  sfxPlacementForPeak,
  measureSfxPeak,
  buildSfxArgs,
  assertSfxOutput,
} from './sfx-build.js';
export type { AssertSfxOutputOptions } from './sfx-build.js';
export { createSfxNode, sfxNode } from './sfx-node.js';
