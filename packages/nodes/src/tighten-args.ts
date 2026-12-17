import type { Rate } from '@cutwright/core';
import {
  EDGE_FLOOR_PERCENTILE,
  EDGE_LEVEL_WINDOW_SECONDS,
  EDGE_QUIET_ABOVE_FLOOR_DB,
  buildJoinFadeFilter,
} from '@cutwright/media';

import { roundSeconds, tightenFailure } from './tighten-plan.js';
import type { TightenSpeechSpan } from './tighten-types.js';
import { TIGHTEN_SAMPLE_RATE_HZ } from './tighten-types.js';

/**
 * One cut boundary to burst-check: a piece edge on the assembled
 * reel, in seconds.
 */
export interface TightenCutBoundary {
  /** Segment owning the piece. */
  segmentId: string;
  /** Which piece edge the cut is. */
  side: 'in' | 'out';
  /** Edge time on the assembled reel in seconds. */
  seconds: number;
}

/**
 * One unclaimed burst found by {@link findUnclaimedBursts}.
 */
export interface TightenedBurst {
  /** Segment owning the cut. */
  segmentId: string;
  /** Which piece edge the cut is. */
  side: 'in' | 'out';
  /** Edge time in seconds. */
  seconds: number;
  /** Loudest unclaimed window level around the cut, in dB. */
  levelDb: number;
  /** ASR word whose span holds the cut. */
  wordText: string;
}

/**
 * Options for {@link findUnclaimedBursts}.
 */
export interface FindUnclaimedBurstsOptions {
  /** Piece edges on the assembled reel to check. */
  boundaries: readonly TightenCutBoundary[];
  /** ASR words on reel seconds. */
  words: readonly { text: string; startSeconds: number; endSeconds: number }[];
  /** Measured speech spans on the reel, in seconds. */
  speechSpans: readonly TightenSpeechSpan[];
  /** Whole-reel 20 ms RMS levels in dB (null for a silent window). */
  levelWindowsDb: readonly (number | null)[];
  /** Length of one level window in seconds; defaults to the kit window. */
  levelWindowSeconds?: number | undefined;
}

/**
 * Room-floor percentile of level windows, kit resolution: the 8th
 * percentile with digital silence at -180 dB (the kit adds a 1e-9
 * epsilon before the log). The percentile helper itself stays local
 * because `edges.ts` does not export its floor.
 *
 * @param levelsDb - Window levels in dB, null for silence.
 * @returns The floor level in dB, or null when no window measures.
 */
