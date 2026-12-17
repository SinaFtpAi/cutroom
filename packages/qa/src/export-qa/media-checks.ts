/**
 * Export QA media scans: head and tail black/freeze detection, video
 * checks, loudness measurement and audio stream checks.
 */
import { LOCAL_MEDIA_PROTOCOLS } from '../media-runner.js';

import {
  formatNumber,
  floatValue,
  intValue,
  intervalTouches,
  parseIntervals,
  videoMetadataChecks,
} from './probe.js';
import { runCommand } from './runtime.js';
import {
  BLACK_MINIMUM_SECONDS,
  BLACK_PIXEL_THRESHOLD,
  FREEZE_MINIMUM_SECONDS,
  FREEZE_NOISE_THRESHOLD,
  INTEGRATED_LOUDNESS_RE,
  TRUE_PEAK_RE,
} from './types.js';
import type {
  ExportQaCheck,
  ExportQaCommandOptions,
  ExportQaCommandRunner,
  ExportQaTarget,
  Interval,
  ParsedProbe,
  VideoCheckResult,
} from './types.js';

/**
 * Finds black and frozen intervals in the head and tail windows only,
 * seeking the tail and capping both decodes so no whole-file decode
 * runs (constitution C9).
 *
 * @param path - Resolved video file.
 * @param duration - Selected video stream duration in seconds.
 * @param headTailSeconds - Seconds checked at each end.
 * @param videoIndex - Absolute ffprobe index of the stream to scan.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Black and frozen findings as readable sentences.
 */
