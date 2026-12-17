import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import { aformat, amix, aresample, asetpts, atrim, probeMedia, run } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { DURATION_DECIMALS } from './internal/media-helpers.js';

import type {
  BuildSfxArgsOptions,
  FindPeakSampleResult,
  MeasureSfxPeakOptions,
  MeasureSfxPeakResult,
  SfxParams,
  SfxPlacement,
} from './sfx-types.js';
import { SFX_MEMORY_MB, SFX_PEAK_DECODE_MAX_BYTES, sfxFailure } from './sfx-types.js';

/**
 * Finds the loudest sample of a decoded buffer: the earliest index
 * holding the maximum absolute value, so two equal crests of one burst
 * place by the first crest, not the last.
 *
 * @param samples - Decoded mono samples.
 * @returns The peak index and amplitude, or null for an empty buffer.
 */
export function findPeakSample(samples: ArrayLike<number>): FindPeakSampleResult | null {
  let peakIndex = -1;
  let peakAmplitude = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const amplitude = Math.abs(samples[index] ?? 0);
    if (amplitude > peakAmplitude) {
      peakAmplitude = amplitude;
      peakIndex = index;
    }
  }
  return peakIndex < 0 ? null : { index: peakIndex, amplitude: peakAmplitude };
}

/**
 * Splits one placement offset into a delay and a head trim: when the
 * anchor time is past the peak offset the sample starts late by the
 * difference; when the anchor lands before the peak offset the sample
 * head is trimmed so the peak still sits on the anchor and the delay
 * is zero.
 *
 * @param anchorSeconds - Timeline time the peak must land on.
 * @param peakSeconds - Seconds from the sample head to its peak.
 * @returns The delay and head trim that put the peak on the anchor.
 */
export function sfxPlacementForPeak(
  anchorSeconds: number,
  peakSeconds: number,
): { delaySeconds: number; trimStartSeconds: number } {
  const startSeconds = anchorSeconds - peakSeconds;
  if (startSeconds >= 0) {
    return { delaySeconds: startSeconds, trimStartSeconds: 0 };
  }
  return { delaySeconds: 0, trimStartSeconds: -startSeconds };
}

/**
 * Measures one library sample's peak by decoding it to mono float at
 * its own sample rate under the memory cap and reading the loudest
 * sample. The decode goes to a scratch file (never stdout, which the
 * shared runner captures as text) and is refused past
 * {@link SFX_PEAK_DECODE_MAX_BYTES} decoded bytes.
 *
 * @param filePath - Library sample file to measure.
 * @param options - Scratch folder and cancellation signal.
 * @returns The peak time, amplitude, rate and sample count.
 * @throws {CutwrightError} CR-E3003 when the sample has no audio stream,
 *   decodes past the size cap, is empty, or is silent; CR-E4303 when
 *   the decoded scratch file cannot be read.
 */
