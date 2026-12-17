import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afade } from './filters/audio.js';
import { invalidFilterArgumentError } from './filters/errors.js';
import { SILENCE_MEMORY_MB, measureRmsDb } from './silence.js';
import { run } from './spawn.js';

import {
  EDGE_LEVEL_SAMPLE_RATE_HZ,
  EDGE_LEVEL_WINDOW_SECONDS,
  JOIN_FADE_SECONDS,
} from './edges-types.js';
import type {
  BuildLevelWindowsMeasureArgsOptions,
  MeasureEdgeTraceOptions,
  MeasureLevelWindowsOptions,
} from './edges-types.js';
import { assertSeconds, roundSeconds } from './edges-shared.js';

export function buildJoinFadeFilter(
  clipDurationSeconds: number,
  fadeSeconds: number = JOIN_FADE_SECONDS,
): string {
  assertSeconds(clipDurationSeconds, 'clipDurationSeconds');
  assertSeconds(fadeSeconds, 'fadeSeconds');
  if (clipDurationSeconds <= 0) {
    throw invalidFilterArgumentError(
      'A join fade needs a segment duration above zero.',
      'Pass the positive duration of the segment being faded.',
    );
  }
  if (fadeSeconds === 0) {
    return '';
  }
  const effectiveFadeSeconds = roundSeconds(Math.min(fadeSeconds, clipDurationSeconds / 2));
  if (effectiveFadeSeconds <= 0) {
    return '';
  }
  const fadeOutStartSeconds = roundSeconds(clipDurationSeconds - effectiveFadeSeconds);
  return [
    afade({ type: 'in', durationSeconds: effectiveFadeSeconds }),
    afade({
      type: 'out',
      startTimeSeconds: fadeOutStartSeconds,
      durationSeconds: effectiveFadeSeconds,
    }),
  ].join(',');
}

/**
 * Spells one trace row of window levels in dB: silent windows read
 * `-inf`, as the measured values do, and the rest round to whole dB
 * like the kit's printed trace.
 *
 * @param levelsDb - Window levels in dB, null for a silent window.
 * @returns The space-separated trace text.
 */
function traceText(levelsDb: readonly (number | null)[]): string {
  return levelsDb
    .map((level) =>
      level === null || !Number.isFinite(level) ? '-inf' : String(Math.round(level)),
    )
    .join(' ');
}

/**
 * First and past-last window index of the kit trace for one edge:
 * the in trace shows three windows before the edge window and six
 * from it; the out trace shows eight before it and three from it.
 *
 * @param edgeSeconds - Edge time in source seconds.
 * @param side - Which edge the trace belongs to.
 * @param windowSeconds - Trace window length in seconds.
 * @returns The first and past-last window indexes.
 */
function traceWindowRange(
  edgeSeconds: number,
  side: 'in' | 'out',
  windowSeconds: number,
): { firstIndex: number; pastLastIndex: number } {
  const edgeIndex = Math.floor(edgeSeconds / windowSeconds);
  return side === 'in'
    ? { firstIndex: edgeIndex - 3, pastLastIndex: edgeIndex + 6 }
    : { firstIndex: edgeIndex - 8, pastLastIndex: edgeIndex + 3 };
}

/**
 * Formats the kit trace row for one edge from whole-file window
 * levels: `levelsDb[i]` is the RMS level of window `i`, where
 * window `i` covers `[i * windowSeconds, (i + 1) * windowSeconds)`.
 *
 * @param levelsDb - Window levels in dB from the file head, null for silence.
 * @param edgeSeconds - Edge time in source seconds.
 * @param side - Which edge the trace belongs to.
 * @param windowSeconds - Trace window length in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}.
 * @returns The space-separated trace text for the finding data.
 * @throws {CutwrightError} `CR-E3003` for an invalid edge or window.
 */