export async function detectHeadTailIssues(
  path: string,
  duration: number,
  headTailSeconds: number,
  videoIndex: number,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<{ black: string[]; freeze: string[] }> {
  if (headTailSeconds <= 0 || duration <= 0) {
    return { black: [], freeze: [] };
  }
  const filterChain =
    `blackdetect=d=${String(BLACK_MINIMUM_SECONDS)}:pix_th=${String(BLACK_PIXEL_THRESHOLD)},` +
    `freezedetect=n=${String(FREEZE_NOISE_THRESHOLD)}:d=${String(FREEZE_MINIMUM_SECONDS)}`;
  const headEnd = Math.min(duration, headTailSeconds);
  const tailStart = Math.max(0, duration - headTailSeconds);
  const windows: { offset: number; seconds: number; seekArgs: string[] }[] = [
    { offset: 0, seconds: headEnd, seekArgs: [] },
  ];
  if (tailStart > 0) {
    windows.push({
      offset: tailStart,
      seconds: Math.min(duration - tailStart, headTailSeconds),
      seekArgs: ['-ss', tailStart.toFixed(3)],
    });
  }
  const blackIntervals: Interval[] = [];
  const freezeIntervals: Interval[] = [];
  for (const window of windows) {
    const result = await runCommand(
      runner,
      [
        'ffmpeg',
        '-nostdin',
        '-hide_banner',
        '-v',
        'info',
        '-protocol_whitelist',
        LOCAL_MEDIA_PROTOCOLS,
        '-threads',
        '2',
        ...window.seekArgs,
        '-i',
        path,
        '-t',
        window.seconds.toFixed(3),
        '-map',
        `0:${String(videoIndex)}`,
        '-vf',
        filterChain,
        '-an',
        '-f',
        'null',
        '-',
      ],
      options,
    );
    for (const [start, end] of parseIntervals(
      result.stderr,
      /(black_start|black_end):\s*([0-9]+(?:\.[0-9]+)?)/.source,
      window.seconds,
    )) {
      blackIntervals.push([start + window.offset, end + window.offset]);
    }
    for (const [start, end] of parseIntervals(
      result.stderr,
      /(freeze_start|freeze_end):\s*([0-9]+(?:\.[0-9]+)?)/.source,
      window.seconds,
    )) {
      freezeIntervals.push([start + window.offset, end + window.offset]);
    }
  }
  const black: string[] = [];
  if (intervalTouches(blackIntervals, 0, headEnd)) {
    black.push(`black frames in the first ${headEnd.toFixed(2)}s`);
  }
  if (intervalTouches(blackIntervals, tailStart, duration)) {
    black.push(`black frames in the last ${(duration - tailStart).toFixed(2)}s`);
  }
  const freeze: string[] = [];
  if (intervalTouches(freezeIntervals, 0, headEnd)) {
    freeze.push(`frozen frames in the first ${headEnd.toFixed(2)}s`);
  }
  if (intervalTouches(freezeIntervals, tailStart, duration)) {
    freeze.push(`frozen frames in the last ${(duration - tailStart).toFixed(2)}s`);
  }
  return { black, freeze };
}

/**
 * Builds every video check: stream metadata plus head/tail scans.
 *
 * @param probe - Parsed probe result.
 * @param target - Delivery profile.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Metadata and head/tail checks in report order.
 */
export async function videoChecks(
  probe: ParsedProbe,
  target: ExportQaTarget,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<VideoCheckResult> {
  const metadataChecks = videoMetadataChecks(probe.videoStreams, target);
  const primary = probe.videoStreams[0];
  if (primary === undefined) {
    return { metadataChecks, headTailChecks: [] };
  }
  const streamDuration = floatValue(primary.duration);
  const scanDuration =
    streamDuration !== null && streamDuration > 0 ? streamDuration : probe.duration;
  const issues = await detectHeadTailIssues(
    probe.file,
    scanDuration,
    target.headTailSeconds,
    intValue(primary.index),
    runner,
    options,
  );
  const blackDetail = issues.black.length > 0 ? issues.black.join(', ') : 'clean head and tail';
  const freezeDetail =
    issues.freeze.length > 0 ? issues.freeze.join(', ') : 'no frozen head or tail';
  return {
    metadataChecks,
    headTailChecks: [
      { name: 'head_tail_black', ok: issues.black.length === 0, detail: blackDetail, hard: true },
      {
        name: 'head_tail_freeze',
        ok: issues.freeze.length === 0,
        detail: freezeDetail,
        hard: true,
      },
    ],
  };
}

/**
 * Measures integrated loudness and true peak with FFmpeg's ebur128
 * filter on the probed primary audio stream.
 *
 * @param path - Resolved video file.
 * @param audioIndex - Absolute ffprobe index of the audio stream.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Loudness in LUFS and true peak in dBTP, null when unreadable.
 */
export async function measureLoudness(
  path: string,
  audioIndex: number,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<{ loudness: number | null; truePeak: number | null }> {
  const result = await runCommand(
    runner,
    [
      'ffmpeg',
      '-nostdin',
      '-hide_banner',
      '-v',
      'info',
      '-protocol_whitelist',
      LOCAL_MEDIA_PROTOCOLS,
      '-threads',
      '2',
      '-i',
      path,
      '-map',
      `0:${String(audioIndex)}`,
      '-af',
      'ebur128=peak=true',
      '-f',
      'null',
      '-',
    ],
    options,
  );
  const loudnessMatch = INTEGRATED_LOUDNESS_RE.exec(result.stderr);
  const peakMatch = TRUE_PEAK_RE.exec(result.stderr);
  return {
    loudness: loudnessMatch?.[1] === undefined ? null : Number(loudnessMatch[1]),
    truePeak: peakMatch?.[1] === undefined ? null : Number(peakMatch[1]),
  };
}

/**
 * Builds every audio check: stream count and codec checks across all
 * audio streams, plus loudness and true peak (which also fail when no
 * audio stream exists, so a silent file cannot pass the loudness gate).
 *
 * @param probe - Parsed probe result.
 * @param target - Delivery profile.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Audio checks in report order.
 */
export async function audioChecks(
  probe: ParsedProbe,
  target: ExportQaTarget,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<ExportQaCheck[]> {
  const checks: ExportQaCheck[] = [
    {
      name: 'audio_stream',
      ok: probe.audioStreams.length === 1,
      detail:
        probe.audioStreams.length > 0
          ? `${String(probe.audioStreams.length)} audio stream(s)`
          : 'no audio stream',
      hard: true,
    },
  ];
  if (probe.audioStreams.length === 0) {
    checks.push(
      {
        name: 'loudness',
        ok: false,
        detail: `no audio stream to measure (expected ${formatNumber(target.loudness)} +/- ${formatNumber(target.loudnessTolerance)} LUFS)`,
        hard: true,
      },
      {
        name: 'true_peak',
        ok: false,
        detail: `no audio stream to measure (maximum ${formatNumber(target.truePeakMax)} dBTP)`,
        hard: true,
      },
    );
    return checks;
  }
  const codecDetails: string[] = [];
  const sampleRateDetails: string[] = [];
  const channelDetails: string[] = [];
  let codecOk = true;
  let sampleRateOk = true;
  let channelsOk = true;
  for (const stream of probe.audioStreams) {
    const codec =
      typeof stream.codec_name === 'string' && stream.codec_name !== ''
        ? stream.codec_name
        : 'unknown';
    codecDetails.push(`${codec} (expected ${target.audioCodec})`);
    codecOk = codecOk && codec === target.audioCodec;
    const sampleRate = intValue(stream.sample_rate);
    sampleRateOk = sampleRateOk && sampleRate === target.sampleRate;
    sampleRateDetails.push(`${String(sampleRate)} Hz (expected ${String(target.sampleRate)} Hz)`);
    const channels = intValue(stream.channels);
    channelsOk = channelsOk && channels === target.channels;
    channelDetails.push(`${String(channels)} channel(s) (expected ${String(target.channels)})`);
  }
  checks.push(
    { name: 'audio_codec', ok: codecOk, detail: codecDetails.join('; '), hard: true },
    {
      name: 'audio_sample_rate',
      ok: sampleRateOk,
      detail: sampleRateDetails.join('; '),
      hard: true,
    },
    { name: 'audio_channels', ok: channelsOk, detail: channelDetails.join('; '), hard: true },
  );
  const primaryAudio = probe.audioStreams[0];
  if (primaryAudio === undefined) {
    return checks;
  }
  const { loudness, truePeak } = await measureLoudness(
    probe.file,
    intValue(primaryAudio.index),
    runner,
    options,
  );
  const loudnessOk =
    loudness !== null && Math.abs(loudness - target.loudness) <= target.loudnessTolerance;
  const peakOk = truePeak !== null && truePeak <= target.truePeakMax;
  checks.push(
    {
      name: 'loudness',
      ok: loudnessOk,
      detail: `${formatNumber(loudness)} LUFS (expected ${formatNumber(target.loudness)} +/- ${formatNumber(target.loudnessTolerance)})`,
      hard: true,
    },
    {
      name: 'true_peak',
      ok: peakOk,
      detail: `${formatNumber(truePeak)} dBTP (maximum ${formatNumber(target.truePeakMax)})`,
      hard: true,
    },
  );
  return checks;
}
