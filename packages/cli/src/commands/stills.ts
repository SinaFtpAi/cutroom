import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  CutwrightError,
  FileLocks,
  finding,
  frameToSeconds,
  rateFromFps,
  secondsToFrame,
  toFrame,
} from '@cutwright/core';
import type { Finding, Rate } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import { readMeasuredTimeline, timelineVideoSpans } from '@cutwright/nodes';

import type { CommandContext, CommandOutcome } from '../render.js';
import { decodeThreadsArgs, resolveFinalGeneration } from '../render.js';
import { locateEditTarget, loadEditWithSegments } from './lint.js';
import { resolveNamedPreset } from './preset.js';

/** Finding code for a path, script or workspace that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a `stills` value that cannot be resolved. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a request the media does not satisfy. */
const INVALID_MEDIA_CODE = 'CR-E3003';
/** Finding code for a malformed command line (the frozen usage code). */
const USAGE_FINDING_CODE = 'CR-E8001';

/** Memory cap for one still extraction, in megabytes. */
const STILL_MEMORY_MB = 512;
/** Finding code for a file that cannot be read or written. */
const FILE_IO_CODE = 'CR-E8004';
/** Frame-number still spelling: `f` followed by whole frames. */
const FRAME_VALUE_PATTERN = /^f(\d+)$/;
/** Seconds still spelling: a plain non-negative decimal. */
const SECONDS_VALUE_PATTERN = /^\d+(?:\.\d+)?$/;

/**
 * One declared segment placed on the declared timeline: its frame
 * span after skips, and its source-time window the skips leave.
 */
export interface DeclaredSegmentSpan {
  /** Segment id. */
  id: string;
  /** Timeline start frame (cumulative durations on its timeline). */
  timelineStartFrame: number;
  /** First timeline frame after the segment, exclusive. */
  timelineEndFrame: number;
  /** Source start frame after the head skip (declared) or measured. */
  sourceStartFrame: number;
  /** Source start seconds after the head skip. */
  sourceStartSeconds: number;
  /** Source end seconds after the tail skip. */
  sourceEndSeconds: number;
}

/**
 * Scales a frame from the timeline rate to the final file's rate:
 * `select eq(n)` counts file frames, so a timeline frame at the
 * preset rate names a different file frame when the encode rate
 * differs (fix round, finding 8).
 *
 * @param timelineFrame - Frame at the timeline rate.
 * @param timelineRate - Rate the timeline frames are counted at.
 * @param fileRate - Rate the final file's frames are counted at.
 * @returns The nearest file frame.
 */
function scaleTimelineFrameToFileFrame(
  timelineFrame: number,
  timelineRate: Rate,
  fileRate: Rate,
): number {
  return Math.round(
    (timelineFrame * fileRate.num * timelineRate.den) / (fileRate.den * timelineRate.num),
  );
}

/**
 * Places the declared segments on the declared timeline in frames:
 * each segment contributes its skip-trimmed span (ceil in, floor out,
 * as the compiler converts), so `cut` and `anchor` stills resolve on
 * the same timeline the compile declared.
 *
 * @param segments - Inline edit segments in source seconds.
 * @param rate - Timeline rate from the preset.
 * @returns The placed spans in edit order.
 */
export function declaredSegmentSpans(
  segments: readonly {
    id: string;
    in: number;
    out: number;
    skip_before_s?: number | undefined;
    skip_after_s?: number | undefined;
  }[],
  rate: Rate,
): DeclaredSegmentSpan[] {
  const spans: DeclaredSegmentSpan[] = [];
  let timelineFrame = 0;
  for (const segment of segments) {
    const skipBeforeFrames =
      segment.skip_before_s === undefined
        ? 0
        : Number(secondsToFrame(segment.skip_before_s, rate, 'nearest'));
    const skipAfterFrames =
      segment.skip_after_s === undefined
        ? 0
        : Number(secondsToFrame(segment.skip_after_s, rate, 'nearest'));
    const startFrame = Number(secondsToFrame(segment.in, rate, 'ceil')) + skipBeforeFrames;
    const endFrame = Number(secondsToFrame(segment.out, rate, 'floor')) - skipAfterFrames;
    const durationFrames = Math.max(0, endFrame - startFrame);
    spans.push({
      id: segment.id,
      timelineStartFrame: timelineFrame,
      timelineEndFrame: timelineFrame + durationFrames,
      sourceStartFrame: startFrame,
      sourceStartSeconds: segment.in + (segment.skip_before_s ?? 0),
      sourceEndSeconds: segment.out - (segment.skip_after_s ?? 0),
    });
    timelineFrame += durationFrames;
  }
  return spans;
}