export function formatEdgeTrace(
  levelsDb: readonly (number | null)[],
  edgeSeconds: number,
  side: 'in' | 'out',
  windowSeconds: number = EDGE_LEVEL_WINDOW_SECONDS,
): string {
  assertSeconds(edgeSeconds, 'edgeSeconds');
  if (typeof windowSeconds !== 'number' || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw invalidFilterArgumentError(
      `Trace window must be a positive number of seconds; got ${String(windowSeconds)}.`,
      'Pass a positive trace window in seconds.',
    );
  }
  const { firstIndex, pastLastIndex } = traceWindowRange(edgeSeconds, side, windowSeconds);
  return traceText(levelsDb.slice(Math.max(0, firstIndex), pastLastIndex));
}

/**
 * Measures the RMS trace around one edge on the raw audio, window
 * by window, in the kit's trace shape. Only the windows the row
 * prints are measured, so a failure proof costs a handful of short
 * capped runs instead of a whole-file level pass.
 *
 * @param inputPath - Media file to measure, exactly as passed to ffmpeg.
 * @param edgeSeconds - Edge time in source seconds.
 * @param side - Which edge the trace belongs to.
 * @param options - Window length and spawn controls.
 * @returns The space-separated trace text for the finding data.
 * @throws {CutwrightError} `CR-E3003` for an invalid edge or window;
 *   the capped runner's codes when a measurement run fails.
 */
export async function measureEdgeTrace(
  inputPath: string,
  edgeSeconds: number,
  side: 'in' | 'out',
  options: MeasureEdgeTraceOptions = {},
): Promise<string> {
  assertSeconds(edgeSeconds, 'edgeSeconds');
  const windowSeconds = options.windowSeconds ?? EDGE_LEVEL_WINDOW_SECONDS;
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw invalidFilterArgumentError(
      `Trace window must be a positive number of seconds; got ${String(windowSeconds)}.`,
      'Pass a positive trace window in seconds.',
    );
  }
  const { firstIndex, pastLastIndex } = traceWindowRange(edgeSeconds, side, windowSeconds);
  const levelsDb: (number | null)[] = [];
  for (let windowIndex = firstIndex; windowIndex < pastLastIndex; windowIndex += 1) {
    const windowStartSeconds = windowIndex * windowSeconds;
    const windowEndSeconds = windowStartSeconds + windowSeconds;
    if (windowEndSeconds <= 0) {
      levelsDb.push(null);
      continue;
    }
    const clampedStartSeconds = Math.max(0, windowStartSeconds);
    levelsDb.push(
      clampedStartSeconds < windowEndSeconds
        ? await measureRmsDb(inputPath, {
            startSeconds: clampedStartSeconds,
            endSeconds: windowEndSeconds,
            ...(options.memoryMb === undefined ? {} : { memoryMb: options.memoryMb }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          })
        : null,
    );
  }
  return traceText(levelsDb);
}

/**
 * Builds ffmpeg arguments decoding one file to raw mono s16le
 * samples at {@link EDGE_LEVEL_SAMPLE_RATE_HZ} (or the requested
 * rate): the one decode behind {@link measureLevelWindowsDb},
 * whose samples the caller then windows into RMS levels. Pure.
 *
 * @param options - Input path, raw output path and decode rate.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} `CR-E3003` for an empty path or a
 *   non-positive or non-integer sample rate.
 */
export function buildLevelWindowsMeasureArgs(
  options: BuildLevelWindowsMeasureArgsOptions,
): string[] {
  if (options.inputPath.trim() === '' || options.outputPath.trim() === '') {
    throw invalidFilterArgumentError(
      'Level measurement needs an input path and a raw output path.',
      'Pass the media file to measure and the raw PCM file to decode into.',
    );
  }
  const sampleRateHz = options.sampleRateHz ?? EDGE_LEVEL_SAMPLE_RATE_HZ;
  if (!Number.isInteger(sampleRateHz) || sampleRateHz <= 0) {
    throw invalidFilterArgumentError(
      `Level decode sample rate must be a positive integer; got ${String(sampleRateHz)}.`,
      'Pass a positive integer sample rate in hertz.',
    );
  }
  return [
    '-hide_banner',
    '-i',
    options.inputPath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    String(sampleRateHz),
    '-f',
    's16le',
    options.outputPath,
  ];
}

