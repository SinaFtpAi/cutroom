import { mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Frame, Rate } from '@cutwright/core';
import { computeWorkerSizing } from 'hyperframes/api';

import {
  createSystemHyperframesRunner,
  hyperframesBinPath,
  hyperframesChildEnv,
  parseHfLines,
} from './layer-runner.js';
import {
  INVALID_ARGUMENT_CODE,
  RENDER_FAILED_CODE,
  SNAPSHOT_WRAPPER_MEMORY_MB,
  SNAPSHOT_WRAPPER_TIMEOUT_MS,
  frameSecondsText,
  outcomeDetail,
  renderFailure,
  requireWhole,
} from './layer-support.js';
import type { HyperframesRunner, LayerRenderFormat } from './layer-types.js';

/**
 * Resolves the render worker count through `hyperframes/api`
 * worker sizing: an explicit request wins (clamped by the
 * sizing), otherwise the sizing picks from cores, memory, heap,
 * and frame count — the task's "8 workers on 12 cores" preset
 * is what the sizing lands near on that machine.
 *
 * @param totalFrames - Frames being rendered.
 * @param requested - Explicit worker count, when the preset sets one.
 * @returns Worker count to pass as `--workers`.
 * @throws {CutwrightError} `CR-E6204` for invalid inputs.
 */
