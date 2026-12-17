import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding, frameToSeconds, secondsToFrame, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { isFourKInput, probeMedia, run } from '@cutwright/media';

/**
 * Review stills (task P6.07, feature F-55): plans the frames review asks
 * for and extracts them from a rendered file as PNG stills. The plan
 * covers every cut at `f-1` and `f`, named anchors (edit markers or word
 * anchors), a fixed interval such as the preset's `0.5s`, and custom
 * times or frames. Frames are deduplicated and sorted; each kept frame
 * records every reason it was selected so a reviewer can tell why it is
 * in the stills folder.
 *
 * Extraction runs one memory-capped FFmpeg child per still (C9), writes
 * to a pid-stamped temp sibling and renames it only after FFmpeg
 * succeeds, so an interrupted run never leaves a half-written PNG under
 * a final name (C4).
 *
 * File-size reason (quality section 1): the plan types, argument
 * builder and extraction loop share one still vocabulary and finding
 * set; splitting them would duplicate that context across modules.
 */

/** Memory cap for one still extraction, in megabytes (C9). */
export const STILLS_MEMORY_MB = 512;

/**
 * Finding code for a still time or frame that cannot be resolved inside
 * the media. Reuses the schema invalid-value code.
 */
const INVALID_VALUE_CODE = 'CR-E1104';

/** Finding code for an output file that cannot be created or written. */
const OUTPUT_IO_CODE = 'CR-E4303';

/** One still cut or anchor input: a frame number or a named frame. */
export type NamedStillFrame = number | { readonly frame: number; readonly name?: string };

/** One custom still time: either a frame number or a seconds value. */
export type CustomStillTime = { readonly frame: number } | { readonly seconds: number };

/** Options for {@link planStills}. */
export interface PlanStillsOptions {
  /** Timeline frame rate. */
  rate: Rate;
  /** Number of frames in the final media, at least 1. */
  durationFrames: number;
  /**
   * Cut start frames (the first frame of each new segment). Each cut
   * yields `cut - 1` (the required "before cut" still) and `cut`.
   */
  cuts?: readonly NamedStillFrame[] | undefined;
  /** Anchor frames (edit markers or word anchors). */
  anchors?: readonly NamedStillFrame[] | undefined;
  /** Capture every this many seconds across the final, such as 0.5. */
  everySeconds?: number | undefined;
  /** Extra custom still times, in frames or seconds. */
  custom?: readonly CustomStillTime[] | undefined;
}

/** One planned still frame with every selection reason attached. */
export interface PlannedStill {
  /** Frame number in the final, 0-based. */
  frame: number;
  /** Time of the frame in seconds at the plan rate. */
  seconds: number;
  /** Stable labels naming why the frame was selected, in source order. */
  labels: string[];
}

/** Options passed to one injected still extraction command. */
export interface StillCommandOptions {
  /** Cancels the FFmpeg child. */
  signal?: AbortSignal | undefined;
  /** Memory cap in megabytes applied to the child. */
  memoryMb: number;
}

/** Runs one still extraction command to completion. */
export type StillCommandRunner = (
  command: string,
  args: readonly string[],
  options: StillCommandOptions,
) => Promise<void>;

/** Options for {@link buildStillExtractionArgs}. */
export interface BuildStillExtractionArgsOptions {
  /** Source media file. */
  inputPath: string;
  /** PNG output path (the temp path when called from capture). */
  outputPath: string;
  /** Zero-based frame to extract. */
  frame: number;
  /** Coded picture width, for the 4K thread cap, or null when unknown. */
  width?: number | null | undefined;
  /** Coded picture height, for the 4K thread cap, or null when unknown. */
  height?: number | null | undefined;
}

