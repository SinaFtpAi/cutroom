import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CutwrightError, FileLocks, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import { secondsText } from '@cutwright/nodes';

import type { CommandContext, CommandOutcome } from '../render.js';
import { decodeThreadsArgs, resolveFinalGeneration } from '../render.js';
import { locateEditTarget } from './lint.js';

/** Finding code for a path that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a layer render that has no implementing node yet. */
const NOT_IMPLEMENTED_CODE = 'CR-E4401';
/** Finding code for a request the media does not satisfy. */
const INVALID_MEDIA_CODE = 'CR-E3003';
/** Finding code for a malformed command line (the frozen usage code). */
const USAGE_FINDING_CODE = 'CR-E8001';

/** Memory cap for one frame-range render, in megabytes. */
const RENDER_MEMORY_MB = 2048;
/**
 * Draft profile height in pixels (task P8.08): a draft frame-range
 * render scales down to this height, never up. Mirrors
 * `DRAFT_DEFAULT_HEIGHT_PX` in `packages/render/src/profile.ts`.
 */
const DRAFT_HEIGHT_PX = 720;
/** x264 preset and CRF of a draft frame-range render (task P8.08). */
const DRAFT_ENCODE_PRESET = 'veryfast';
const DRAFT_VIDEO_CRF = 23;
/**
 * x264 CRF of a frame-range review render: 18 is the delivery CRF of
 * the media package's delivery profile (`encode-final` re-encodes at
 * the same level), so a range render previews the delivered quality
 * instead of an arbitrary one.
 */
const RENDER_VIDEO_CRF = 18;
/** Finding code for a file that cannot be read or written. */
const FILE_IO_CODE = 'CR-E8004';
/** Frame range spelling: two whole frame numbers joined by a dash. */
const FRAME_RANGE_PATTERN = /^(\d+)-(\d+)$/;

/**
 * Builds the `CR-E8004` finding for one failed filesystem step
 * (fix round, finding 11): mkdir, copy, rename and temp handling
 * must surface as typed findings, never the generic internal code.
 *
 * @param step - What the command was doing, in plain words.
 * @param path - Path the step failed on.
 * @param detail - Underlying error detail.
 * @returns The error finding.
 */
function fileIoFinding(step: string, path: string, detail: string): Finding {
  return finding(FILE_IO_CODE, {
    message: `${step} ${path}: ${detail}`,
    hint: 'Check the renders folder exists, is writable and has enough free space, then run again.',
    location: { file: path },
    data: { path },
  });
}

/**
 * Runs `cutwright render [path] [--layer back|front|wall|full] [--frames
 * a-b]`: renders an exact frame range of the final video into
 * `renders/`, the full final when neither switch is given, and
 * refuses named layer renders until the HyperFrames layer pipeline
 * lands (P5/P6). This function runs long on purpose: validation,
 * probing, the audio/no-audio filter shapes and the atomic publish
 * share one flow, so splitting them would thread the same state
 * through every helper.
 *
 * @param args - Target path and render switches.
 * @param context - Run context.
 * @returns The outcome: the rendered file, or the findings.
 */