export async function measureSfxPeak(
  filePath: string,
  options: MeasureSfxPeakOptions,
): Promise<MeasureSfxPeakResult> {
  const probe = await probeMedia(filePath, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const sampleRate = probe.audio?.sampleRate;
  if (probe.audio === null || sampleRate === null || sampleRate === undefined || sampleRate < 1) {
    throw sfxFailure(
      'CR-E3002',
      `SFX sample has no usable audio stream to measure a peak in: ${filePath}.`,
      'Check that the sample is a complete audio file, or re-export it and try again.',
      { path: filePath, reason: 'no-audio-stream' },
    );
  }
  await mkdir(options.tmpDir, { recursive: true });
  const rawPath = join(options.tmpDir, `peak-${String(process.pid)}.raw`);
  try {
    await run(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        filePath,
        '-ac',
        '1',
        '-ar',
        String(sampleRate),
        '-f',
        'f32le',
        rawPath,
      ],
      { memoryMb: SFX_MEMORY_MB, signal: options.signal },
    );
    const decodedBytes = await stat(rawPath);
    if (decodedBytes.size > SFX_PEAK_DECODE_MAX_BYTES) {
      throw sfxFailure(
        'CR-E3003',
        `SFX sample ${filePath} decodes to ${String(decodedBytes.size)} bytes, over the ${String(SFX_PEAK_DECODE_MAX_BYTES)} byte peak-measure cap.`,
        'Trim the sample to the hit itself before cueing it.',
        { path: filePath, reason: 'sample-too-long', bytes: decodedBytes.size },
      );
    }
    let buffer: Buffer;
    try {
      buffer = await readFile(rawPath);
    } catch (error) {
      throw new CutwrightError(
        finding('CR-E4303', {
          message: `Could not read the decoded sfx sample: ${filePath}.`,
          hint: 'Check that the scratch folder exists, is writable and has enough free space.',
          data: { path: filePath, reason: 'decode-unreadable' },
        }),
        { cause: error },
      );
    }
    const sampleCount = Math.floor(buffer.length / 4);
    const samples = new Float32Array(sampleCount);
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = view.getFloat32(index * 4, true);
    }
    const peak = findPeakSample(samples);
    if (peak === null) {
      throw sfxFailure(
        'CR-E3003',
        `SFX sample ${filePath} decodes to no samples, so it has no peak to place.`,
        'Cue a sample that carries the hit itself.',
        { path: filePath, reason: 'empty-sample' },
      );
    }
    if (peak.amplitude <= 0) {
      throw sfxFailure(
        'CR-E3003',
        `SFX sample ${filePath} is silent, so it has no peak to place.`,
        'Cue a sample that carries the hit itself.',
        { path: filePath, reason: 'silent-sample' },
      );
    }
    return {
      peakSeconds: peak.index / sampleRate,
      peakAmplitude: peak.amplitude,
      sampleRate,
      sampleCount,
    };
  } finally {
    await rm(rawPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Formats one placement gain for the ffmpeg `volume` filter. This
 * package writes the text locally because `@cutwright/media` has no
 * volume builder yet; the value is validated here so filter text can
 * never carry raw user input.
 *
 * @param gainDb - Gain in decibels.
 * @returns Filter text such as `-18`.
 * @throws {CutwrightError} CR-E3003 when the gain is not finite or is
 *   outside the sane -96 to +96 dB band.
 */
export function formatGainDb(gainDb: number): string {
  if (!Number.isFinite(gainDb) || gainDb < -96 || gainDb > 96) {
    throw sfxFailure(
      'CR-E3003',
      `SFX gain must be a finite number between -96 and 96 dB; got ${String(gainDb)}.`,
      'Pass a gain in decibels such as -18.',
      { gainDb, reason: 'gain-out-of-range' },
    );
  }
  return String(Number(gainDb.toFixed(DURATION_DECIMALS)));
}

/**
 * Validates one placement before its filter text is built.
 *
 * @param placement - Placement to check.
 * @param index - Placement position, for error messages.
 * @throws {CutwrightError} CR-E3003 for a non-finite or negative delay or
 *   trim, or an out-of-range gain (via {@link formatGainDb}).
 */
export function requireValidPlacement(placement: SfxPlacement, index: number): void {
  if (!Number.isFinite(placement.delaySeconds) || placement.delaySeconds < 0) {
    throw sfxFailure(
      'CR-E3003',
      `SFX placement ${String(index)} delay must be a finite number of seconds at or above 0; got ${String(placement.delaySeconds)}.`,
      'Place the peak with sfxPlacementForPeak so delay and trim are never negative.',
      { placement: index, reason: 'delay-invalid' },
    );
  }
  if (!Number.isFinite(placement.trimStartSeconds) || placement.trimStartSeconds < 0) {
    throw sfxFailure(
      'CR-E3003',
      `SFX placement ${String(index)} trim must be a finite number of seconds at or above 0; got ${String(placement.trimStartSeconds)}.`,
      'Place the peak with sfxPlacementForPeak so delay and trim are never negative.',
      { placement: index, reason: 'trim-invalid' },
    );
  }
  formatGainDb(placement.gainDb);
}

/**
 * Builds ffmpeg arguments for one sfx mix, without the `ffmpeg`
 * executable. Pure: the same options always give the same arguments.
 * The soundtrack is reset to the timeline head and normalised to the
 * probed rate and layout; each placement is head-trimmed when needed,
 * resampled to the same shape, gained in decibels and delayed so its
 * peak lands on its anchor. `adelay` takes whole milliseconds, so the
 * delay rounds to the nearest millisecond (error at most 0.5 ms, inside
 * the 1 ms placement bound). The mix keeps the first input's duration
 * with normalisation off, so gains stay exact; the picture is copied
 * with an exact frame count and matching `-t`, and all source metadata
 * is stripped.
 *
 * @param options - Inputs, output, placements and probed stream shape.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3101 for a zero frame count; CR-E3003 for
 *   an invalid placement, sample rate or channel count.
 */
export function buildSfxArgs(options: BuildSfxArgsOptions): string[] {
  if (options.frameCount < 1) {
    throw sfxFailure(
      'CR-E3101',
      `SFX mix needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the input again so the sfx frame count is the input frame count.',
      { expectedFrameCount: options.frameCount },
    );
  }
  if (!Number.isInteger(options.sampleRate) || options.sampleRate < 1) {
    throw sfxFailure(
      'CR-E3003',
      `SFX mix sample rate must be a positive whole number; got ${String(options.sampleRate)}.`,
      'Probe the soundtrack again for its sample rate.',
      { sampleRate: options.sampleRate, reason: 'sample-rate-invalid' },
    );
  }
  if (options.channels !== 1 && options.channels !== 2) {
    throw sfxFailure(
      'CR-E3003',
      `SFX mix supports mono or stereo soundtracks; got ${String(options.channels)} channels.`,
      'Re-export the soundtrack as mono or stereo before adding sound effects.',
      { channels: options.channels, reason: 'channels-unsupported' },
    );
  }
  options.placements.forEach((placement, index) => {
    requireValidPlacement(placement, index);
  });

  const layout = options.channels === 1 ? 'mono' : 'stereo';
  const shapeChain = `${aresample(options.sampleRate)},${aformat({ channelLayouts: [layout] })}`;
  // The soundtrack branch reads the wired voice file (input 1) when
  // present, else the video's own audio (input 0); placement inputs
  // follow whichever soundtrack input came first.
  const soundtrackIndex = options.voicePath === undefined ? 0 : 1;
  const parts: string[] = [
    `[${String(soundtrackIndex)}:a]${asetpts('PTS-STARTPTS')},${shapeChain}[voice]`,
  ];
  options.placements.forEach((placement, placementIndex) => {
    const inputIndex = placementIndex + soundtrackIndex + 1;
    const chain: string[] = [];
    if (placement.trimStartSeconds > 0) {
      chain.push(atrim({ startSeconds: placement.trimStartSeconds }));
    }
    chain.push(asetpts('PTS-STARTPTS'), shapeChain);
    chain.push(`volume=${formatGainDb(placement.gainDb)}dB`);
    // adelay rounds to whole milliseconds per channel; the nearest
    // millisecond keeps the placed peak within half a millisecond.
    const delayMs = Math.round(placement.delaySeconds * 1000);
    const delays = Array.from({ length: options.channels }, () => String(delayMs)).join('|');
    chain.push(`adelay=${delays}`);
    parts.push(`[${String(inputIndex)}:a]${chain.join(',')}[sfx${String(placementIndex)}]`);
  });
  const mixLabels = [
    '[voice]',
    ...options.placements.map((unused, index) => `[sfx${String(index)}]`),
  ];
  parts.push(
    `${mixLabels.join('')}${amix({
      inputs: mixLabels.length,
      duration: 'first',
      normalize: false,
    })}[aout]`,
  );
  const graph = parts.join(';');

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', options.videoPath];
  if (options.voicePath !== undefined) {
    args.push('-i', options.voicePath);
  }
  for (const placement of options.placements) {
    args.push('-i', placement.filePath);
  }
  args.push('-filter_complex', graph);
  if (options.hasVideo) {
    args.push('-map', '0:v:0', '-c:v', 'copy');
  }
  args.push(
    '-map',
    '[aout]',
    '-c:a',
    'pcm_f32le',
    '-map_metadata',
    '-1',
    '-map_metadata:s:a',
    '-1',
  );
  if (options.hasVideo) {
    args.push(
      '-map_metadata:s:v',
      '-1',
      '-map_chapters',
      '-1',
      '-frames:v',
      String(options.frameCount),
      '-t',
      frameToSeconds(toFrame(options.frameCount), options.frameRate).toFixed(DURATION_DECIMALS),
    );
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertSfxOutput}.
 */
export interface AssertSfxOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file the effects were mixed onto, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Probe result of the finished sfx file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished sfx mix holds the input frame count (when it has
 * video) and a PCM audio stream, throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the output is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectation and the probed output.
 * @throws {CutwrightError} CR-E3101 when frames or audio disagree.
 */
export function assertSfxOutput(options: AssertSfxOutputOptions): void {
  if (options.outputProbe.video !== null) {
    const actualFrames = Number(options.outputProbe.durationFrames);
    if (actualFrames !== options.expectedFrameCount) {
      throw sfxFailure(
        'CR-E3101',
        `SFX frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
        'Re-run the sfx mix so it is encoded again with the exact input frame count.',
        {
          outputPath: options.outputPath,
          sourcePath: options.sourcePath,
          expectedFrameCount: options.expectedFrameCount,
          actualFrameCount: actualFrames,
        },
      );
    }
  }
  const audioCodec = options.outputProbe.audio?.codecName ?? null;
  if (!audioCodec?.startsWith('pcm_')) {
    throw sfxFailure(
      'CR-E3101',
      `SFX output for ${options.outputPath} has no PCM audio stream (got ${audioCodec ?? 'none'}).`,
      'Re-run the sfx mix so the mixed audio is written as PCM again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: audioCodec,
      },
    );
  }
}

