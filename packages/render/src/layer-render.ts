import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { probeMedia, run as runMediaProcess } from '@cutwright/media';

import {
  BoundedSpool,
  SPOOL_MAX_BYTES,
  cleanupDirectories,
  measureDirectoryBytes,
  renderCacheDirs,
} from './cleanup.js';
import type { CleanupReport } from './cleanup.js';
import { holdRunsForKeyframes } from './keyframes.js';
import {
  buildFrontEncodeArgs,
  buildFrontSnapshotArgs,
  buildLayerCheckArgs,
  buildLayerRenderArgs,
  resolveLayerWorkers,
  snapshotFrameOf,
} from './layer-args.js';
import { hyperframesBinPath, hyperframesChildEnv, parseHfLines } from './layer-runner.js';
import {
  CHECK_FAILED_CODE,
  FRAME_COUNT_CODE,
  INVALID_ARGUMENT_CODE,
  RENDER_FAILED_CODE,
  SNAPSHOT_TIMES_PER_CALL,
  frameSecondsText,
  outcomeDetail,
  renderFailure,
  requireWhole,
  spoolExceededFailure,
} from './layer-support.js';
import type {
  HfDiagnosticLine,
  HfResultLine,
  HyperframesRunOutcome,
  LayerRenderRequest,
  LayerRenderResult,
} from './layer-types.js';

/**
 * Bounded tail lines of captured stdout (at most 20 lines, each
 * sliced to 1000 characters): a check report rides on stdout, so
 * its tail is the failure detail a finding must carry, but an
 * unbounded copy would bloat every error record.
 *
 * @param stdout - Captured child stdout.
 * @returns The last stdout lines, oldest first.
 */
function boundedStdoutTail(stdout: string): string[] {
  const lines = stdout
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line).slice(0, 1000));
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.slice(-20);
}

/**
 * Extracts issue messages from a `hyperframes check --json`
 * report on stdout: the envelope groups findings by pass, with
 * each section (and a top-level list) carrying `message` fields.
 * Bounded to 20 messages of 500 characters, because the result
 * rides in a finding record. Non-JSON stdout yields no issues
 * and the caller falls back to the stdout tail.
 *
 * @param stdout - Captured check stdout.
 * @returns Issue messages in report order.
 */
function checkIssueMessages(stdout: string): string[] {
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf('{');
  const jsonEnd = trimmed.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    return [];
  }
  let report: unknown;
  try {
    report = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as unknown;
  } catch {
    return [];
  }
  if (typeof report !== 'object' || report === null || Array.isArray(report)) {
    return [];
  }
  const messages: string[] = [];
  /**
   * Collects the `message` of each finding entry, when present.
   *
   * @param entries - Finding entries of one section.
   */
  const collect = (entries: readonly unknown[]): void => {
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        continue;
      }
      const message = (entry as Record<string, unknown>).message;
      if (typeof message === 'string' && message !== '') {
        messages.push(message.slice(0, 500));
      }
    }
  };
  const record = report as Record<string, unknown>;
  if (Array.isArray(record.findings)) {
    collect(record.findings);
  }
  for (const section of Object.values(record)) {
    if (
      typeof section === 'object' &&
      section !== null &&
      !Array.isArray(section) &&
      Array.isArray((section as Record<string, unknown>).findings)
    ) {
      collect((section as Record<string, unknown>).findings as readonly unknown[]);
    }
  }
  return messages.slice(0, 20);
}

/**
 * Runs `hyperframes check` on the project; any failure stops
 * the render before it starts (task P5.09: check runs on every
 * generated layer composition before it renders).
 *
 * @param request - Render request.
 * @param executable - Pinned CLI path.
 * @param cwd - Working folder for the child.
 * @param env - Child environment.
 */