export async function renderCommand(
  args: { path?: string; layer?: string; frames?: string; profile?: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'render';
  // Render profile (task P8.08, audit #5b M4): draft frame ranges
  // render at proxy scale with the fast encode; unset keeps the
  // final behaviour every caller had before.
  const profile = args.profile ?? 'final';
  if (profile !== 'draft' && profile !== 'final') {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Unknown render profile '${profile}'.`,
          hint: 'Pass --profile with one of draft or final.',
          data: { profile },
        }),
      ],
    };
  }
  const targetPath = resolve(context.cwd, args.path ?? '.');
  if (!existsSync(targetPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Render path ${targetPath} does not exist.`,
          hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  const located = locateEditTarget(targetPath, 'render');
  if (!located.ok) {
    return { command, findings: located.findings };
  }
  const { editDir } = located;
  if (
    args.layer !== undefined &&
    args.layer !== 'back' &&
    args.layer !== 'front' &&
    args.layer !== 'wall' &&
    args.layer !== 'full'
  ) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Unknown layer '${args.layer}'.`,
          hint: 'Pass --layer with one of back, front, wall or full.',
          data: { layer: args.layer },
        }),
      ],
    };
  }
  if (args.layer !== undefined && args.layer !== 'full') {
    return {
      command,
      findings: [
        finding(NOT_IMPLEMENTED_CODE, {
          message: `Layer "${args.layer}" rendering is not implemented yet.`,
          hint: 'Render the full final with no --layer, or a frame range with --frames; layer renders land with the HyperFrames pipeline.',
          data: { layer: args.layer },
        }),
      ],
    };
  }
  // Resolve the published generation once: every read below (probe,
  // copy, frame-range decode) names this one final, never a video a
  // concurrent run swaps mid-command.
  const finalPath = (await resolveFinalGeneration(editDir)).finalPath;
  if (!existsSync(finalPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No rendered final found at ${finalPath}.`,
          hint: `Run cutwright run ${editDir} first so a rendered final exists.`,
          location: { file: finalPath },
          data: { path: finalPath },
        }),
      ],
    };
  }

  const rendersDir = join(editDir, 'renders');
  try {
    await mkdir(rendersDir, { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      command,
      findings: [fileIoFinding('Could not create the renders folder', rendersDir, detail)],
    };
  }

  if (args.frames === undefined) {
    const outputPath = join(rendersDir, 'render-full.mp4');
    const tempPath = join(rendersDir, '.render-full.mp4.tmp');
    try {
      await copyFile(finalPath, tempPath);
      await rename(tempPath, outputPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      const detail = error instanceof Error ? error.message : String(error);
      return {
        command,
        findings: [fileIoFinding('Could not publish the rendered final to', outputPath, detail)],
      };
    }
    return {
      command,
      result: {
        final: finalPath,
        output: outputPath,
        profile,
        ...(args.layer === undefined ? {} : { layer: args.layer }),
      },
      findings: [],
      humanLines: [`Rendered full final to ${outputPath}`],
    };
  }

  const rangeMatch = FRAME_RANGE_PATTERN.exec(args.frames);
  if (rangeMatch === null) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Frame range '${args.frames}' is not two frame numbers joined by a dash.`,
          hint: 'Pass --frames as a-b with whole frame numbers, such as 10-40.',
          data: { frames: args.frames },
        }),
      ],
    };
  }
  const startFrame = Number(rangeMatch[1]);
  const endFrame = Number(rangeMatch[2]);
  if (endFrame <= startFrame) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Frame range '${args.frames}' ends at or before it starts.`,
          hint: 'Pass --frames as a-b with the end after the start, such as 10-40.',
          data: { frames: args.frames },
        }),
      ],
    };
  }

  const probe = await probeMedia(finalPath, {
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  // Probe findings surface instead of being ignored (fix round, finding
  // 12): a corrupt final must refuse naming the probe problem, never
  // fall back to a guessed rate that mistimes the audio trim.
  if (probe.frameRate === null) {
    return {
      command,
      findings: [
        ...probe.findings,
        finding(INVALID_MEDIA_CODE, {
          message: `The final video frame rate could not be read: ${finalPath}.`,
          hint: 'Check the final is a complete media file, or re-render it with cutwright run, then run again.',
          location: { file: finalPath },
          data: { path: finalPath, reason: 'unknown-frame-rate' },
        }),
      ],
    };
  }
  const totalFrames = Number(probe.durationFrames);
  if (endFrame > totalFrames) {
    return {
      command,
      findings: [
        finding(INVALID_MEDIA_CODE, {
          message: `Frame range ${String(startFrame)}-${String(endFrame)} runs past the final (${String(totalFrames)} frames).`,
          hint: 'End the range at or before the last frame of the final.',
          location: { file: finalPath },
          data: { startFrame, endFrame, totalFrames },
        }),
      ],
    };
  }
  const frameRate = probe.frameRate;
  const startSeconds = frameToSeconds(toFrame(startFrame), frameRate);
  const endSeconds = frameToSeconds(toFrame(endFrame), frameRate);
  const outputPath = join(rendersDir, `render-${String(startFrame)}-${String(endFrame)}.mp4`);
  const tempPath = `${outputPath}.tmp.mp4`;
  // Draft profile (task P8.08): scale to the draft height with even
  // sides, never up; final keeps the probed size unchanged.
  const draftScale =
    profile === 'draft' &&
    probe.width !== null &&
    probe.height !== null &&
    probe.height > DRAFT_HEIGHT_PX
      ? `,scale=${String(Math.max(2, Math.round((probe.width * (DRAFT_HEIGHT_PX / probe.height)) / 2) * 2))}:${String(DRAFT_HEIGHT_PX)}`
      : '';
  const videoFilter = `trim=start_frame=${String(startFrame)}:end_frame=${String(endFrame)},setpts=PTS-STARTPTS${draftScale}`;
  const ffmpegArgs: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...decodeThreadsArgs(probe.width, probe.height),
    '-i',
    finalPath,
  ];
  if (probe.audio !== null) {
    ffmpegArgs.push(
      '-filter_complex',
      `[0:v]${videoFilter}[vout];[0:a]atrim=start=${secondsText(startSeconds)}:end=${secondsText(endSeconds)},asetpts=PTS-STARTPTS[aout]`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-c:a',
      'aac',
    );
  } else {
    ffmpegArgs.push('-vf', videoFilter, '-an');
  }
  ffmpegArgs.push(
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(profile === 'draft' ? DRAFT_VIDEO_CRF : RENDER_VIDEO_CRF),
    ...(profile === 'draft' ? ['-preset', DRAFT_ENCODE_PRESET] : []),
    '-frames:v',
    String(endFrame - startFrame),
    tempPath,
  );
  // Decoding the final is heavy work (constitution C9): it runs
  // under the machine-wide heavy lock so no other heavy or 4K decode
  // overlaps it, and the temp file is cleaned up on any failure.
  let heavyHandle: Awaited<ReturnType<FileLocks['acquireHeavy']>> | undefined;
  try {
    heavyHandle = await new FileLocks().acquireHeavy(
      context.signal ?? new AbortController().signal,
    );
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  try {
    await run('ffmpeg', ffmpegArgs, {
      memoryMb: RENDER_MEMORY_MB,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      command,
      findings: [fileIoFinding('Could not publish the frame-range render to', outputPath, detail)],
    };
  } finally {
    await heavyHandle.release().catch(() => undefined);
  }

  return {
    command,
    result: {
      final: finalPath,
      output: outputPath,
      profile,
      frames: { start: startFrame, end: endFrame },
      ...(args.layer === undefined ? {} : { layer: args.layer }),
    },
    findings: [],
    humanLines: [`Rendered frames ${String(startFrame)}-${String(endFrame)} to ${outputPath}`],
  };
}
