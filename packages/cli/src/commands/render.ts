import { copyFile, mkdir, rename } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { probeMedia, run } from '@cutroom/media';

import type { CommandContext, CommandOutcome } from '../render.js';

/** Finding code for a path that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a render target that is not an edit. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a layer render that has no implementing node yet. */
const NOT_IMPLEMENTED_CODE = 'CR-E4401';
/** Finding code for a request the media does not satisfy. */
const INVALID_MEDIA_CODE = 'CR-E3003';
/** Finding code for a malformed command line (the frozen usage code). */
const USAGE_FINDING_CODE = 'CR-E8001';

/** Memory cap for one frame-range render, in megabytes. */
const RENDER_MEMORY_MB = 2048;
/** Frame range spelling: two whole frame numbers joined by a dash. */
const FRAME_RANGE_PATTERN = /^(\d+)-(\d+)$/;

/**
 * Locates the edit folder a render target names (the edit folder
 * itself or an `edit.yaml` inside it), mirroring `plan`.
 *
 * @param targetPath - Absolute target path.
 * @returns The edit folder, or the findings that stopped the lookup.
 */
function locateEditDir(
  targetPath: string,
): { ok: true; editDir: string } | { ok: false; findings: Finding[] } {
  if (statSync(targetPath).isFile()) {
    if (basename(targetPath) === 'edit.yaml') {
      return { ok: true, editDir: dirname(targetPath) };
    }
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Cannot render ${basename(targetPath)}: it is not an edit.yaml.`,
          hint: 'Pass an edit folder containing edit.yaml, or the edit.yaml file itself.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  if (!existsSync(join(targetPath, 'edit.yaml'))) {
    return {
      ok: false,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No edit.yaml found in ${targetPath}.`,
          hint: 'Pass an edit folder containing edit.yaml, or the edit.yaml file itself.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  return { ok: true, editDir: targetPath };
}

/**
 * Runs `cutroom render [path] [--layer back|front|wall|full] [--frames
 * a-b]`: renders an exact frame range of the final video into
 * `renders/`, the full final when neither switch is given, and
 * refuses named layer renders until the HyperFrames layer pipeline
 * lands (P5/P6).
 *
 * @param args - Target path and render switches.
 * @param context - Run context.
 * @returns The outcome: the rendered file, or the findings.
 */
export async function renderCommand(
  args: { path?: string; layer?: string; frames?: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'render';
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
  const located = locateEditDir(targetPath);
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
  const finalPath = join(editDir, 'renders', 'final.mp4');
  if (!existsSync(finalPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No rendered final found at ${finalPath}.`,
          hint: `Run cutroom run ${editDir} first so renders/final.mp4 exists.`,
          location: { file: finalPath },
          data: { path: finalPath },
        }),
      ],
    };
  }

  const rendersDir = join(editDir, 'renders');
  await mkdir(rendersDir, { recursive: true });

  if (args.frames === undefined) {
    const outputPath = join(rendersDir, 'render-full.mp4');
    const tempPath = join(rendersDir, '.render-full.mp4.tmp');
    await copyFile(finalPath, tempPath);
    await rename(tempPath, outputPath);
    return {
      command,
      result: {
        final: finalPath,
        output: outputPath,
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
  const frameRate = probe.frameRate ?? { num: 30, den: 1 };
  const startSeconds = frameToSeconds(toFrame(startFrame), frameRate);
  const endSeconds = frameToSeconds(toFrame(endFrame), frameRate);
  const outputPath = join(rendersDir, `render-${String(startFrame)}-${String(endFrame)}.mp4`);
  const tempPath = `${outputPath}.tmp.mp4`;
  const videoFilter = `trim=start_frame=${String(startFrame)}:end_frame=${String(endFrame)},setpts=PTS-STARTPTS`;
  const ffmpegArgs: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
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
    '18',
    '-frames:v',
    String(endFrame - startFrame),
    tempPath,
  );
  await run('ffmpeg', ffmpegArgs, {
    memoryMb: RENDER_MEMORY_MB,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  await rename(tempPath, outputPath);

  return {
    command,
    result: {
      final: finalPath,
      output: outputPath,
      frames: { start: startFrame, end: endFrame },
      ...(args.layer === undefined ? {} : { layer: args.layer }),
    },
    findings: [],
    humanLines: [`Rendered frames ${String(startFrame)}-${String(endFrame)} to ${outputPath}`],
  };
}

/**
 * Formats seconds for an ffmpeg trim value at microsecond precision.
 *
 * @param seconds - Seconds to format.
 * @returns The formatted value.
 */
function secondsText(seconds: number): string {
  return seconds.toFixed(6);
}
