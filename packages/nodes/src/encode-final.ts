/**
 * The `encode-final` node kind (task P3.08): the story delivery encode
 * that closes the pipeline. The picture and audio are encoded with the
 * media package's `delivery` preset (libx264 CRF 18, high profile,
 * BT.709 tags, `+faststart`, AAC 320 kbit/s at 48 kHz stereo), which is
 * the story profile the export QA gate measures, and the result is
 * verified frame-exact before anything is renamed into place.
 *
 * Captions follow the preset engine. With `libass`, the ASS script the
 * captions step produced is burnt into the picture first (`subtitles`
 * filter with `fontsdir`, the P3.05 form) at intermediate quality, and
 * the delivery encode then runs on the captioned file, so the burnt
 * text survives at delivery quality while the audio is encoded once.
 * With `hyperframes`, the caption block was already composited by the
 * render steps upstream and this node only encodes. With `none`, it
 * encodes the plain picture. The ASS script is a graph input asset
 * (`captionsAss`), not a path param (task P3.08 review, finding 7):
 * the executor hashes every declared input into the cache key, so
 * editing the script at the same path invalidates a stale captioned
 * encode instead of reusing it. Core requires every declared input
 * wired, so non-libass runs wire a dummy captions asset this node
 * never reads, the same contract punch declares for its head track.
 * The fonts directory stays a param: fonts ship with the Cutwright
 * install under `assets/fonts`, pinned by `setup.sh`. Their content
 * hashes join every cache key through `paramFilePaths` (finding 9),
 * so replacing a bundled font invalidates a stale captioned encode
 * instead of reusing it, and `execute` verifies the ASS script's
 * required font family actually exists in the directory before
 * burning.
 *
 * Chunked mode (task P8.13, F-97; params `chunked`): instead of the
 * media whole-file delivery encode, `execute` routes the finished
 * picture through the render package's `renderChunked` engine, which
 * encodes cached closed-GOP chunks of about 2 s and splices them by
 * stream copy with the audio encoded once. Chunk keys hash this
 * node's per-frame decoded-picture hashes ({@link videoFrameHashes})
 * inside each chunk range, so a rerun whose unchanged ranges decode
 * pixel-identically reuses those chunks and rebuilds only the ranges
 * a fix touched; the node's log line reports both counts. Reuse is
 * safe by construction (an identical decoded frame hashes
 * identically), never by file identity. One honest limit: the libass
 * burn re-encodes the whole intermediate, so after a libass caption
 * fix every decoded frame differs from the previous burn and chunked
 * mode rebuilds all chunks (correct output, no speedup) until the
 * burn writes a pixel-preserving intermediate. Chunked mode needs
 * the input's audio stream to mux and refuses silent inputs.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, optionally burn captions,
 * encode, verify and stamp its asset in one dispatch (the same shape
 * as the other node kinds in this package).
 */
export {
  ENCODE_FINAL_MEMORY_MB,
  EncodeFinalParamsSchema,
  buildCaptionBurnArgs,
  assertEncodeFinalOutput,
  encodeFinalParamFilePaths,
} from './encode-final-args.js';
export type {
  EncodeFinalParams,
  BuildCaptionBurnArgsOptions,
  AssertEncodeFinalOutputOptions,
} from './encode-final-args.js';
export { assFontFamilies, fontFileFamilies } from './encode-final-fonts.js';
export { videoFrameHashes } from './encode-final-hashes.js';
export type { VideoFrameHashesOptions } from './encode-final-hashes.js';
export { createEncodeFinalNode, encodeFinalNode } from './encode-final-node.js';
