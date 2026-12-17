import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CutwrightError,
  collectDroppedFeatures,
  createClip,
  createTimeline,
  createTrack,
  duration,
  finding,
  frameRange,
  rateFromFps,
  secondsToFrame,
  toFrame,
  writeEdl,
  writeFcpxml,
  writeOtio,
} from '@cutwright/core';
import type { Clip, DroppedFeature, DroppedFeatureKind, Finding, Timeline } from '@cutwright/core';
import { readMeasuredTimeline, timelineVideoSpans } from '@cutwright/nodes';
import type { Edit } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { resolveFinalGeneration } from '../render.js';
import { locateEditTarget, loadEditWithSegments } from './lint.js';
import { resolveNamedPreset } from './preset.js';

/** The interchange formats the command writes. */
const TIMELINE_FORMATS = ['otio', 'edl', 'fcpxml'] as const;

/** One interchange format name. */
type TimelineFormat = (typeof TIMELINE_FORMATS)[number];

/** Finding code for a malformed command line (the frozen usage code). */
const USAGE_FINDING_CODE = 'CR-E8001';
/** Finding code for a file that cannot be read or written. */
const FILE_IO_CODE = 'CR-E8004';
/** Finding code for an incomplete preset value. */
const PRESET_INVALID_CODE = 'CR-E1103';
/** Finding code for a timeline the requested format cannot carry. */
const INTERCHANGE_WRITE_CODE = 'CR-E8301';

/** Warning code for every dropped feature kind (task P7.05). */
const DROP_WARNING_CODES: Readonly<Record<DroppedFeatureKind, string>> = {
  effects: 'CR-W8301',
  retiming: 'CR-W8302',
  'adjustment-clips': 'CR-W8303',
  generators: 'CR-W8304',
};

/** Human wording for each dropped feature kind. */
const DROP_WORDS: Readonly<Record<DroppedFeatureKind, string>> = {
  effects: 'effect',
  retiming: 'retiming',
  'adjustment-clips': 'adjustment segment',
  generators: 'generator',
};

/**
 * Arguments of `cutwright export-timeline [path] [--format otio|edl|fcpxml]`.
 */
export interface ExportTimelineArgs {
  /** Edit folder, its `edit.yaml`, or the workspace to export from. */
  path?: string;
  /** Output format; defaults to `otio`. */
  format?: string;
}

/**
 * One feature the cut-only export leaves out, as the command result
 * lists it for a caller that wants to warn the user itself.
 */
export interface ExportTimelineDrop {
  /** Feature kind name: effects, retiming, adjustment-clips or generators. */
  feature: DroppedFeatureKind;
  /** Clip, transition or cue name the user can find again. */
  name: string;
  /** Track name, when the timeline carries one. */
  track?: string;
  /** Extra detail such as the transition type. */
  detail?: string;
}

/**
 * Result value of `cutwright export-timeline --json`.
 */
export interface ExportTimelineResult {
  /** Format written. */
  format: TimelineFormat;
  /** Where the timeline came from: the measured run or the declared edit. */
  source: 'declared' | 'measured';
  /** Absolute path of the written file. */
  path: string;
  /** Timeline duration in frames. */
  frames: number;
  /** Media clips on the video timeline. */
  clips: number;
  /** Features left out of the cut-only export. */
  dropped: ExportTimelineDrop[];
}

/**
 * Result of building a declared timeline from an edit spec: the timeline
 * and its dropped features, or the findings that stopped it.
 */
type DeclaredTimeline =
  { ok: true; timeline: Timeline; dropped: DroppedFeature[] } | { ok: false; findings: Finding[] };

/**
 * Collects the edit-spec features a cut-only interchange export leaves
 * out (task P7.05): segment retiming and enabled graphics cues. These
 * live outside the timeline model, so the measured-timeline export path
 * must merge them with its timeline drops instead of losing them.
 *
 * @param edit - Loaded edit spec.
 * @returns Edit-level dropped features in document order.
 */
function collectEditDrops(edit: Edit): DroppedFeature[] {
  const dropped: DroppedFeature[] = [];
  const segments = Array.isArray(edit.segments) ? edit.segments : [];
  for (const segment of segments) {
    if (segment.atempo !== undefined && segment.atempo !== 1) {
      dropped.push({ kind: 'retiming', name: segment.id });
    }
  }
  for (const cue of edit.cues ?? []) {
    if (cue.enabled !== false) {
      dropped.push({ kind: 'generators', name: cue.block });
    }
  }
  return mergeDroppedFeatures(dropped);
}

/**
 * Merges dropped-feature lists and removes duplicate kind-and-name pairs
 * (task P7.05): a measured timeline and the edit spec can each name the
 * same dropped item, and a user needs one warning per feature.
 *
 * @param lists - Dropped-feature lists in priority order; the first seen
 *   item keeps its track and detail.
 * @returns The merged list in order.
 */