export function levelFloorDb(levelsDb: readonly (number | null)[]): number | null {
  if (levelsDb.length === 0) {
    return null;
  }
  const sorted = levelsDb.map((level) => level ?? -180).sort((first, second) => first - second);
  const index = Math.max(
    0,
    Math.min(sorted.length - 1, Math.ceil((EDGE_FLOOR_PERCENTILE / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? null;
}

/**
 * Finds unclaimed bursts around tighten cuts (task P4.04): a loud
 * 20 ms window (above the room floor plus the kit quiet offset)
 * whose span overlaps no measured speech, sitting within one window
 * of a piece edge that falls strictly inside an ASR word span
 * (1 ms tolerance). One burst is reported per cut, named by its
 * loudest unclaimed window, so a breath or click the aligner never
 * claimed is warned about instead of being kept or cut silently.
 *
 * @param options - Boundaries, words, speech spans and level windows.
 * @returns The bursts, in boundary order.
 */
export function findUnclaimedBursts(options: FindUnclaimedBurstsOptions): TightenedBurst[] {
  const windowSeconds = options.levelWindowSeconds ?? EDGE_LEVEL_WINDOW_SECONDS;
  const floorDb = levelFloorDb(options.levelWindowsDb);
  if (floorDb === null || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    return [];
  }
  const quietLineDb = floorDb + EDGE_QUIET_ABOVE_FLOOR_DB;
  const bursts: TightenedBurst[] = [];
  for (const boundary of options.boundaries) {
    const word = options.words.find(
      (candidate) =>
        boundary.seconds > candidate.startSeconds + 0.001 &&
        boundary.seconds < candidate.endSeconds - 0.001,
    );
    if (word === undefined) {
      continue;
    }
    const firstIndex = Math.max(0, Math.floor((boundary.seconds - windowSeconds) / windowSeconds));
    const lastIndex = Math.min(
      options.levelWindowsDb.length - 1,
      Math.floor((boundary.seconds + windowSeconds) / windowSeconds),
    );
    let loudestDb: number | null = null;
    for (let windowIndex = firstIndex; windowIndex <= lastIndex; windowIndex += 1) {
      const levelDb = options.levelWindowsDb[windowIndex] ?? null;
      if (levelDb === null || levelDb <= quietLineDb) {
        continue;
      }
      const windowStart = windowIndex * windowSeconds;
      const windowEnd = windowStart + windowSeconds;
      const claimed = options.speechSpans.some(
        (span) => span.startSeconds < windowEnd && span.endSeconds > windowStart,
      );
      if (!claimed && (loudestDb === null || levelDb > loudestDb)) {
        loudestDb = levelDb;
      }
    }
    if (loudestDb !== null) {
      bursts.push({
        segmentId: boundary.segmentId,
        side: boundary.side,
        seconds: roundSeconds(boundary.seconds),
        levelDb: loudestDb,
        wordText: word.text,
      });
    }
  }
  return bursts;
}

/**
 * Builds the ffmpeg `atempo` filter chain for one tempo factor:
 * empty at 1, else factors of at most 2 (older ffmpeg builds accept
 * only 0.5 to 2.0 per filter) multiplied back to the factor.
 *
 * @param tempo - Tempo factor to spell (above 1 speeds up).
 * @returns The comma-joined filter text, or empty at tempo 1.
 * @throws {CutwrightError} `CR-E3003` for a non-positive or non-finite factor.
 */
export function buildTightenAtempoChain(tempo: number): string {
  if (!Number.isFinite(tempo) || tempo <= 0) {
    throw tightenFailure(
      'CR-E3003',
      `Tighten piece tempo factor ${String(tempo)} is not usable.`,
      'Set the tempo factor to a positive number such as 1.25.',
      { field: 'atempo', value: tempo, reason: 'tempo-invalid' },
    );
  }
  if (tempo === 1) {
    return '';
  }
  const factors: number[] = [];
  let remaining = tempo;
  while (remaining > 2) {
    factors.push(2);
    remaining /= 2;
  }
  while (remaining < 0.5) {
    factors.push(0.5);
    remaining /= 0.5;
  }
  factors.push(remaining);
  return factors.map((factor) => `atempo=${String(Number(factor.toFixed(6)))}`).join(',');
}

/**
 * Options for {@link buildTightenPieceArgs}.
 */
export interface BuildTightenPieceArgsOptions {
  /** Assembled reel file to trim from. */
  inputPath: string;
  /** Output WAV intermediate path. */
  outputPath: string;
  /** First frame of the piece on the assembled reel. */
  inFrame: number;
  /** End frame of the piece (exclusive). */
  outFrame: number;
  /**
   * Planned output length in timeline frames. A tempo piece is padded
   * or trimmed to exactly this many samples after `atempo`, because
   * the planner floors the shrunk length and `atempo` rounds its own
   * output, so either would drift the voice against the timeline.
   */
  outFrames: number;
  /** Tempo factor for this piece; 1 keeps the original speed. */
  tempo: number;
  /** Join fade at both piece ends in seconds; 0 fades nothing. */
  fadeSeconds: number;
  /** Timeline rate the piece frames are counted at. */
  rate: Rate;
}

/**
 * Builds the ffmpeg arguments trimming one tightened piece as a WAV
 * intermediate: resampled to the shared 48 kHz mono first, then
 * trimmed on exact sample boundaries derived from the frame span,
 * tempo shifted and cut to the planned output length to the sample,
 * and join-faded, so the concat later splices whole
 * samples (the cut-reel audio form). Pure string building, so the
 * graph shape is testable without spawning ffmpeg.
 *
 * @param options - Input, output, frame span, tempo, fade and rate.
 * @returns The ffmpeg argument list.
 */
export function buildTightenPieceArgs(options: BuildTightenPieceArgsOptions): string[] {
  const startSample = Math.round(
    (options.inFrame * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
  );
  const endSample = Math.round(
    (options.outFrame * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
  );
  const tempoChain = buildTightenAtempoChain(options.tempo);
  // A tempo-1 piece is a straight sample trim, so its length is the
  // trimmed span. A tempo piece is forced to its planned sample count
  // (apad fills a short atempo tail with silence, atrim drops a long
  // one), so every later piece keeps its planned timeline position.
  const outputSamples =
    tempoChain === ''
      ? endSample - startSample
      : Math.round(
          (options.outFrames * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
        );
  const lengthFilter =
    tempoChain === '' ? [] : [tempoChain, `apad,atrim=end_sample=${String(outputSamples)}`];
  const fadeFilter = buildJoinFadeFilter(
    outputSamples / TIGHTEN_SAMPLE_RATE_HZ,
    options.fadeSeconds,
  );
  const audioFilter = [
    `aresample=${String(TIGHTEN_SAMPLE_RATE_HZ)}`,
    `atrim=start_sample=${String(startSample)}:end_sample=${String(endSample)}`,
    'asetpts=N/SR/TB',
    ...lengthFilter,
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
    options.inputPath,
    '-vn',
    '-af',
    audioFilter,
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(TIGHTEN_SAMPLE_RATE_HZ),
    '-ac',
    '1',
    options.outputPath,
  ];
}

/**
 * Options for {@link buildTightenSilenceArgs}.
 */
export interface BuildTightenSilenceArgsOptions {
  /** Output WAV intermediate path. */
  outputPath: string;
  /** Silence length in output frames. */
  frames: number;
  /** Timeline rate the frames are counted at. */
  rate: Rate;
}

/**
 * Builds the ffmpeg arguments generating one generated-silence WAV
 * intermediate of an exact frame count (digital silence at the
 * shared 48 kHz mono form, trimmed on the sample boundary), for
 * gap top-ups where real room tone ran short. Pure string building.
 *
 * @param options - Output path, frame count and rate.
 * @returns The ffmpeg argument list.
 */
export function buildTightenSilenceArgs(options: BuildTightenSilenceArgsOptions): string[] {
  const samples = Math.round(
    (options.frames * TIGHTEN_SAMPLE_RATE_HZ * options.rate.den) / options.rate.num,
  );
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `anullsrc=channel_layout=mono:sample_rate=${String(TIGHTEN_SAMPLE_RATE_HZ)}`,
    '-af',
    `atrim=end_sample=${String(samples)},asetpts=N/SR/TB`,
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(TIGHTEN_SAMPLE_RATE_HZ),
    '-ac',
    '1',
    options.outputPath,
  ];
}