/**
 * Reads the credits file covering one resolved library sound. An
 * explicit `creditsPath` wins for every sound (resolved against the
 * library folder when relative, never the process working directory);
 * otherwise the nearest `credits.txt` or `CREDITS.txt` wins, searched
 * from the sound's own folder up to the library folder, because sound
 * banks keep their credits beside their sounds (per-folder credits,
 * with one bank's folder crediting its `pop/` path tokens). Only the
 * nearest file counts: a nearer bank file that omits the sound refuses,
 * even when a farther file credits
 * it. A sound resolved outside the library is covered only by a
 * credits file in its own folder.
 *
 * @param params - Parsed sfx params carrying the library and credits path.
 * @param filePath - Resolved library sound file.
 * @returns The credits file text covering the sound.
 * @throws {CutwrightError} CR-E3003 when no credits file covers the
 *   sound; CR-E4303 when the named credits file cannot be read.
 */
export async function readCreditsForSound(params: SfxParams, filePath: string): Promise<string> {
  const libraryRoot = resolve(params.libraryDir);
  if (params.creditsPath !== undefined) {
    const creditsPath = isAbsolute(params.creditsPath)
      ? params.creditsPath
      : resolve(libraryRoot, params.creditsPath);
    try {
      return await readFile(creditsPath, 'utf8');
    } catch (error) {
      throw new CutwrightError(
        finding('CR-E4303', {
          message: `Could not read the sfx credits file: ${creditsPath}.`,
          hint: 'Check that the credits file exists and is readable, then run again.',
          data: { creditsPath, reason: 'credits-unreadable' },
        }),
        { cause: error },
      );
    }
  }
  const soundFolder = dirname(resolve(filePath));
  const insideLibrary =
    soundFolder === libraryRoot || soundFolder.startsWith(`${libraryRoot}${sep}`);
  const folders: string[] = [];
  let folder = soundFolder;
  for (;;) {
    folders.push(folder);
    if (!insideLibrary || folder === libraryRoot) {
      break;
    }
    folder = dirname(folder);
  }
  for (const candidateFolder of folders) {
    for (const fileName of ['credits.txt', 'CREDITS.txt']) {
      try {
        return await readFile(join(candidateFolder, fileName), 'utf8');
      } catch {
        // Absence at this folder or spelling only means trying the
        // next one up; a file that exists but cannot be read still
        // refuses below when no covering file yields text.
      }
    }
  }
  throw sfxFailure(
    'CR-E3003',
    `No credits file covers the sfx sound ${filePath} in the library folder ${params.libraryDir}.`,
    'Add a credits.txt beside the sound (or in the library folder) listing it with its source and licence.',
    { path: filePath, libraryDir: params.libraryDir, reason: 'credits-missing' },
  );
}
