import type { NoteInput } from '@cutwright/schema';

import { parseNoteInput } from '../../station/frame.js';
import type { TimelineItem } from '../../timeline/types.js';
import { normalizeStills, stillsAtCuts } from '../look/look.js';
import type { LookStill } from '../look/types.js';
import type { FinalQaReport, FinalQaStatus, FinalStationTarget, FinalStill } from './types.js';

/**
 * The pure final station rules (task P10.09, F-116): stills at cuts
 * and their normalization into the timeline, QA status and loudness
 * formatting, the earlier stations a reopen note may name, and the
 * note input the form posts. The React station
 * (`./FinalStation.tsx`) renders these; the station frame owns holds
 * and the final approval confirmation.
 */

/**
 * Adds the final still's image source under the look still field
 * the shared normalizer reads, so both stations share one clamping,
 * sorting and deduplication rule.
 *
 * @param still - The final still to adapt.
 * @returns The look still carrying the same frame and image.
 */
function toLookStill(still: FinalStill): LookStill {
  return {
    id: still.id,
    frame: still.frame,
    ...(still.label === undefined ? {} : { label: still.label }),
    ...(still.src === undefined ? {} : { afterSrc: still.src }),
  };
}

/**
 * The stills at every cut of a shot list: one per shot start,
 * including frame zero, in frame order. The derivation reuses the
 * look station's rule so the two stations agree on cut stills.
 *
 * @param shots - The draft's shots.
 * @param totalFrames - Frames in the timeline (end exclusive).
 * @returns The stills in frame order.
 */
export function finalStillsAtCuts(
  shots: readonly TimelineItem[],
  totalFrames: number,
): FinalStill[] {
  return stillsAtCuts(shots, totalFrames).map((still) => ({
    id: still.id,
    frame: still.frame,
    ...(still.label === undefined ? {} : { label: still.label }),
  }));
}

/**
 * Normalizes full-resolution stills into one timeline: frames
 * truncate and clamp to the last frame, a timeline with no frames
 * yields no stills, the rest sort by frame (then id), and duplicate
 * frames keep the first still only.
 *
 * @param stills - The candidate stills.
 * @param totalFrames - Frames in the timeline (end exclusive).
 * @returns The normalized stills in frame order.
 */
export function normalizeFinalStills(
  stills: readonly FinalStill[],
  totalFrames: number,
): FinalStill[] {
  return normalizeStills(stills.map(toLookStill), totalFrames).map((still) => ({
    id: still.id,
    frame: still.frame,
    ...(still.label === undefined ? {} : { label: still.label }),
    ...(still.afterSrc === undefined ? {} : { src: still.afterSrc }),
  }));
}

/**
 * The overall status of one QA report: its explicit status when the
 * server sent one, else derived from its findings, where an error
 * finding or one without a severity fails the report and warning or
 * informational findings alone still pass.
 *
 * @param report - The QA report.
 * @returns Pass or fail.
 */
export function finalQaStatus(report: FinalQaReport): FinalQaStatus {
  if (report.status !== undefined) {
    return report.status;
  }
  const findings = report.findings ?? [];
  return findings.some((finding) => finding.severity === undefined || finding.severity === 'error')
    ? 'fail'
    : 'pass';
}

/**
 * Formats integrated loudness as a one-decimal Latin reading, the
 * form the design spec keeps as a Latin island in both languages.
 *
 * @param lufs - Integrated loudness in LUFS.
 * @returns The reading, for example `-14.0 LUFS`.
 */
export function formatLoudness(lufs: number): string {
  return `${lufs.toFixed(1)} LUFS`;
}

/**
 * The stations a note at final may name: every station except final
 * itself, in line order when all carry an ordinal (else the server
 * order kept as given). Sorting the selectable targets once keeps
 * the form's option order deterministic across reloads.
 *
 * @param stations - The edit's stations.
 * @returns The selectable target stations.
 */
export function reopenStationTargets(
  stations: readonly FinalStationTarget[],
): FinalStationTarget[] {
  const targets = stations.filter((station) => station.name !== 'final');
  if (!targets.every((station) => station.ordinal !== undefined)) {
    return targets;
  }
  return targets.sort((first, second) => (first.ordinal ?? 0) - (second.ordinal ?? 0));
}

/**
 * Builds the whole-station note a final reopen note form posts to
 * the station it names, validated through the same frozen note
 * schema the station frame uses. Blank text refuses.
 *
 * @param text - The note text in Persian or English.
 * @returns The note input, or undefined when the text is blank.
 */
export function buildFinalReopenNoteInput(text: string): NoteInput | undefined {
  const trimmed = text.trim();
  if (trimmed === '') {
    return undefined;
  }
  const parsed = parseNoteInput({ scope: 'station', text: trimmed });
  return parsed.ok ? parsed.value : undefined;
}
