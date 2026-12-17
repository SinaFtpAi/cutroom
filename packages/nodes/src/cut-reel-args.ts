import { frameToSeconds, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { JOIN_FADE_SECONDS, buildJoinFadeFilter } from '@cutwright/media';
import { secondsText } from './internal/media-helpers.js';

import type {
  BuildCutReelClipArgsOptions,
  BuildCutReelConcatArgsOptions,
  CutReelClip,
} from './cut-reel-params.js';
import { CUT_REEL_AUDIO_SAMPLE_RATE, CUT_REEL_VIDEO_CRF } from './cut-reel-params.js';

/**
 * Formats a frame count as seconds for an ffmpeg trim value, the frame
 * count converted through the rate so the audio trim lands on the same
 * instant as the video trim. The spelling itself is the shared
 * {@link secondsText} from the media helpers (fix round, finding 14).
 *
 * @param frame - Frame count to format.
 * @param rate - Timeline rate.
 * @returns The seconds text.
 */
export function frameSecondsText(frame: number, rate: Rate): string {
  return secondsText(frameToSeconds(toFrame(frame), rate));
}

/**
 * Builds the ffmpeg arguments trimming and scaling one clip: exactly
 * one input, so the node decodes one source at a time under its
 * declared single 4K decoder (constitution C9, fix round finding 8).
 * The audio spelling is fixed (AAC, 48 kHz stereo) so the per-clip
 * intermediates share stream parameters the concat step can copy.
 * Pure string building, so the graph shape is testable without
 * spawning ffmpeg.
 *
 * @param options - Clip, canvas, rate, audio flag and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelClipArgs(options: BuildCutReelClipArgsOptions): string[] {
  const { clip } = options;
  const rateText = `${String(options.rate.num)}/${String(options.rate.den)}`;
  // Frame-grid timestamps: after the fps stamp, re-basing every
  // frame on its frame index (`N` frames at the timeline rate, in
  // stream timebase units) makes a non-whole-second clip length join
  // on the exact grid instead of inheriting source offsets.
  const branches = [
    `[0:v]trim=start_frame=${String(clip.startFrame)}:end_frame=${String(clip.endFrame)},setpts=PTS-STARTPTS,scale=${String(options.canvasWidth)}:${String(options.canvasHeight)}:flags=lanczos,setsar=1,fps=${rateText},setpts=N*${String(options.rate.den)}/(${String(options.rate.num)}*TB)[vout]`,
  ];
  if (options.hasAudio) {
    branches.push(
      `[0:a]atrim=start=${frameSecondsText(clip.startFrame, options.rate)}:end=${frameSecondsText(clip.endFrame, options.rate)},asetpts=PTS-STARTPTS[aout]`,
    );
  }
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe',
    '-threads',
    '2',
    '-i',
    clip.sourcePath,
    '-filter_complex',
    branches.join(';'),
    '-map',
    '[vout]',
  ];
  if (options.hasAudio) {
    args.push('-map', '[aout]', '-c:a', 'aac', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(CUT_REEL_VIDEO_CRF),
    '-frames:v',
    String(clip.endFrame - clip.startFrame),
    options.outputPath,
  );
  return args;
}

/**
 * Builds the ffmpeg arguments joining the per-clip intermediates with
 * the concat demuxer and stream copy: no decoding happens here, so the
 * join never opens a second decoder beside the clip trims. Pure string
 * building, testable without spawning ffmpeg.
 *
 * @param options - Concat list path, audio flag and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelConcatArgs(options: BuildCutReelConcatArgsOptions): string[] {
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    options.listPath,
    '-c',
    'copy',
  ];
  if (!options.hasAudio) {
    args.push('-an');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link buildCutReelAudioArgs}.
 */
export interface BuildCutReelAudioArgsOptions {
  /** The one clip whose audio span to cut (sample-aligned). */
  clip: CutReelClip;
  /** Timeline rate the clip frames are counted at. */
  rate: Rate;
  /** Output file path (the per-clip WAV intermediate path). */
  outputPath: string;
  /** Join fade at both clip ends in seconds; defaults to {@link JOIN_FADE_SECONDS}, 0 fades nothing. */
  joinFadeSeconds?: number | undefined;
}

/**
 * Builds the ffmpeg arguments cutting one clip's audio as a WAV
 * intermediate: resampled to the shared 48 kHz first, then trimmed on
 * exact sample boundaries derived from the frame span, with
 * sample-grid timestamps. WAV carries no encoder priming, so the
 * joins below splice samples, not AAC packets.
 *
 * @param options - Clip, rate and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelAudioArgs(options: BuildCutReelAudioArgsOptions): string[] {
  const { clip } = options;
  const startSample = Math.round(
    (clip.startFrame * CUT_REEL_AUDIO_SAMPLE_RATE * options.rate.den) / options.rate.num,
  );
  const endSample = Math.round(
    (clip.endFrame * CUT_REEL_AUDIO_SAMPLE_RATE * options.rate.den) / options.rate.num,
  );
  // The 8 ms join fades ride the trimmed clip itself, so the splice
  // the concat makes later carries no click (task P4.03).
  const fadeFilter = buildJoinFadeFilter(
    (endSample - startSample) / CUT_REEL_AUDIO_SAMPLE_RATE,
    options.joinFadeSeconds ?? JOIN_FADE_SECONDS,
  );
  const audioFilter = [
    `aresample=${String(CUT_REEL_AUDIO_SAMPLE_RATE)}`,
    `atrim=start_sample=${String(startSample)}:end_sample=${String(endSample)}`,
    'asetpts=N/SR/TB',
    ...(fadeFilter === '' ? [] : [fadeFilter]),
  ].join(',');
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-protocol_whitelist',
    'file,pipe',
    '-threads',
    '2',
    '-i',
    clip.sourcePath,
    '-vn',
    '-af',
    audioFilter,
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(CUT_REEL_AUDIO_SAMPLE_RATE),
    '-ac',
    '2',
    options.outputPath,
  ];
}

/**
 * Options for {@link buildCutReelFinalMuxArgs}.
 */
export interface BuildCutReelFinalMuxArgsOptions {
  /** Joined silent video intermediate path. */
  videoPath: string;
  /** Joined WAV audio intermediate path, when the reel has audio. */
  audioPath?: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
}

/**
 * Builds the ffmpeg arguments muxing the joined video and audio
 * together: video streams across untouched, and AAC encodes exactly
 * once over the sample-spliced WAV, so no per-clip priming can shift
 * an onset across a join.
 *
 * @param options - Joined intermediates and output path.
 * @returns The ffmpeg argument list.
 */
export function buildCutReelFinalMuxArgs(options: BuildCutReelFinalMuxArgsOptions): string[] {
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-threads',
    '2',
    '-i',
    options.videoPath,
  ];
  if (options.audioPath !== undefined) {
    args.push('-i', options.audioPath, '-map', '0:v:0', '-map', '1:a:0');
  } else {
    args.push('-map', '0:v:0', '-an');
  }
  args.push('-c:v', 'copy');
  if (options.audioPath !== undefined) {
    args.push('-c:a', 'aac', '-ar', String(CUT_REEL_AUDIO_SAMPLE_RATE), '-ac', '2');
  }
  args.push(options.outputPath);
  return args;
}
