import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding, ProgressEvent } from '@cutwright/core';
import { z } from 'zod';

import {
  ESTIMATE_SECONDS_PER_NODE,
  ESTIMATE_SECONDS_PER_TIMELINE_SECOND,
  FILE_IO_CODE,
} from './run-shared.js';

/**
 * Sums the source seconds of every edit segment, for the coarse pre-run
 * estimate. Non-array segments (an unresolved external file path) count
 * as zero so the summary never invents a duration.
 *
 * @param segments - The edit's segment list, when loaded as an array.
 * @returns Total edited duration in seconds.
 */
export function editedTimelineSeconds(segments: unknown): number {
  if (!Array.isArray(segments)) {
    return 0;
  }
  let total = 0;
  for (const segment of segments) {
    if (typeof segment === 'object' && segment !== null) {
      const record = segment as { in?: unknown; out?: unknown };
      if (typeof record.in === 'number' && typeof record.out === 'number') {
        total += Math.max(0, record.out - record.in);
      }
    }
  }
  return total;
}

/**
 * Establishes a coarse pre-run time estimate in whole seconds from the
 * number of nodes that will run and the edited timeline length. A run
 * where every selected node is cached does no work, so its estimate is
 * exactly zero; otherwise node work and timeline work are counted
 * separately before summing.
 *
 * @param nodesToRunCount - Nodes the plan will actually run.
 * @param timelineSeconds - Total edited duration in seconds.
 * @returns The estimated run time in seconds, or 0 when no node will run.
 */
export function estimateRunSeconds(nodesToRunCount: number, timelineSeconds: number): number {
  if (nodesToRunCount <= 0) {
    return 0;
  }
  const nodeWorkSeconds = nodesToRunCount * ESTIMATE_SECONDS_PER_NODE;
  const timelineWorkSeconds = timelineSeconds * ESTIMATE_SECONDS_PER_TIMELINE_SECOND;
  return Math.max(0, Math.round(nodeWorkSeconds + timelineWorkSeconds));
}

/**
 * Formats the ETA suffix of one human progress line from the elapsed
 * time and frames completed so far. With no elapsed time (including a
 * zero or negative reading) or completed frame yet the estimate is
 * unknown rather than a misleading zero.
 *
 * @param framesDone - Frames finished so far.
 * @param framesTotal - Total frames expected.
 * @param startedAtMs - When the node started, epoch milliseconds.
 * @param nowMs - Current epoch milliseconds.
 * @returns The `ETA <n>s` or `ETA unknown` text.
 */
function progressEtaText(
  framesDone: number,
  framesTotal: number,
  startedAtMs: number | undefined,
  nowMs: number,
): string {
  if (framesDone <= 0 || startedAtMs === undefined) {
    return 'ETA unknown';
  }
  const elapsedSeconds = (nowMs - startedAtMs) / 1000;
  if (elapsedSeconds <= 0) {
    return 'ETA unknown';
  }
  const remainingFrames = Math.max(0, framesTotal - framesDone);
  const etaSeconds = Math.max(0, Math.round(elapsedSeconds * (remainingFrames / framesDone)));
  return `ETA ${String(etaSeconds)}s`;
}

/**
 * Formats one human progress update as the single updating line of a
 * node: node id, frames done of total, and ETA (quality section 2 rule
 * 5). No trailing newline is included so a carriage return repaints it.
 *
 * @param event - Progress event carrying node id and frame counts.
 * @param startedAtMs - When the node started, epoch milliseconds.
 * @param nowMs - Current epoch milliseconds.
 * @returns The line text without a newline.
 */
export function formatProgressUpdate(
  event: ProgressEvent,
  startedAtMs: number | undefined,
  nowMs: number,
): string {
  const framesDone = event.framesDone ?? 0;
  const framesTotal = event.framesTotal ?? 0;
  const etaText = progressEtaText(framesDone, framesTotal, startedAtMs, nowMs);
  return `${event.nodeId} ${String(framesDone)}/${String(framesTotal)} frames, ${etaText}`;
}

/**
 * The shape of the per-run plan sidecar this command writes under
 * `.cutwright/runs/<run-id>/plan.json` (architecture section 8): the
 * selected plan's node specs plus the externals and tools its cache
 * keys were computed with, so the next invocation can rebuild the
 * previous snapshots `explainPlan` compares against.
 */
export interface RunPlanSidecar {
  /** Selected node specs as executed (id, kind, params, inputs). */
  nodes: readonly {
    id: string;
    kind: string;
    params: unknown;
    inputs: Record<string, string>;
  }[];
  /** Tool versions the run executed with. */
  tools: Record<string, string>;
  /** External asset key to content hash for this run's inputs. */
  externalHashes: Record<string, string>;
  /** Node id to kind version used for this run. */
  kindVersions: Record<string, string>;
}

/**
 * Boundary schema for the plan sidecar file (fix round, finding 11):
 * file data is parsed with zod at the file edge before any entry is
 * trusted, so a malformed entry reads as no previous run instead of
 * throwing a bare TypeError out of the command.
 */
export const RunPlanSidecarSchema = z.strictObject({
  nodes: z.array(
    z.strictObject({
      id: z.string().min(1),
      kind: z.string().min(1),
      params: z.unknown(),
      inputs: z.record(z.string(), z.string()),
    }),
  ),
  tools: z.record(z.string(), z.string()),
  externalHashes: z.record(z.string(), z.string()),
  kindVersions: z.record(z.string(), z.string()),
});

/**
 * Writes one file atomically (temp sibling, then rename) and maps any
 * filesystem failure to a `CR-E8004` finding (fix round, finding 11):
 * no command leaves a half-written file under a final name.
 *
 * @param destinationPath - Final path.
 * @param content - Text content to publish, or a file to copy from.
 * @returns The failure finding, or undefined on success.
 */
export async function publishFileAtomic(
  destinationPath: string,
  content: { text: string } | { copyFrom: string },
): Promise<Finding | undefined> {
  const tempPath = `${destinationPath}.tmp-${String(process.pid)}`;
  try {
    await mkdir(join(destinationPath, '..'), { recursive: true });
    if ('text' in content) {
      await writeFile(tempPath, content.text, 'utf8');
    } else {
      await copyFile(content.copyFrom, tempPath);
    }
    await rename(tempPath, destinationPath);
    return undefined;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    return finding(FILE_IO_CODE, {
      message: `Could not write ${destinationPath}: ${detail}`,
      hint: 'Check the folder exists, is writable and has enough free space, then run again.',
      location: { file: destinationPath },
      data: { path: destinationPath },
    });
  }
}

/**
 * Renders collected progress events as human lines: one `done` line
 * per finished node (with its last frame counts when reported).
 *
 * @param events - Progress events in emission order.
 * @returns One line per finished node, in finish order.
 */
export function progressHumanLines(events: readonly ProgressEvent[]): string[] {
  const lines: string[] = [];
  for (const event of events) {
    if (event.type !== 'node-end') {
      continue;
    }
    const frames =
      event.framesDone !== undefined && event.framesTotal !== undefined
        ? ` (${String(event.framesDone)}/${String(event.framesTotal)} frames)`
        : '';
    lines.push(`${event.nodeId} done${frames}`);
  }
  return lines;
}