async function checkLayerProject(
  request: LayerRenderRequest,
  executable: string,
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  const outcome = await request.runner(executable, buildLayerCheckArgs(request.projectDir), {
    cwd,
    env,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    timeoutMs: request.timeoutMs ?? 600_000,
    memoryMb: request.memoryMb ?? 2048,
  });
  if (outcome.exitCode !== 0) {
    const parsed = parseHfLines(outcome.stdout);
    // Check reports on stdout (the JSON envelope), not stderr:
    // surface its issues and a bounded stdout tail, or the
    // finding degrades to "no diagnostic" and loses the lint.
    const checkIssues = checkIssueMessages(outcome.stdout);
    const stdoutTail = boundedStdoutTail(outcome.stdout);
    const detail =
      checkIssues[0] ??
      stdoutTail[stdoutTail.length - 1] ??
      outcomeDetail(outcome, parsed.diagnostics);
    throw renderFailure(
      CHECK_FAILED_CODE,
      `HyperFrames check failed for the ${request.layer} layer before rendering: ${detail}`,
      {
        layer: request.layer,
        projectDir: request.projectDir,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        memoryExceeded: outcome.memoryExceeded,
        checkIssues,
        stdoutTail,
        stderrTail: [...outcome.stderrTail],
      },
    );
  }
}

/**
 * Renders only the front keyframes and holds them: captures one
 * still per keyframe through `snapshot`, expands the holds into
 * the bounded spool (one PNG per range frame), and encodes the
 * held sequence to the transparent layer movie. Returns the
 * spool so the caller reads its peak before cleanup.
 *
 * @param request - Render request.
 * @param executable - Pinned CLI path.
 * @param env - Child environment.
 * @param range - Absolute frame range being rendered.
 * @param keyframes - Absolute keyframe frames to capture: those
 *   inside the range plus the governing keyframe at or before its
 *   start, whose hold the range opens inside.
 * @returns The spool the held frames passed through.
 */
async function renderFrontKeyframes(
  request: LayerRenderRequest,
  executable: string,
  env: Record<string, string>,
  range: { startFrame: number; endFrame: number },
  keyframes: readonly number[],
): Promise<BoundedSpool> {
  const { rate } = request;
  const spoolMaxBytes = request.spoolMaxBytes ?? SPOOL_MAX_BYTES;
  const stillsDir = join(request.spoolDir, 'stills');
  await mkdir(stillsDir, { recursive: true });
  // Capture in chunks so a long caption track never builds one
  // argv past the operating-system argument limit.
  for (let offset = 0; offset < keyframes.length; offset += SNAPSHOT_TIMES_PER_CALL) {
    const chunk = keyframes.slice(offset, offset + SNAPSHOT_TIMES_PER_CALL);
    const outcome = await request.runner(
      executable,
      buildFrontSnapshotArgs({
        projectDir: request.projectDir,
        timesSeconds: chunk.map((frame) => frameSecondsText(frame, rate)),
        outDir: stillsDir,
      }),
      {
        cwd: request.projectDir,
        env,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        timeoutMs: request.timeoutMs ?? 600_000,
        memoryMb: request.memoryMb ?? 2048,
      },
    );
    if (outcome.exitCode !== 0) {
      const parsed = parseHfLines(outcome.stdout);
      throw renderFailure(
        RENDER_FAILED_CODE,
        `HyperFrames snapshot failed for the front layer keyframes: ${outcomeDetail(outcome, parsed.diagnostics)}`,
        {
          layer: request.layer,
          stage: 'front-keyframes',
          exitCode: outcome.exitCode,
          stderrTail: [...outcome.stderrTail],
        },
      );
    }
    // The stills stay on disk while the held frames expand below
    // them, so they count against the same spool cap: refuse
    // here, per chunk, before the pile passes the bound.
    const stillsBytes = await measureDirectoryBytes(stillsDir, request.signal);
    if (stillsBytes > spoolMaxBytes) {
      throw spoolExceededFailure(
        request.layer,
        request.spoolDir,
        stillsBytes,
        spoolMaxBytes,
        'front-keyframes',
      );
    }
  }
  // Held frames share the cap with the stills held beside them:
  // the spool refuses pushes past what the stills leave room for.
  const capturedStillsBytes = await measureDirectoryBytes(stillsDir, request.signal);
  if (capturedStillsBytes >= spoolMaxBytes) {
    throw spoolExceededFailure(
      request.layer,
      request.spoolDir,
      capturedStillsBytes,
      spoolMaxBytes,
      'front-keyframes',
    );
  }
  const spool = new BoundedSpool(request.spoolDir, spoolMaxBytes - capturedStillsBytes);
  const stillByFrame = new Map<number, string>();
  for (const entry of await readdir(stillsDir)) {
    const frame = snapshotFrameOf(entry, rate);
    if (frame !== null) {
      stillByFrame.set(frame, join(stillsDir, entry));
    }
  }
  const runs = holdRunsForKeyframes(keyframes, range.endFrame).filter(
    (run) => run.endFrame > range.startFrame,
  );
  for (const run of runs) {
    const stillPath = stillByFrame.get(run.keyframeFrame);
    if (stillPath === undefined) {
      throw renderFailure(
        RENDER_FAILED_CODE,
        `HyperFrames snapshot did not capture front keyframe ${String(run.keyframeFrame)}.`,
        { layer: request.layer, stage: 'front-keyframes', keyframeFrame: run.keyframeFrame },
      );
    }
    const still = await readFile(stillPath);
    for (let frame = Math.max(run.startFrame, range.startFrame); frame < run.endFrame; frame += 1) {
      await spool.push(`frames/frame-${String(frame).padStart(6, '0')}.png`, still);
    }
  }
  if (request.format === undefined || request.format !== 'png-sequence') {
    const framesDir = join(request.spoolDir, 'frames');
    await runMediaProcess(
      'ffmpeg',
      buildFrontEncodeArgs({
        framesDir,
        outputPath: request.outputPath,
        format: request.format ?? 'prores4444',
        rate,
        startFrame: range.startFrame,
      }),
      {
        memoryMb: request.memoryMb ?? 2048,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      },
    );
  }
  return spool;
}