function mergeDroppedFeatures(...lists: readonly (readonly DroppedFeature[])[]): DroppedFeature[] {
  const merged: DroppedFeature[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      const key = `${item.kind}\u0000${item.name}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Builds the declared timeline of an edit: one video track of clips in
 * segment order, each segment's source span converted to frames once at
 * the preset rate with the same head and tail skips the compiler uses.
 * Source paths resolve against the edit folder so OTIO media links
 * resolve from the `.otio` file in `edit/`, matching measured timelines.
 * Segment retiming and graphics cues cannot live in the cut-only model,
 * so they come back as dropped features for warnings.
 *
 * @param edit - Loaded edit spec.
 * @param rate - Timeline rate from the preset.
 * @param editDir - Absolute folder holding `edit.yaml`.
 * @returns The timeline and dropped features, or the findings.
 */
function buildDeclaredTimeline(
  edit: Edit,
  rate: Timeline['rate'],
  editDir: string,
): DeclaredTimeline {
  const segments = edit.segments;
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      ok: false,
      findings: [
        finding(INTERCHANGE_WRITE_CODE, {
          message: 'The edit has no segments to export.',
          hint: 'Add segments to edit.yaml, or render the edit first to measure a timeline.',
          location: { file: 'edit.yaml', keyPath: 'segments' },
          data: { reason: 'no-segments' },
        }),
      ],
    };
  }
  const sourcePaths = new Map(edit.sources.map((source) => [source.id, source.path]));
  const clips: Clip[] = [];
  for (const segment of segments) {
    const sourcePath = sourcePaths.get(segment.source);
    if (sourcePath === undefined) {
      return {
        ok: false,
        findings: [
          finding(INTERCHANGE_WRITE_CODE, {
            message: `Segment "${segment.id}" names source "${segment.source}", which the edit does not declare.`,
            hint: 'Add the source id to edit.yaml sources, or fix the segment source id.',
            location: { file: 'edit.yaml', keyPath: 'segments' },
            data: { segment: segment.id, source: segment.source },
          }),
        ],
      };
    }
    const skipBefore =
      segment.skip_before_s === undefined
        ? 0
        : Number(secondsToFrame(segment.skip_before_s, rate, 'nearest'));
    const skipAfter =
      segment.skip_after_s === undefined
        ? 0
        : Number(secondsToFrame(segment.skip_after_s, rate, 'nearest'));
    const startFrame = Number(secondsToFrame(segment.in, rate, 'ceil')) + skipBefore;
    const endFrame = Number(secondsToFrame(segment.out, rate, 'floor')) - skipAfter;
    if (endFrame <= startFrame) {
      return {
        ok: false,
        findings: [
          finding(INTERCHANGE_WRITE_CODE, {
            message: `Segment "${segment.id}" spans no frames at ${String(rate.num)}/${String(rate.den)} fps.`,
            hint: 'Widen the segment in and out times so it lasts at least one frame.',
            location: { file: 'edit.yaml', keyPath: 'segments' },
            data: { segment: segment.id, startFrame, endFrame },
          }),
        ],
      };
    }
    clips.push(
      createClip(segment.id, frameRange(toFrame(startFrame), toFrame(endFrame)), {
        sourcePath: resolve(editDir, sourcePath),
      }),
    );
  }
  return {
    ok: true,
    timeline: createTimeline(edit.title, rate, [createTrack('V1', clips)]),
    dropped: collectEditDrops(edit),
  };
}

/**
 * Turns the dropped-features list into warning findings and the compact
 * result rows: one warning per dropped item, whose code names the feature
 * kind (CR-W8301 to CR-W8304).
 *
 * @param dropped - Dropped features in document order.
 * @param format - Format being written, named in each warning.
 * @returns The warning findings and the result rows.
 */
function reportDropped(
  dropped: readonly DroppedFeature[],
  format: TimelineFormat,
): { findings: Finding[]; rows: ExportTimelineDrop[] } {
  const findings: Finding[] = [];
  const rows: ExportTimelineDrop[] = [];
  for (const item of dropped) {
    const where = item.track === undefined ? '' : ` on track "${item.track}"`;
    const detail = item.detail === undefined ? '' : ` (${item.detail})`;
    findings.push(
      finding(DROP_WARNING_CODES[item.kind], {
        message: `The ${format} export leaves out ${DROP_WORDS[item.kind]} "${item.name}"${where}${detail}.`,
        data: {
          feature: item.kind,
          name: item.name,
          ...(item.track === undefined ? {} : { track: item.track }),
          ...(item.detail === undefined ? {} : { detail: item.detail }),
        },
      }),
    );
    rows.push({
      feature: item.kind,
      name: item.name,
      ...(item.track === undefined ? {} : { track: item.track }),
      ...(item.detail === undefined ? {} : { detail: item.detail }),
    });
  }
  return { findings, rows };
}

/**
 * Writes one text file atomically: a sibling temporary file renamed over
 * the final name, so a crash never leaves a partial timeline export
 * under the final name (constitution C4).
 *
 * @param path - Final absolute path.
 * @param text - File content.
 */
async function writeAtomic(path: string, text: string): Promise<void> {
  const temporaryPath = `${path}.tmp-${String(process.pid)}`;
  await writeFile(temporaryPath, text, 'utf8');
  await rename(temporaryPath, path);
}

/**
 * Runs `cutwright export-timeline [path] [--format otio|edl|fcpxml]`: writes
 * the cut-only interchange file under `<edit>/edit/timeline.<ext>`. It
 * prefers the measured `edit/timeline.json` the run wrote when present,
 * otherwise builds the declared timeline from the edit segments. Every
 * feature the cut-only format leaves out is reported as a warning and
 * listed in the result.
 *
 * @param args - Target path and output format.
 * @param context - Run context.
 * @returns The written path, counts and dropped list, or the findings.
 */
export async function exportTimelineCommand(
  args: ExportTimelineArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'export-timeline';
  const formatValue = args.format ?? 'otio';
  if (!(TIMELINE_FORMATS as readonly string[]).includes(formatValue)) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Unknown timeline format '${formatValue}'.`,
          hint: 'Pass --format with one of otio, edl or fcpxml.',
          data: { format: formatValue },
        }),
      ],
    };
  }
  const format = formatValue as TimelineFormat;
  const targetPath = resolve(context.cwd, args.path ?? '.');
  const located = locateEditTarget(targetPath, 'export a timeline from');
  if (!located.ok) {
    return { command, findings: located.findings };
  }
  const loaded = loadEditWithSegments(located.editFile, context.env);
  if (!loaded.ok) {
    return { command, findings: loaded.findings };
  }
  const edit = loaded.edit;
  const presetResolution = resolveNamedPreset(edit.preset, {
    startDir: located.editDir,
    cwd: context.cwd,
    repoRoot: context.repoRoot,
    env: context.env,
    ...(context.workspaceDir === undefined ? {} : { workspaceDir: context.workspaceDir }),
    ...(edit.overrides === undefined ? {} : { overrides: edit.overrides }),
  });
  if (!presetResolution.ok) {
    return { command, findings: presetResolution.findings };
  }
  const presetFormat = presetResolution.resolved.value.format;
  const fps = presetFormat?.fps;
  const width = presetFormat?.width;
  const height = presetFormat?.height;
  if (fps === undefined || width === undefined || height === undefined) {
    return {
      command,
      findings: [
        finding(PRESET_INVALID_CODE, {
          message: `Preset "${edit.preset}" has no complete format section.`,
          hint: 'Set format.width, format.height and format.fps in the preset, then try again.',
          location: { keyPath: 'format' },
          data: { preset: edit.preset },
        }),
      ],
    };
  }
  const generation = await resolveFinalGeneration(located.editDir);
  const measuredPath = generation.timelinePath;
  let timeline: Timeline;
  let source: 'declared' | 'measured';
  let dropped: readonly DroppedFeature[];
  if (measuredPath !== undefined && existsSync(measuredPath)) {
    timeline = await readMeasuredTimeline(measuredPath);
    source = 'measured';
    dropped = mergeDroppedFeatures(collectDroppedFeatures(timeline), collectEditDrops(edit));
  } else {
    const declared = buildDeclaredTimeline(edit, rateFromFps(fps), located.editDir);
    if (!declared.ok) {
      return { command, findings: declared.findings };
    }
    timeline = declared.timeline;
    source = 'declared';
    dropped = declared.dropped;
  }
  const warned = reportDropped(dropped, format);
  const outputPath = join(located.editDir, 'edit', `timeline.${format}`);
  let text: string;
  try {
    if (format === 'otio') {
      text = writeOtio(timeline);
    } else if (format === 'edl') {
      text = writeEdl(timeline);
    } else {
      text = writeFcpxml(timeline, {
        width,
        height,
        mediaUrl: (path: string): string => pathToFileURL(resolve(located.editDir, path)).href,
      });
    }
    await mkdir(dirname(outputPath), { recursive: true });
    await writeAtomic(outputPath, text);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    return {
      command,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot write the timeline export to ${outputPath}.`,
          hint: 'Check the edit folder permissions and free space, then try again.',
          location: { file: outputPath },
          data: { error: error instanceof Error ? error.message : String(error) },
        }),
      ],
    };
  }
  const frames = duration(timeline);
  const clips = timelineVideoSpans(timeline).filter((span) => span.name !== undefined).length;
  const result: ExportTimelineResult = {
    format,
    source,
    path: outputPath,
    frames,
    clips,
    dropped: warned.rows,
  };
  return {
    command,
    result,
    findings: warned.findings,
    humanLines: [`Wrote ${outputPath} (${String(frames)} frames, ${String(clips)} segments).`],
  };
}
