import { existsSync, statSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { finding, frameToSeconds, rateFromFps, secondsToFrame, toFrame } from '@cutroom/core';
import type { Finding, Rate } from '@cutroom/core';
import { probeMedia, run } from '@cutroom/media';

import type { CommandContext, CommandOutcome } from '../render.js';
import { loadEditWithSegments } from './lint.js';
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
/** Frame-number still spelling: `f` followed by whole frames. */
const FRAME_VALUE_PATTERN = /^f(\d+)$/;
/** Seconds still spelling: a plain non-negative decimal. */
const SECONDS_VALUE_PATTERN = /^\d+(?:\.\d+)?$/;

/**
 * One declared segment placed on the declared timeline: its frame
 * span after skips, and its source-time window the skips leave.
 */
interface DeclaredSegmentSpan {
  /** Segment id. */
  id: string;
  /** Timeline start frame (cumulative declared durations). */
  timelineStartFrame: number;
  /** Source start seconds after the head skip. */
  sourceStartSeconds: number;
  /** Source end seconds after the tail skip. */
  sourceEndSeconds: number;
}

/**
 * Locates the edit folder a stills target names (the edit folder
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
          message: `Cannot capture stills from ${basename(targetPath)}: it is not an edit.yaml.`,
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
 * Places the declared segments on the declared timeline in frames:
 * each segment contributes its skip-trimmed span (ceil in, floor out,
 * as the compiler converts), so `cut` and `anchor` stills resolve on
 * the same timeline the compile declared.
 *
 * @param segments - Inline edit segments in source seconds.
 * @param rate - Timeline rate from the preset.
 * @returns The placed spans in edit order.
 */
function declaredSegmentSpans(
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
      sourceStartSeconds: segment.in + (segment.skip_before_s ?? 0),
      sourceEndSeconds: segment.out - (segment.skip_after_s ?? 0),
    });
    timelineFrame += durationFrames;
  }
  return spans;
}

/**
 * Resolves one `--at` value to timeline frames.
 *
 * @param value - The value as given: seconds, `f<frame>`, `cut` or `anchor`.
 * @param spans - Declared timeline spans.
 * @param markers - Edit markers in source seconds.
 * @param rate - Timeline rate.
 * @returns The frames it names, or the finding that stops it.
 */
function resolveAtValue(
  value: string,
  spans: readonly DeclaredSegmentSpan[],
  markers: readonly { name: string; at: number }[],
  rate: Rate,
): { ok: true; frames: number[] } | { ok: false; findings: Finding[] } {
  const frameMatch = FRAME_VALUE_PATTERN.exec(value);
  if (frameMatch !== null) {
    return { ok: true, frames: [Number(frameMatch[1])] };
  }
  if (SECONDS_VALUE_PATTERN.test(value)) {
    return {
      ok: true,
      frames: [Number(secondsToFrame(Number(value), rate, 'nearest'))],
    };
  }
  if (value === 'cut') {
    return { ok: true, frames: spans.slice(1).map((span) => span.timelineStartFrame) };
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
      const timelineSeconds =
        frameToSeconds(toFrame(span.timelineStartFrame), rate) +
        (marker.at - span.sourceStartSeconds);
      frames.push(Number(secondsToFrame(timelineSeconds, rate, 'nearest')));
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
 * Runs `cutroom stills [path] --at <time|frame|cut|anchor>...`:
 * captures one PNG per resolved frame from the rendered final
 * (`renders/final.mp4`) into `renders/stills/`, atomically.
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
  const located = locateEditDir(targetPath);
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
  const spans = declaredSegmentSpans(segments, rate);
  const markers = edit.markers ?? [];
  const resolvedFrames = new Set<number>();
  const findings: Finding[] = [];
  for (const value of args.at ?? []) {
    const resolved = resolveAtValue(value, spans, markers, rate);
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

  const probe = await probeMedia(finalPath, {
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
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
  await mkdir(stillsDir, { recursive: true });
  const stills: { frame: number; path: string }[] = [];
  const sortedFrames = [...resolvedFrames].sort((left, right) => left - right);
  for (const frame of sortedFrames) {
    const outputPath = join(stillsDir, `still-${String(frame)}.png`);
    const tempPath = `${outputPath}.tmp.png`;
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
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
    stills.push({ frame, path: outputPath });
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