/**
 * Poll interval for the ordinary-render spool watch, in
 * milliseconds: short enough to stop a runaway extract cache
 * near the cap, long enough that measuring stays cheap.
 */
const SPOOL_POLL_MS = 50;

/**
 * Options for {@link runRenderWithSpoolBound}.
 */
interface SpoolBoundRunOptions {
  /** Render request (layer, signal, runner seam). */
  request: LayerRenderRequest;
  /** Pinned CLI path. */
  executable: string;
  /** CLI arguments after the binary. */
  args: readonly string[];
  /** Working folder for the child. */
  cwd: string;
  /** Child environment. */
  env: Record<string, string>;
  /** Per-invocation wall-clock timeout in milliseconds. */
  timeoutMs: number;
  /** Memory cap per invocation in megabytes. */
  memoryMb: number;
  /** Spool folder measured while the child runs. */
  spoolDir: string;
  /** Byte cap refusing a spool past it. */
  maxBytes: number;
  /**
   * Receives every spool measurement so the caller keeps the
   * high-water mark (poll readings and the final measure).
   */
  noteSpoolBytes: (bytes: number) => void;
}

/**
 * Runs one ordinary render invocation while its spool stays
 * inside the byte cap: polls the spool folder during the run
 * and aborts the child past the cap, then measures once more
 * after the run (a fast runner can finish between polls). Past
 * the cap it throws `CR-E6203` instead of returning the outcome,
 * because a spool pile over the bound is the failure the caller
 * must see, whichever way the child then exits. The caller's
 * own abort signal forwards onto the child unchanged.
 *
 * @param options - Invocation and spool bound.
 * @returns The child outcome, when the spool stayed inside.
 * @throws {CutwrightError} `CR-E6203` past the spool cap.
 */