/** Options for {@link captureStills}. */
export interface CaptureStillsOptions {
  /** Rendered media file to extract stills from. */
  inputPath: string;
  /** Folder the final PNG stills are written into. */
  outputDir: string;
  /** Frames to extract; duplicates are captured once, in sorted order. */
  frames: readonly number[];
  /** Cancels probing and extraction. */
  signal?: AbortSignal | undefined;
  /** Overrides {@link STILLS_MEMORY_MB}. */
  memoryMb?: number | undefined;
  /** Injected extraction runner for tests; capped FFmpeg by default. */
  runner?: StillCommandRunner | undefined;
}

/** One captured still file and its frame/time metadata. */
export interface CapturedStill {
  /** Frame number extracted. */
  frame: number;
  /** Time of the frame in seconds at the probed rate. */
  seconds: number;
  /** Absolute or caller-relative PNG path written. */
  path: string;
  /** Size of the written PNG in bytes. */
  bytes: number;
}

/** Default runner: the capped media process runner. */
const defaultStillRunner: StillCommandRunner = async (command, args, options) => {
  await run(command, args, {
    memoryMb: options.memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
};

/**
 * Builds one registered stills error.
 *
 * @param code - Registered finding code.
 * @param message - One sentence naming what failed.
 * @param hint - One sentence naming the exact fix.
 * @param data - Machine-readable details.
 * @param cause - Underlying error when wrapping one.
 * @returns The error to throw.
 */
function stillFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = finding(code, { message, hint, data });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Reads the frame and optional name of one cut/anchor entry.
 *
 * @param entry - Frame number or named frame object.
 * @returns The frame number and optional name.
 */
function namedFrame(entry: NamedStillFrame): { frame: number; name?: string } {
  return typeof entry === 'number' ? { frame: entry } : entry;
}

/**
 * Plans the deduplicated, frame-sorted stills for one final. Every item
 * in every source is validated before the result is built, so an
 * unresolvable time fails the whole plan with `CR-E1104` instead of
 * silently dropping one still. Runs past 50 lines because every source
 * validates into the same ordered map in one deterministic pass.
 *
 * @param options - Rate, duration, cuts, anchors, interval and custom times.
 * @returns Planned stills sorted by frame, each with all its labels.
 * @throws {CutwrightError} CR-E1104 for an invalid duration, rate-derived
 *   frame, negative/past-end frame or non-positive interval.
 */
export function planStills(options: PlanStillsOptions): PlannedStill[] {
  const { rate, durationFrames } = options;
  if (!Number.isInteger(durationFrames) || durationFrames < 1) {
    throw stillFailure(
      INVALID_VALUE_CODE,
      `Invalid stills duration ${String(durationFrames)}: it must be a positive whole frame count.`,
      'Pass the final frame count, at least 1.',
      { durationFrames },
    );
  }
  const entries = new Map<number, string[]>();

  /**
   * Validates one frame and merges one selection label into the map.
   *
   * @param frame - Frame number to add.
   * @param label - Reason label for the plan.
   */
  const addFrame = (frame: number, label: string): void => {
    if (!Number.isInteger(frame) || frame < 0 || frame >= durationFrames) {
      throw stillFailure(
        INVALID_VALUE_CODE,
        `Still frame ${String(frame)} is outside the final (${String(durationFrames)} frames).`,
        `Choose a whole frame between 0 and ${String(durationFrames - 1)}.`,
        { frame, durationFrames, label },
      );
    }
    const labels = entries.get(frame) ?? [];
    if (!labels.includes(label)) {
      labels.push(label);
    }
    entries.set(frame, labels);
  };

  for (const entry of options.cuts ?? []) {
    const { frame, name } = namedFrame(entry);
    const label = name === undefined ? `cut:${String(frame)}` : `cut:${name}`;
    if (!Number.isInteger(frame) || frame < 0 || frame >= durationFrames) {
      throw stillFailure(
        INVALID_VALUE_CODE,
        `Cut frame ${String(frame)} is outside the final (${String(durationFrames)} frames).`,
        `Choose a whole cut frame between 0 and ${String(durationFrames - 1)}.`,
        { frame, durationFrames, label },
      );
    }
    if (frame > 0) {
      addFrame(frame - 1, `${label}:before`);
    }
    addFrame(frame, `${label}:at`);
  }

  for (const entry of options.anchors ?? []) {
    const { frame, name } = namedFrame(entry);
    addFrame(frame, name === undefined ? `anchor:${String(frame)}` : `anchor:${name}`);
  }

  if (options.everySeconds !== undefined) {
    const everySeconds = options.everySeconds;
    if (!Number.isFinite(everySeconds) || everySeconds <= 0) {
      throw stillFailure(
        INVALID_VALUE_CODE,
        `Invalid stills interval ${String(everySeconds)} s: it must be a positive number of seconds.`,
        'Pass a positive interval such as 0.5.',
        { everySeconds },
      );
    }
    const stepFrames = Number(secondsToFrame(everySeconds, rate, 'nearest'));
    if (stepFrames < 1) {
      throw stillFailure(
        INVALID_VALUE_CODE,
        `Still interval ${String(everySeconds)} s rounds to zero frames at this rate.`,
        'Use an interval of at least one frame.',
        { everySeconds, rate },
      );
    }
    for (let frame = 0; frame < durationFrames; frame += stepFrames) {
      addFrame(frame, `every:${String(everySeconds)}s`);
    }
  }

  for (const custom of options.custom ?? []) {
    if ('frame' in custom) {
      addFrame(custom.frame, `custom:frame:${String(custom.frame)}`);
      continue;
    }
    const seconds = custom.seconds;
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw stillFailure(
        INVALID_VALUE_CODE,
        `Invalid custom still time ${String(seconds)} s: it must be a finite number at or after 0.`,
        'Pass a non-negative time in seconds or a whole frame number.',
        { seconds },
      );
    }
    const frame = Number(secondsToFrame(seconds, rate, 'nearest'));
    addFrame(frame, `custom:${String(seconds)}s`);
  }

  return [...entries.entries()]
    .sort(([leftFrame], [rightFrame]) => leftFrame - rightFrame)
    .map(([frame, labels]) => ({
      frame,
      seconds: frameToSeconds(toFrame(frame), rate),
      labels,
    }));
}

/**
 * Builds the FFmpeg arguments that extract one exact frame to PNG,
 * capping decoder and encoder threads for 4K sources (C9). Pure: the
 * same options always give the same argument list.
 *
 * @param options - Input, output, frame and probed dimensions.
 * @returns FFmpeg arguments without the executable.
 */
export function buildStillExtractionArgs(options: BuildStillExtractionArgsOptions): string[] {
  const fourK = isFourKInput(options.width ?? null, options.height ?? null);
  const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
  if (fourK) {
    // Decode side of the 4K rule: cap threads before the input.
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath, '-vf', `select='eq(n\\,${String(options.frame)})'`);
  args.push('-fps_mode', 'vfr', '-frames:v', '1');
  if (fourK) {
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Runs one extraction through the injected runner, translating a
 * non-OOM process failure into `CR-E3002` naming the frame and file.
 *
 * @param runner - Command runner to invoke.
 * @param inputPath - Source media path.
 * @param outputPath - Temp output path being written.
 * @param frame - Frame being extracted.
 * @param args - FFmpeg arguments.
 * @param options - Cap and signal.
 * @throws {CutwrightError} CR-E3002 on process failure; CR-E9101 stays.
 */
async function runStillCommand(
  runner: StillCommandRunner,
  inputPath: string,
  outputPath: string,
  frame: number,
  args: readonly string[],
  options: StillCommandOptions,
): Promise<void> {
  try {
    await runner('ffmpeg', args, options);
  } catch (error) {
    if (error instanceof CutwrightError && error.finding.code === 'CR-E9101') {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw stillFailure(
      'CR-E3002',
      `Could not extract still at frame ${String(frame)} from ${inputPath}: ${detail}`,
      'Check that the media is a complete video file and ffmpeg is installed, then try again.',
      { inputPath, outputPath, frame },
      error,
    );
  }
}

/**
 * Extracts the requested frames of one rendered file as PNG stills into
 * `outputDir`, one memory-capped FFmpeg child per frame and atomic
 * temp-then-rename output. Probing validates every frame against the
 * file's own frame count before any child starts. Runs past 50 lines
 * because probing, validation and the atomic extraction loop share one
 * finding and cleanup path.
 *
 * @param options - Input, output folder, frames, cap, signal and runner.
 * @returns Captured stills sorted by frame.
 * @throws {CutwrightError} CR-E3001/CR-E3002 from probing; CR-E1104 for an
 *   out-of-range or non-whole frame; CR-E4303 when the output folder or
 *   file cannot be written; CR-E3002 when FFmpeg fails.
 */
export async function captureStills(options: CaptureStillsOptions): Promise<CapturedStill[]> {
  const frames = [...new Set(options.frames)].sort((left, right) => left - right);
  if (frames.length === 0) {
    return [];
  }
  const probe = await probeMedia(options.inputPath, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (probe.frameRate === null || probe.video === null || probe.durationFrames < 1) {
    throw stillFailure(
      'CR-E3002',
      `Media file has no usable video stream for stills: ${options.inputPath}.`,
      'Check that the file is a complete video file, or re-render it, then try again.',
      { path: options.inputPath },
    );
  }
  const frameRate = probe.frameRate;
  const totalFrames = Number(probe.durationFrames);
  for (const frame of frames) {
    if (!Number.isInteger(frame) || frame < 0 || frame >= totalFrames) {
      throw stillFailure(
        INVALID_VALUE_CODE,
        `Still frame ${String(frame)} is outside the final (${String(totalFrames)} frames).`,
        `Choose a whole frame between 0 and ${String(totalFrames - 1)}.`,
        { frame, totalFrames },
      );
    }
  }
  try {
    await mkdir(options.outputDir, { recursive: true });
  } catch (error) {
    throw stillFailure(
      OUTPUT_IO_CODE,
      `Could not create the stills folder ${options.outputDir}.`,
      'Check that the output folder is writable and has enough free space, then try again.',
      { outputDir: options.outputDir },
      error,
    );
  }
  const memoryMb = options.memoryMb ?? STILLS_MEMORY_MB;
  const runner = options.runner ?? defaultStillRunner;
  const captured: CapturedStill[] = [];
  for (const frame of frames) {
    const outputPath = join(options.outputDir, `still-${String(frame)}.png`);
    const tempPath = join(
      options.outputDir,
      `.still-${String(frame)}.${String(process.pid)}.tmp.png`,
    );
    try {
      await runStillCommand(
        runner,
        options.inputPath,
        tempPath,
        frame,
        buildStillExtractionArgs({
          inputPath: options.inputPath,
          outputPath: tempPath,
          frame,
          width: probe.width,
          height: probe.height,
        }),
        {
          memoryMb,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      await rename(tempPath, outputPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      if (error instanceof CutwrightError) {
        throw error;
      }
      throw stillFailure(
        OUTPUT_IO_CODE,
        `Could not write the still at frame ${String(frame)} to ${outputPath}.`,
        'Check that the output folder is writable and has enough free space, then try again.',
        { outputPath, frame },
        error,
      );
    }
    let bytes: number;
    try {
      bytes = (await stat(outputPath)).size;
    } catch (error) {
      throw stillFailure(
        OUTPUT_IO_CODE,
        `Could not read the written still ${outputPath}.`,
        'Check that the output folder is readable, then try again.',
        { outputPath, frame },
        error,
      );
    }
    captured.push({
      frame,
      seconds: frameToSeconds(toFrame(frame), frameRate),
      path: outputPath,
      bytes,
    });
  }
  return captured;
}