/**
 * Resolves one `--at` value to frames of the final file.
 *
 * @param value - The value as given: seconds, `f<frame>`, `cut` or `anchor`.
 * @param spans - Timeline spans (measured when a timeline was persisted).
 * @param markers - Edit markers in source seconds.
 * @param timelineRate - Rate the span frames are counted at.
 * @param fileRate - Rate the final file's frames are counted at.
 * @returns The file frames it names, or the finding that stops it.
 */
function resolveAtValue(
  value: string,
  spans: readonly DeclaredSegmentSpan[],
  markers: readonly { name: string; at: number }[],
  timelineRate: Rate,
  fileRate: Rate,
): { ok: true; frames: number[] } | { ok: false; findings: Finding[] } {
  const frameMatch = FRAME_VALUE_PATTERN.exec(value);
  if (frameMatch !== null) {
    // `f<n>` counts file frames directly: that is what the user named
    // and what `select eq(n)` extracts.
    return { ok: true, frames: [Number(frameMatch[1])] };
  }
  if (SECONDS_VALUE_PATTERN.test(value)) {
    return {
      ok: true,
      frames: [Number(secondsToFrame(Number(value), fileRate, 'nearest'))],
    };
  }
  if (value === 'cut') {
    return {
      ok: true,
      frames: spans
        .slice(1)
        .map((span) =>
          scaleTimelineFrameToFileFrame(span.timelineStartFrame, timelineRate, fileRate),
        ),
    };
  }
  if (value === 'anchor') {
    if (markers.length === 0) {
      return {
        ok: false,
        findings: [
          finding(INVALID_VALUE_CODE, {
            message: 'No anchors to capture: the edit declares no markers.',
            hint: 'Add markers to edit.yaml, or capture stills at seconds or frames instead.',
            location: { keyPath: 'markers' },
            data: { value },
          }),
        ],
      };
    }
    const frames: number[] = [];
    for (const marker of markers) {
      const span = spans.find(
        (candidate) =>
          marker.at >= candidate.sourceStartSeconds && marker.at < candidate.sourceEndSeconds,
      );
      if (span === undefined) {
        return {
          ok: false,
          findings: [
            finding(INVALID_VALUE_CODE, {
              message: `Anchor "${marker.name}" at ${String(marker.at)} s sits outside every segment.`,
              hint: 'Move the marker inside a segment in edit.yaml.',
              location: { keyPath: 'markers' },
              data: { value, marker: marker.name },
            }),
          ],
        };
      }
      const markerSourceFrame = Number(secondsToFrame(marker.at, timelineRate, 'nearest'));
      const timelineFrame = span.timelineStartFrame + (markerSourceFrame - span.sourceStartFrame);
      frames.push(scaleTimelineFrameToFileFrame(timelineFrame, timelineRate, fileRate));
    }
    return { ok: true, frames };
  }
  return {
    ok: false,
    findings: [
      finding(INVALID_VALUE_CODE, {
        message: `Cannot resolve still time '${value}'.`,
        hint: 'Use seconds such as 1.5, a frame such as f45, cut, or anchor.',
        data: { value },
      }),
    ],
  };
}

/**
 * Runs `cutwright stills [path] --at <time|frame|cut|anchor>...`:
 * captures one PNG per resolved frame from the rendered final (the
 * published generation resolved once) into `renders/stills/`,
 * atomically. This
 * function runs long on purpose: edit loading, measured-timeline
 * resolution, probing and the locked extraction loop share one flow
 * of findings, so splitting them would thread the same state
 * through every helper.
 *
 * @param args - Target path and `--at` values.
 * @param context - Run context.
 * @returns The outcome: the captured stills, or the findings.
 */