async function runRenderWithSpoolBound(
  options: SpoolBoundRunOptions,
): Promise<HyperframesRunOutcome> {
  const { request } = options;
  const controller = new AbortController();
  /**
   * Forwards the caller's abort reason onto the child signal.
   */
  const forwardAbort = (): void => {
    controller.abort(request.signal?.reason);
  };
  if (request.signal !== undefined) {
    if (request.signal.aborted) {
      controller.abort(request.signal.reason);
    } else {
      request.signal.addEventListener('abort', forwardAbort, { once: true });
    }
  }
  let exceededBytes: number | null = null;
  /**
   * Reads the poll-recorded overflow bytes, when a poll aborted
   * the child. A function call so the post-run read sees the
   * closure-written value, not the initial null.
   *
   * @returns Overflow bytes from a poll, or null.
   */
  const readExceededBytes = (): number | null => exceededBytes;
  let measuring = false;
  const poll = (): void => {
    if (measuring || exceededBytes !== null) {
      return;
    }
    measuring = true;
    measureDirectoryBytes(options.spoolDir)
      .then((bytes) => {
        options.noteSpoolBytes(bytes);
        if (bytes > options.maxBytes) {
          exceededBytes = bytes;
          controller.abort(
            new Error(
              `Render spool limit exceeded: holding ${String(bytes)} bytes over the ${String(options.maxBytes)} byte cap.`,
            ),
          );
        }
      })
      .catch(() => {
        // A measure racing the child's own writes or the caller
        // abort reads as no reading; the next poll retries.
      })
      .finally(() => {
        measuring = false;
      });
  };
  const timer = setInterval(poll, SPOOL_POLL_MS);
  try {
    const outcome = await request.runner(options.executable, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: controller.signal,
      timeoutMs: options.timeoutMs,
      memoryMb: options.memoryMb,
    });
    const finalBytes = await measureDirectoryBytes(options.spoolDir).catch(
      () => readExceededBytes() ?? 0,
    );
    options.noteSpoolBytes(finalBytes);
    const observedExceeded =
      readExceededBytes() ?? (finalBytes > options.maxBytes ? finalBytes : null);
    if (observedExceeded !== null) {
      throw spoolExceededFailure(
        request.layer,
        options.spoolDir,
        observedExceeded,
        options.maxBytes,
        'render',
      );
    }
    return outcome;
  } finally {
    clearInterval(timer);
    request.signal?.removeEventListener('abort', forwardAbort);
  }
}

/**
 * Verifies a PNG-sequence output folder holds exactly the
 * expected PNG frames, throwing the registered frame-count code
 * on any mismatch (a render that disagrees must never stamp an
 * asset, and a sequence is counted, never assumed complete).
 *
 * @param request - Render request.
 * @param framesDir - Folder holding the output PNGs.
 * @param expectedFrames - Frames the range holds.
 * @returns The counted PNG frames.
 */
async function assertPngFrameCount(
  request: LayerRenderRequest,
  framesDir: string,
  expectedFrames: number,
): Promise<number> {
  let actualFrames = 0;
  try {
    const entries = await readdir(framesDir);
    actualFrames = entries.filter((entry) => /\.png$/iu.test(entry)).length;
  } catch {
    actualFrames = 0;
  }
  if (actualFrames !== expectedFrames) {
    throw renderFailure(
      FRAME_COUNT_CODE,
      `Rendered ${request.layer} layer PNG frame count mismatch: expected ${String(expectedFrames)} frames, got ${String(actualFrames)}.`,
      {
        layer: request.layer,
        outputPath: framesDir,
        expectedFrameCount: expectedFrames,
        actualFrameCount: actualFrames,
      },
    );
  }
  return actualFrames;
}

/**
 * Verifies one finished movie holds the expected frames and
 * codec shape, throwing the registered frame-count code on any
 * mismatch (a render that disagrees must never stamp an asset).
 *
 * @param request - Render request.
 * @param expectedFrames - Frames the range holds.
 */