/**
 * Reads one raw mono s16le decode into RMS levels, one per whole
 * window of `samplesPerWindow` samples: the partial tail window
 * drops, exactly as the kit level walk truncates its last window,
 * and an exactly silent window reads null. Samples stream in
 * chunks, so a long take never sits whole in memory.
 *
 * @param rawPath - Raw PCM file written by the capped decode.
 * @param samplesPerWindow - Samples in one level window.
 * @returns One RMS level per whole window, in file order.
 */
async function readLevelWindows(
  rawPath: string,
  samplesPerWindow: number,
): Promise<(number | null)[]> {
  const levelsDb: (number | null)[] = [];
  let sumSquares = 0;
  let sampleCount = 0;
  let carriedByte: Buffer | undefined;
  const acceptChunk = (chunkData: string | Buffer): void => {
    // The stream carries no encoding, so chunks always arrive as
    // Buffers; the string arm only satisfies the listener type.
    const chunk = typeof chunkData === 'string' ? Buffer.from(chunkData, 'utf8') : chunkData;
    const buffer = carriedByte === undefined ? chunk : Buffer.concat([carriedByte, chunk]);
    const usableBytes = buffer.length - (buffer.length % 2);
    carriedByte = usableBytes < buffer.length ? buffer.subarray(usableBytes) : undefined;
    for (let offset = 0; offset < usableBytes; offset += 2) {
      const sample = buffer.readInt16LE(offset) / 32_768;
      sumSquares += sample * sample;
      sampleCount += 1;
      if (sampleCount === samplesPerWindow) {
        levelsDb.push(sumSquares === 0 ? null : 10 * Math.log10(sumSquares / sampleCount));
        sumSquares = 0;
        sampleCount = 0;
      }
    }
  };
  await new Promise<void>((resolveStream, rejectStream) => {
    const stream = createReadStream(rawPath);
    stream.on('data', acceptChunk);
    stream.on('error', rejectStream);
    stream.on('end', resolveStream);
  });
  return levelsDb;
}

/**
 * Measures the whole-file RMS level windows of one media file on
 * its raw audio, the `levels()` array the edge planner reads: one
 * capped ffmpeg decode to mono 48 kHz samples (see
 * {@link buildLevelWindowsMeasureArgs}), then RMS per window in
 * memory. The decode lands in a scratch folder under the system
 * temp dir, which is removed before returning, so callers keep
 * only the level array the planner and checker consume.
 *
 * @param inputPath - Media file to measure, exactly as passed to ffmpeg.
 * @param options - Window length and spawn controls.
 * @returns One RMS level per whole window in dB, null for silence.
 * @throws {CutwrightError} `CR-E3003` for an invalid window;
 *   `CR-E2001` or `CR-E9101` from the capped decode runner.
 */
export async function measureLevelWindowsDb(
  inputPath: string,
  options: MeasureLevelWindowsOptions = {},
): Promise<(number | null)[]> {
  const windowSeconds = options.windowSeconds ?? EDGE_LEVEL_WINDOW_SECONDS;
  const samplesPerWindow = Math.round(windowSeconds * EDGE_LEVEL_SAMPLE_RATE_HZ);
  if (
    !Number.isFinite(windowSeconds) ||
    windowSeconds <= 0 ||
    samplesPerWindow < 1 ||
    samplesPerWindow / windowSeconds !== EDGE_LEVEL_SAMPLE_RATE_HZ
  ) {
    throw invalidFilterArgumentError(
      `Level window must be a whole number of samples at ${String(EDGE_LEVEL_SAMPLE_RATE_HZ)} Hz; got ${String(windowSeconds)} s.`,
      'Pass a window such as 0.02 s that divides evenly at the decode sample rate.',
    );
  }
  const scratchDir = await mkdtemp(join(tmpdir(), 'cutwright-levels-'));
  const rawPath = join(scratchDir, 'levels.raw');
  try {
    await run('ffmpeg', buildLevelWindowsMeasureArgs({ inputPath, outputPath: rawPath }), {
      memoryMb: options.memoryMb ?? SILENCE_MEMORY_MB,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return await readLevelWindows(rawPath, samplesPerWindow);
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