export async function stillsCommand(
  args: { path?: string; at?: readonly string[] },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'stills';
  const targetPath = resolve(context.cwd, args.path ?? '.');
  if (!existsSync(targetPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Stills path ${targetPath} does not exist.`,
          hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  const located = locateEditTarget(targetPath, 'capture stills from');
  if (!located.ok) {
    return { command, findings: located.findings };
  }
  const { editDir } = located;
  if ((args.at ?? []).length === 0) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: 'No still time given.',
          hint: 'Pass at least one --at value: seconds, a frame such as f45, cut, or anchor.',
          data: {},
        }),
      ],
    };
  }
  // The published generation is resolved exactly once, here: the
  // video and its measured timeline come from the same generation a
  // concurrent run may publish next, never a mix of two runs.
  const generation = await resolveFinalGeneration(editDir);
  const finalPath = generation.finalPath;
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

  const loadedEdit = loadEditWithSegments(join(editDir, 'edit.yaml'), context.env);
  if (!loadedEdit.ok) {
    return { command, findings: loadedEdit.findings };
  }
  const { edit } = loadedEdit;
  const resolution = resolveNamedPreset(edit.preset, {
    startDir: editDir,
    cwd: context.cwd,
    repoRoot: context.repoRoot,
    env: context.env,
    ...(context.workspaceDir !== undefined ? { workspaceDir: context.workspaceDir } : {}),
    ...(edit.overrides !== undefined ? { overrides: edit.overrides } : {}),
  });
  if (!resolution.ok) {
    return { command, findings: resolution.findings };
  }
  const rate: Rate = rateFromFps(resolution.resolved.value.format?.fps ?? 30);

  const segments = Array.isArray(edit.segments) ? edit.segments : [];
  let spans = declaredSegmentSpans(segments, rate);
  let timelineRate: Rate = rate;
  // Measured edges supersede declared spans (finding 8): the run
  // persists the cut-plan timeline at edit/timeline.json, and the
  // final was built from those edges, so cut and anchor stills must
  // resolve there. A corrupt persisted timeline refuses loudly.
  const measuredTimelinePath = generation.timelinePath ?? join(editDir, 'edit', 'timeline.json');
  const hasMeasuredTimeline = existsSync(measuredTimelinePath);
  // Cut and anchor stills resolve on measured edges (fix round,
  // finding 15): the final was built from the cut-plan timeline, so
  // declared spans can be off by the handle amounts and would
  // silently capture the wrong frames. Refuse those two spellings
  // until a full run persists the measured timeline beside the
  // final; seconds and frame stills name the final directly and
  // need no timeline.
  const needsMeasuredTimeline = (args.at ?? []).some(
    (value) => value === 'cut' || value === 'anchor',
  );
  if (needsMeasuredTimeline && !hasMeasuredTimeline) {
    return {
      command,
      findings: [
        finding(INVALID_MEDIA_CODE, {
          message: `No measured timeline found at ${measuredTimelinePath}.`,
          hint: `Run cutwright run ${editDir} first so the measured timeline sits beside the final, then capture cut and anchor stills again.`,
          location: { file: measuredTimelinePath },
          data: { path: measuredTimelinePath, reason: 'missing-measured-timeline' },
        }),
      ],
    };
  }
  if (hasMeasuredTimeline) {
    try {
      const measuredTimeline = await readMeasuredTimeline(measuredTimelinePath);
      timelineRate = measuredTimeline.rate;
      spans = timelineVideoSpans(measuredTimeline)
        .filter(
          (span) =>
            span.name !== undefined &&
            span.name !== '' &&
            span.sourceStartFrame !== undefined &&
            span.sourceEndFrame !== undefined,
        )
        .map((span) => ({
          id: span.name ?? '',
          timelineStartFrame: span.timelineStartFrame,
          timelineEndFrame: span.timelineEndFrame,
          sourceStartFrame: span.sourceStartFrame ?? 0,
          sourceStartSeconds: frameToSeconds(
            toFrame(span.sourceStartFrame ?? 0),
            measuredTimeline.rate,
          ),
          sourceEndSeconds: frameToSeconds(
            toFrame(span.sourceEndFrame ?? 0),
            measuredTimeline.rate,
          ),
        }));
    } catch (error) {
      if (error instanceof CutwrightError) {
        return { command, findings: [error.finding] };
      }
      throw error;
    }
  }

  const probe = await probeMedia(finalPath, {
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  // Probe findings surface instead of a silent fallback rate (fix
  // round, finding 12): a corrupt final whose frame rate cannot be
  // read would otherwise mistime every seconds and timeline still.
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
  const fileRate: Rate = probe.frameRate;
  const markers = edit.markers ?? [];
  const resolvedFrames = new Set<number>();
  const findings: Finding[] = [];
  for (const value of args.at ?? []) {
    const resolved = resolveAtValue(value, spans, markers, timelineRate, fileRate);
    if (!resolved.ok) {
      findings.push(...resolved.findings);
    } else {
      for (const frame of resolved.frames) {
        resolvedFrames.add(frame);
      }
    }
  }
  if (findings.length > 0) {
    return { command, findings };
  }

  const totalFrames = Number(probe.durationFrames);
  const outOfRange = [...resolvedFrames].filter((frame) => frame < 0 || frame >= totalFrames);
  if (outOfRange.length > 0) {
    return {
      command,
      findings: outOfRange.map((frame) =>
        finding(INVALID_MEDIA_CODE, {
          message: `Still frame ${String(frame)} is outside the final (${String(totalFrames)} frames).`,
          hint: 'Capture stills between frame 0 and the last frame of the final.',
          location: { file: finalPath, frame: toFrame(Math.max(0, frame)) },
          data: { frame, totalFrames },
        }),
      ),
    };
  }

  const stillsDir = join(editDir, 'renders', 'stills');
  try {
    await mkdir(stillsDir, { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      command,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Could not create the stills folder ${stillsDir}: ${detail}`,
          hint: 'Check the renders folder is writable and has enough free space, then run again.',
          location: { file: stillsDir },
          data: { path: stillsDir },
        }),
      ],
    };
  }
  // Extracting frames decodes the final (constitution C9): hold the
  // machine-wide heavy lock for the loop, executor-style.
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
  const stills: { frame: number; path: string }[] = [];
  const sortedFrames = [...resolvedFrames].sort((left, right) => left - right);
  try {
    for (const frame of sortedFrames) {
      const outputPath = join(stillsDir, `still-${String(frame)}.png`);
      const tempPath = `${outputPath}.tmp.png`;
      try {
        await run(
          'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            ...decodeThreadsArgs(probe.width, probe.height),
            '-i',
            finalPath,
            '-vf',
            `select='eq(n\\,${String(frame)})'`,
            '-fps_mode',
            'vfr',
            '-frames:v',
            '1',
            tempPath,
          ],
          {
            memoryMb: STILL_MEMORY_MB,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          },
        );
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          return { command, findings: [error.finding] };
        }
        const detail = error instanceof Error ? error.message : String(error);
        return {
          command,
          findings: [
            finding(FILE_IO_CODE, {
              message: `Could not capture the still at frame ${String(frame)} to ${outputPath}: ${detail}`,
              hint: 'Check the renders folder is writable and has enough free space, then run again.',
              location: { file: outputPath },
              data: { path: outputPath },
            }),
          ],
        };
      }
      stills.push({ frame, path: outputPath });
    }
  } finally {
    await heavyHandle.release().catch(() => undefined);
  }

  return {
    command,
    result: { final: finalPath, stills },
    findings: [],
    humanLines: [
      `Captured ${String(stills.length)} still(s) in ${stillsDir}.`,
      ...stills.map((still) => `frame ${String(still.frame)}: ${still.path}`),
    ],
  };
}