async function assertLayerOutput(
  request: LayerRenderRequest,
  expectedFrames: number,
): Promise<number> {
  const probe = await probeMedia(request.outputPath, {
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const actualFrames = Number(probe.durationFrames);
  if (probe.video === null || actualFrames !== expectedFrames) {
    throw renderFailure(
      FRAME_COUNT_CODE,
      `Rendered ${request.layer} layer frame count mismatch: expected ${String(expectedFrames)} frames, got ${String(actualFrames)}.`,
      {
        layer: request.layer,
        outputPath: request.outputPath,
        expectedFrameCount: expectedFrames,
        actualFrameCount: actualFrames,
      },
    );
  }
  return actualFrames;
}

/**
 * Checks and renders one layer end to end (task P5.09): the
 * pre-render check, the strict CPU render across the sized
 * workers, the front-keyframe optimisation when keyframes are
 * supplied and save real frames, spool accounting against the
 * 2 GB bound, output verification, and per-layer cache cleanup
 * (which runs on failure too, and reports rather than throws).
 *
 * @param request - Render request with its runner seam.
 * @returns The run record (output, workers, spool peak, cleanup,
 *   and parsed `@hf-` lines).
 * @throws {CutwrightError} `CR-E6202` check failure; `CR-E6201`
 *   render failure; `CR-E6203` spool overflow; `CR-E6204`
 *   invalid argument; `CR-E3101` output frame mismatch.
 */
export async function renderLayer(request: LayerRenderRequest): Promise<LayerRenderResult> {
  requireWhole(request.totalFrames, 'Layer render frame count', 1);
  const range = request.frameRange ?? { startFrame: 0, endFrame: request.totalFrames };
  requireWhole(range.startFrame, 'Frame range start', 0);
  requireWhole(range.endFrame, 'Frame range end', 0);
  if (range.endFrame <= range.startFrame || range.endFrame > request.totalFrames) {
    throw renderFailure(
      INVALID_ARGUMENT_CODE,
      `Frame range ${String(range.startFrame)} to ${String(range.endFrame)} lies outside the ${String(request.totalFrames)} frame timeline.`,
      { frameRange: range, totalFrames: request.totalFrames },
    );
  }
  const expectedFrames = range.endFrame - range.startFrame;
  const format = request.format ?? 'prores4444';
  const workers = resolveLayerWorkers(expectedFrames, request.workers);
  const executable = hyperframesBinPath();
  const env = hyperframesChildEnv();
  const cwd = dirname(request.projectDir);
  const cacheDirs = renderCacheDirs({ spoolDir: request.spoolDir, projectDir: request.projectDir });
  let spoolPeakBytes = 0;
  let framesRendered = 0;
  let keyframeCount: number | undefined;
  let hfResults: HfResultLine[] = [];
  let hfDiagnostics: HfDiagnosticLine[] = [];
  // Cleanup report bridge: the finally pass below fills this
  // local (never module state, so parallel renders cannot race).
  let cleanupReport: CleanupReport = { results: [], totalBytesBefore: 0, totalRemovedBytes: 0 };
  try {
    await checkLayerProject(request, executable, cwd, env);
    // A range that starts mid-hold is the normal case: the frames
    // before the first in-range keyframe display the governing
    // keyframe at or before the range start, so that keyframe is
    // captured too (outside the range) and its hold run clipped
    // to the range, instead of dropping those frames entirely.
    const sortedFrontKeyframes =
      request.layer === 'front' && request.frontKeyframes !== undefined
        ? [...request.frontKeyframes].sort((left, right) => left - right)
        : undefined;
    let governingKeyframe: number | undefined;
    if (sortedFrontKeyframes !== undefined) {
      for (const frame of sortedFrontKeyframes) {
        if (frame < range.startFrame) {
          governingKeyframe = frame;
        }
      }
    }
    const frontKeyframes =
      sortedFrontKeyframes === undefined
        ? undefined
        : [
            ...(governingKeyframe === undefined ? [] : [governingKeyframe]),
            ...sortedFrontKeyframes.filter(
              (frame) => frame >= range.startFrame && frame < range.endFrame,
            ),
          ];
    // The front path reproduces a frame only from a keyframe at
    // or before it, so it may run solely when the first captured
    // keyframe sits at or before the range start (the governing
    // keyframe, or one exactly at the start): otherwise the
    // frames before the first keyframe would drop silently, and
    // the ordinary render below covers them instead.
    if (
      frontKeyframes !== undefined &&
      frontKeyframes.length > 0 &&
      (frontKeyframes[0] ?? Number.POSITIVE_INFINITY) <= range.startFrame &&
      frontKeyframes.length * 2 < expectedFrames
    ) {
      keyframeCount = frontKeyframes.length;
      const spool = await renderFrontKeyframes(request, executable, env, range, frontKeyframes);
      // The captured stills are held beside the expanded frames
      // for the whole expansion, so the peak counts both piles.
      spoolPeakBytes =
        spool.peakBytes +
        (await measureDirectoryBytes(join(request.spoolDir, 'stills'), request.signal));
      if (format !== 'png-sequence') {
        framesRendered = await assertLayerOutput(request, expectedFrames);
        await spool.clear();
      } else {
        // For a PNG sequence the spool frames are the output:
        // count them, then leave them in place for the caller.
        framesRendered = await assertPngFrameCount(
          request,
          join(request.spoolDir, 'frames'),
          expectedFrames,
        );
      }
    } else if (format === 'png-sequence') {
      const framesCacheDir = join(request.spoolDir, 'hf-extract-cache');
      await mkdir(framesCacheDir, { recursive: true });
      const outcome = await runRenderWithSpoolBound({
        request,
        executable,
        args: buildLayerRenderArgs({
          projectDir: request.projectDir,
          outputPath: request.outputPath,
          format,
          workers,
          rate: request.rate,
          ...(range.startFrame === 0 && range.endFrame === request.totalFrames
            ? {}
            : { frameRange: range }),
          framesCacheDir,
          ...(request.motionBlur === undefined ? {} : { motionBlur: request.motionBlur }),
          ...(request.hdr === undefined ? {} : { hdr: request.hdr }),
        }),
        cwd,
        env,
        timeoutMs: request.timeoutMs ?? 3_600_000,
        memoryMb: request.memoryMb ?? 2048,
        spoolDir: request.spoolDir,
        maxBytes: request.spoolMaxBytes ?? SPOOL_MAX_BYTES,
        noteSpoolBytes: (bytes) => {
          spoolPeakBytes = Math.max(spoolPeakBytes, bytes);
        },
      });
      const parsed = parseHfLines(outcome.stdout);
      hfResults = parsed.results;
      hfDiagnostics = parsed.diagnostics;
      if (outcome.exitCode !== 0) {
        throw renderFailure(
          RENDER_FAILED_CODE,
          `HyperFrames render failed for the ${request.layer} layer: ${outcomeDetail(outcome, parsed.diagnostics)}`,
          {
            layer: request.layer,
            exitCode: outcome.exitCode,
            diagnosticCode: parsed.diagnostics[parsed.diagnostics.length - 1]?.code ?? null,
            stderrTail: [...outcome.stderrTail],
          },
        );
      }
      framesRendered = await assertPngFrameCount(request, request.outputPath, expectedFrames);
    } else {
      const framesCacheDir = join(request.spoolDir, 'hf-extract-cache');
      await mkdir(framesCacheDir, { recursive: true });
      const outcome = await runRenderWithSpoolBound({
        request,
        executable,
        args: buildLayerRenderArgs({
          projectDir: request.projectDir,
          outputPath: request.outputPath,
          format,
          workers,
          rate: request.rate,
          ...(range.startFrame === 0 && range.endFrame === request.totalFrames
            ? {}
            : { frameRange: range }),
          framesCacheDir,
          ...(request.motionBlur === undefined ? {} : { motionBlur: request.motionBlur }),
          ...(request.hdr === undefined ? {} : { hdr: request.hdr }),
        }),
        cwd,
        env,
        timeoutMs: request.timeoutMs ?? 3_600_000,
        memoryMb: request.memoryMb ?? 2048,
        spoolDir: request.spoolDir,
        maxBytes: request.spoolMaxBytes ?? SPOOL_MAX_BYTES,
        noteSpoolBytes: (bytes) => {
          spoolPeakBytes = Math.max(spoolPeakBytes, bytes);
        },
      });
      const parsed = parseHfLines(outcome.stdout);
      hfResults = parsed.results;
      hfDiagnostics = parsed.diagnostics;
      if (outcome.exitCode !== 0) {
        throw renderFailure(
          RENDER_FAILED_CODE,
          `HyperFrames render failed for the ${request.layer} layer: ${outcomeDetail(outcome, parsed.diagnostics)}`,
          {
            layer: request.layer,
            exitCode: outcome.exitCode,
            diagnosticCode: parsed.diagnostics[parsed.diagnostics.length - 1]?.code ?? null,
            stderrTail: [...outcome.stderrTail],
          },
        );
      }
      framesRendered = await assertLayerOutput(request, expectedFrames);
    }
  } finally {
    // Per-layer cache cleanup is part of the render contract
    // (task P5.09 part c): it runs on failure too, and its
    // report travels with the result instead of masking the
    // render outcome. The caller turns failures into warnings.
    cleanupReport = await cleanupDirectories(cacheDirs, request.signal).catch(
      () => ({ results: [], totalBytesBefore: 0, totalRemovedBytes: 0 }) satisfies CleanupReport,
    );
  }
  const cleanup = cleanupReport;
  return {
    outputPath: request.outputPath,
    layer: request.layer,
    format,
    workers,
    framesRendered,
    ...(keyframeCount === undefined ? {} : { keyframeCount }),
    spoolDir: request.spoolDir,
    spoolPeakBytes,
    cleanup,
    hfResults,
    hfDiagnostics,
  };
}
