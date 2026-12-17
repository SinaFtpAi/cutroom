/**
 * Public API of the typed ffmpeg filtergraph builder (task P2.03):
 * per-filter builders for video, audio and composite filters, the
 * labelled {@link FilterGraph} assembler, chain joiners for simple
 * `-vf`/`-af` use, and filtergraph escaping for paths and text.
 *
 * Every builder returns ffmpeg filter text and throws `CR-E3003` (a
 * `CutwrightError`) on an argument ffmpeg would reject or misparse, so a
 * bad graph fails where it is built instead of inside an ffmpeg run.
 */
export { escapeFilterPath, escapeFilterValue } from './escape.js';
export { FilterGraph, audioChain, videoChain } from './graph.js';
export type {
  ColorMatrix,
  ColorRange,
  ColorSpace,
  ColorPrimaries,
  ColorTrc,
  SetparamsRange,
} from './video.js';
export {
  ass,
  crop,
  eq,
  fade,
  format,
  fps,
  lut3d,
  pad,
  scale,
  select,
  sendcmd,
  setsar,
  setparams,
  setpts,
  setptsForRate,
  split,
  subtitles,
  trim,
  unsharp,
} from './video.js';
export type {
  AssOptions,
  CropOptions,
  EqOptions,
  FadeOptions,
  Lut3dOptions,
  Lut3dInterpolation,
  PadOptions,
  ScaleOptions,
  SetparamsOptions,
  SubtitlesOptions,
  TrimOptions,
  UnsharpOptions,
} from './video.js';
export {
  afade,
  aformat,
  alimiter,
  amix,
  aresample,
  acrossfade,
  asplit,
  asetpts,
  atempo,
  atrim,
  ebur128,
  equalizer,
  highpass,
  loudnormApply,
  loudnormMeasure,
  lowpass,
  parseLoudnormMeasurement,
} from './audio.js';
export type {
  AfadeOptions,
  AformatOptions,
  AlimiterOptions,
  AmixDuration,
  AmixOptions,
  AtrimOptions,
  BiquadShelfOptions,
  BiquadWidthType,
  Ebur128Options,
  EqualizerOptions,
  FadeCurve,
  AcrossfadeOptions,
  LoudnormApplyTarget,
  LoudnormMeasurement,
  LoudnormTarget,
} from './audio.js';
export { alphaextract, alphamerge, concat, cropScaleZoom, overlay } from './composite.js';
export type {
  AlphamergeOptions,
  ConcatOptions,
  CropScaleZoomOptions,
  OverlayFormat,
  OverlayOptions,
} from './composite.js';