export function resolveLayerWorkers(totalFrames: number, requested?: number): number {
  requireWhole(totalFrames, 'Layer render frame count', 1);
  if (requested !== undefined) {
    requireWhole(requested, 'Layer render worker count', 1);
  }
  // `hyperframes/api` re-exports the sizing types from an
  // `@hyperframes/engine` subpath the ESLint program cannot
  // resolve (tsc can); the returned shape is pinned by tests.
  /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- hyperframes/api sizing types unresolvable by ESLint */
  const sizing = computeWorkerSizing(totalFrames, requested);
  return sizing.workers ?? sizing.effectiveMaxWorkers;
  /* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
}

/**
 * One frame range for a worker.
 */
export interface FrameRangePlan {
  /** First frame of the range, inclusive. */
  startFrame: Frame;
  /** First frame after the range, exclusive. */
  endFrame: Frame;
}

/**
 * Splits `[startFrame, endFrame)` into at most `workers`
 * balanced contiguous ranges covering every frame exactly
 * once: the ranges the render's workers (or a caller splitting
 * a long render across invocations) each take. Earlier ranges
 * take the remainder frame, so sizes differ by at most one.
 *
 * @param startFrame - First frame, inclusive.
 * @param endFrame - First frame after the range, exclusive.
 * @param workers - Maximum number of ranges.
 * @returns Balanced ranges in order; empty ranges dropped.
 * @throws {CutwrightError} `CR-E6204` for an empty or reversed range.
 */
export function planFrameRanges(
  startFrame: number,
  endFrame: number,
  workers: number,
): FrameRangePlan[] {
  requireWhole(startFrame, 'Frame range start', 0);
  requireWhole(endFrame, 'Frame range end', 0);
  requireWhole(workers, 'Frame range worker count', 1);
  if (endFrame <= startFrame) {
    throw renderFailure(
      INVALID_ARGUMENT_CODE,
      `Frame range must end after it starts; got ${String(startFrame)} to ${String(endFrame)}.`,
      { startFrame, endFrame },
    );
  }
  const total = endFrame - startFrame;
  const count = Math.min(workers, total);
  const base = Math.floor(total / count);
  const remainder = total % count;
  const ranges: FrameRangePlan[] = [];
  let cursor = startFrame;
  for (let index = 0; index < count; index += 1) {
    const size = base + (index < remainder ? 1 : 0);
    ranges.push({
      startFrame: cursor as Frame,
      endFrame: (cursor + size) as Frame,
    });
    cursor += size;
  }
  return ranges;
}

/**
 * Arguments for the pre-render `hyperframes check` of one
 * materialised layer project: JSON envelope, CPU software
 * browser, never a cached verdict (the project was just
 * written by this run).
 *
 * @param projectDir - Materialised layer project folder.
 * @returns CLI arguments after the binary.
 */
export function buildLayerCheckArgs(projectDir: string): string[] {
  return ['check', projectDir, '--json', '--no-browser-gpu', '--no-cache'];
}

/**
 * Options for {@link buildLayerRenderArgs}.
 */
export interface BuildLayerRenderArgsOptions {
  /** Materialised layer project folder. */
  projectDir: string;
  /** Output movie (or spool folder for a PNG sequence). */
  outputPath: string;
  /** Transparent output kind. */
  format: LayerRenderFormat;
  /** Render worker count from {@link resolveLayerWorkers}. */
  workers: number;
  /** Timeline rate; `--fps` takes the rational spelling. */
  rate: Rate;
  /** Frame range to render; absent renders the whole timeline. */
  frameRange?: { startFrame: number; endFrame: number };
  /** HyperFrames extract-cache folder inside the spool. */
  framesCacheDir: string;
  /** Motion blur: `off` disables authored blur; absent keeps it. */
  motionBlur?: 'on' | 'off';
  /** True forces HDR output passthrough. */
  hdr?: boolean;
}

/**
 * Arguments for one layer render: `--strict` always on (lint
 * errors fail the render), CPU software browser, the pinned
 * format (`mov` ProRes 4444 keeps alpha by default; WebM is VP9
 * alpha), and the extract cache pointed into the caller's spool
 * so its bytes count against the spool bound and clean up with
 * it. Frame ranges become exact `--start`/`--end` seconds.
 *
 * @param options - Render shape.
 * @returns CLI arguments after the binary.
 * @throws {CutwrightError} `CR-E6204` for an invalid range.
 */
export function buildLayerRenderArgs(options: BuildLayerRenderArgsOptions): string[] {
  requireWhole(options.workers, 'Layer render worker count', 1);
  const format =
    options.format === 'prores4444'
      ? 'mov'
      : options.format === 'webm-alpha'
        ? 'webm'
        : 'png-sequence';
  const args = [
    'render',
    options.projectDir,
    '--output',
    options.outputPath,
    '--format',
    format,
    '--workers',
    String(options.workers),
    '--fps',
    `${String(options.rate.num)}/${String(options.rate.den)}`,
    '--strict',
    '--no-browser-gpu',
    '--frames-cache-dir',
    options.framesCacheDir,
  ];
  if (options.format === 'prores4444') {
    args.push('--prores-profile', '4444');
  }
  if (options.frameRange !== undefined) {
    requireWhole(options.frameRange.startFrame, 'Frame range start', 0);
    requireWhole(options.frameRange.endFrame, 'Frame range end', 0);
    if (options.frameRange.endFrame <= options.frameRange.startFrame) {
      throw renderFailure(
        INVALID_ARGUMENT_CODE,
        `Frame range must end after it starts; got ${String(options.frameRange.startFrame)} to ${String(options.frameRange.endFrame)}.`,
        { frameRange: options.frameRange },
      );
    }
    args.push(
      '--start',
      frameSecondsText(options.frameRange.startFrame, options.rate),
      '--end',
      frameSecondsText(options.frameRange.endFrame, options.rate),
    );
  }
  if (options.motionBlur === 'off') {
    args.push('--page-motion-blur=off');
  }
  if (options.hdr === true) {
    args.push('--hdr');
  }
  return args;
}

/**
 * Options for {@link buildFrontSnapshotArgs}.
 */
export interface BuildFrontSnapshotArgsOptions {
  /** Materialised layer project folder. */
  projectDir: string;
  /** Keyframe times in seconds, as `--at` values. */
  timesSeconds: readonly string[];
  /** Folder the stills land in (inside the spool). */
  outDir: string;
}

/**
 * Arguments for one front-keyframe `snapshot`: stills at exactly
 * the given keyframe times, kept on disk for the hold expansion.
 * Mirrors the flags the golden-still harness uses.
 *
 * @param options - Project, times, and output folder.
 * @returns CLI arguments after the binary.
 */
export function buildFrontSnapshotArgs(options: BuildFrontSnapshotArgsOptions): string[] {
  return [
    'snapshot',
    options.projectDir,
    '--at',
    options.timesSeconds.join(','),
    '--no-end',
    '--keep',
    '-o',
    options.outDir,
    '--no-browser-gpu',
    '--json',
  ];
}

/**
 * Request for capturing exact-time stills of one HyperFrames project
 * through Cutwright's snapshot wrapper.
 */
export interface SnapshotProjectRequest {
  /** Project folder holding `index.html`. */
  projectDir: string;
  /** Exact capture times in seconds. */
  timesSeconds: readonly number[];
  /** Output folder for the stills; created when missing. */
  outDir: string;
  /** HyperFrames runner seam; defaults to {@link createSystemHyperframesRunner}. */
  runner?: HyperframesRunner | undefined;
  /** Wall-clock timeout in milliseconds; defaults to 300000. */
  timeoutMs?: number | undefined;
  /** Memory cap in megabytes; defaults to 4096. */
  memoryMb?: number | undefined;
  /** Cancellation signal. */
  signal?: AbortSignal | undefined;
}

/**
 * Captures stills of one HyperFrames project at exact times through
 * Cutwright's snapshot wrapper: builds the pinned arguments with
 * {@link buildFrontSnapshotArgs}, runs the pinned CLI with telemetry
 * off on the injected runner (default: the capped system runner), and
 * returns each still keyed by `at-<time>s.png`. Parity and QA tests use
 * this wrapper so still capture never bypasses Cutwright's snapshot
 * contract.
 *
 * @param request - Project, times, output folder, and runner options.
 * @returns Rendered still paths keyed by `at-<time>s.png`.
 * @throws {CutwrightError} `CR-E6201` when the snapshot run fails or a still is missing.
 */
export async function snapshotProjectStills(
  request: SnapshotProjectRequest,
): Promise<Map<string, string>> {
  const runner = request.runner ?? createSystemHyperframesRunner();
  await mkdir(request.outDir, { recursive: true });
  const outcome = await runner(
    hyperframesBinPath(),
    buildFrontSnapshotArgs({
      projectDir: request.projectDir,
      timesSeconds: request.timesSeconds.map((value) => String(value)),
      outDir: request.outDir,
    }),
    {
      cwd: dirname(request.projectDir),
      env: hyperframesChildEnv(),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      timeoutMs: request.timeoutMs ?? SNAPSHOT_WRAPPER_TIMEOUT_MS,
      memoryMb: request.memoryMb ?? SNAPSHOT_WRAPPER_MEMORY_MB,
    },
  );
  if (outcome.exitCode !== 0) {
    const diagnostics = parseHfLines(outcome.stdout).diagnostics;
    throw renderFailure(
      RENDER_FAILED_CODE,
      `HyperFrames snapshot failed for ${request.projectDir}: ${outcomeDetail(outcome, diagnostics)}`,
      {
        projectDir: request.projectDir,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        memoryExceeded: outcome.memoryExceeded,
        stderrTail: [...outcome.stderrTail],
      },
    );
  }
  const entries = await readdir(request.outDir);
  const pngFiles = entries.filter((name) => name.endsWith('.png')).sort();
  const stills = new Map<string, string>();
  for (const [index, time] of request.timesSeconds.entries()) {
    const key = `at-${String(time)}s.png`;
    if (entries.includes(key)) {
      stills.set(key, join(request.outDir, key));
      continue;
    }
    // `snapshot` names files at-<seconds>s.png; a time written with
    // extra zeros is normalised, so fall back to the captured list.
    const fallback = pngFiles[index];
    if (fallback === undefined) {
      throw renderFailure(
        RENDER_FAILED_CODE,
        `HyperFrames snapshot did not write a still for time ${String(time)} in ${request.outDir}.`,
        { projectDir: request.projectDir, time },
      );
    }
    stills.set(key, join(request.outDir, fallback));
  }
  return stills;
}

/**
 * Options for {@link buildFrontEncodeArgs}.
 */
export interface BuildFrontEncodeArgsOptions {
  /** Spool frames folder holding `frame-%06d.png`. */
  framesDir: string;
  /** Encoded layer movie path. */
  outputPath: string;
  /** Transparent output kind the held sequence encodes to. */
  format: LayerRenderFormat;
  /** Timeline rate the frames were held at. */
  rate: Rate;
  /** First held frame number; the sequence starts there. */
  startFrame?: number;
}

/**
 * Arguments encoding the expanded front hold sequence (one PNG
 * per timeline frame in the spool) into the transparent layer
 * movie: ProRes 4444 with alpha, or VP9 WebM with alpha.
 *
 * @param options - Frames folder, output, format, and rate.
 * @returns ffmpeg arguments.
 */
export function buildFrontEncodeArgs(options: BuildFrontEncodeArgsOptions): string[] {
  const inputPattern = join(options.framesDir, 'frame-%06d.png');
  const args = ['-y', '-framerate', `${String(options.rate.num)}/${String(options.rate.den)}`];
  // Held frames are named by absolute frame, so a ranged render
  // tells the image2 demuxer where its sequence starts.
  if (options.startFrame !== undefined && options.startFrame > 0) {
    args.push('-start_number', String(options.startFrame));
  }
  args.push('-i', inputPattern);
  if (options.format === 'webm-alpha') {
    args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '18', '-an');
  } else {
    args.push('-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-an');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * One front snapshot still file name as the CLI writes it:
 * `at-<seconds>s.png`, seconds as the `--at` text we sent.
 *
 * @param fileName - Stills folder entry name.
 * @param rate - Timeline rate the seconds were computed at.
 * @returns The frame the still was captured at, or null.
 */
export function snapshotFrameOf(fileName: string, rate: Rate): number | null {
  const match = /^at-([0-9.]+)s\.png$/u.exec(fileName);
  if (match?.[1] === undefined) {
    return null;
  }
  const seconds = Number.parseFloat(match[1]);
  if (!Number.isFinite(seconds)) {
    return null;
  }
  // The name carries the decimal we sent, so rounding back at
  // the rate lands on the exact keyframe it was captured for.
  return Math.round((seconds * rate.num) / rate.den);
}
