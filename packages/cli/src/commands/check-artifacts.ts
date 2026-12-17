import { existsSync, readFileSync } from 'node:fs';

import { frameToSeconds, loadRunState, secondsToFrame, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import type { CueTimelineWord } from '@cutwright/graphics';

import { CHECK_RUN_ID } from './check-shared.js';
import type { DeclaredSegmentSpan } from './stills.js';

/**
 * One aligned word as the align node's `words.json` document carries it,
 * in source seconds.
 */
interface AlignedWordEntry {
  /** Spoken word text. */
  text: string;
  /** Source start time in seconds. */
  start: number;
  /** Source end time in seconds. */
  end: number;
}

/**
 * One timed caption group as the captions node's JSON document carries
 * it, already in timeline frames.
 */
export interface PersistedCaptionGroup {
  /** Display text shown on screen for this group. */
  text: string;
  /** Highlighted phrases inside the group text. */
  highlights: readonly { text: string; tone?: string }[];
  /** First timeline frame the group is on screen, inclusive. */
  startFrame: number;
  /** First timeline frame after the group, exclusive. */
  endFrame: number;
  /** Segment id recorded on the persisted caption group, when present. */
  segmentId?: string;
}

/**
 * Persisted align and captions data the page audit can read: aligned
 * words in timeline frames and timed caption groups. Availability flags
 * stay separate from the lists because an artifact that exists with no
 * words is authoritative, while a missing artifact defers word anchors.
 */
export interface PersistedTimelineArtifacts {
  /** Aligned words in timeline frames, empty when no artifact was found. */
  words: CueTimelineWord[];
  /** True when a persisted align artifact was found and parsed. */
  wordsAvailable: boolean;
  /** Timed caption groups in timeline frames, empty when none were found. */
  captionGroups: PersistedCaptionGroup[];
  /** Persisted camera document path, when the run wrote one. */
  cameraPath?: string;
  /** Persisted matte alpha path, when the run wrote one. */
  mattePath?: string;
  /** Persisted base picture path, when the run wrote one. */
  basePath?: string;
  /** Persisted head-track JSON path, when the run wrote one. */
  headPath?: string;
}

/**
 * Parses one persisted `words.json` document at the file boundary:
 * a JSON object with a `words` array whose entries carry text and
 * non-negative start and end seconds. Returns undefined for any other
 * shape so an unrelated or stale artifact defers word anchors instead
 * of breaking the check.
 *
 * @param document - Parsed JSON value of a persisted artifact.
 * @returns The aligned words, or undefined when the document is not a words file.
 */
function parsePersistedWords(document: unknown): AlignedWordEntry[] | undefined {
  if (typeof document !== 'object' || document === null) {
    return undefined;
  }
  const words = (document as { words?: unknown }).words;
  if (!Array.isArray(words)) {
    return undefined;
  }
  const parsed: AlignedWordEntry[] = [];
  for (const entry of words) {
    if (typeof entry !== 'object' || entry === null) {
      return undefined;
    }
    const record = entry as Record<string, unknown>;
    if (
      typeof record.text !== 'string' ||
      typeof record.start !== 'number' ||
      typeof record.end !== 'number' ||
      !Number.isFinite(record.start) ||
      !Number.isFinite(record.end) ||
      record.start < 0 ||
      record.end < record.start
    ) {
      return undefined;
    }
    parsed.push({ text: record.text, start: record.start, end: record.end });
  }
  return parsed;
}

/**
 * Parses one persisted captions JSON document at the file boundary: a
 * JSON object with a `groups` array whose entries carry text, a frame
 * range and optional phrase highlights. Groups whose range is invalid
 * are skipped instead of failing the whole artifact.
 *
 * @param document - Parsed JSON value of a persisted captions file.
 * @returns The caption groups, or undefined when the document is not a captions file.
 */
function parsePersistedCaptionGroups(document: unknown): PersistedCaptionGroup[] | undefined {
  if (typeof document !== 'object' || document === null) {
    return undefined;
  }
  const groups = (document as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) {
    return undefined;
  }
  const parsed: PersistedCaptionGroup[] = [];
  for (const entry of groups) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const range = record.range;
    if (typeof record.text !== 'string' || typeof range !== 'object' || range === null) {
      continue;
    }
    const startFrame = (range as { startFrame?: unknown }).startFrame;
    const endFrame = (range as { endFrame?: unknown }).endFrame;
    if (
      typeof startFrame !== 'number' ||
      typeof endFrame !== 'number' ||
      !Number.isInteger(startFrame) ||
      !Number.isInteger(endFrame) ||
      startFrame < 0 ||
      endFrame <= startFrame
    ) {
      continue;
    }
    const highlights: { text: string; tone?: string }[] = [];
    if (Array.isArray(record.highlights)) {
      for (const highlight of record.highlights) {
        if (typeof highlight !== 'object' || highlight === null) {
          continue;
        }
        const highlightRecord = highlight as Record<string, unknown>;
        if (typeof highlightRecord.text !== 'string') {
          continue;
        }
        highlights.push(
          typeof highlightRecord.tone === 'string'
            ? { text: highlightRecord.text, tone: highlightRecord.tone }
            : { text: highlightRecord.text },
        );
      }
    }
    parsed.push({
      text: record.text,
      highlights,
      startFrame,
      endFrame,
      ...(typeof record.segmentId === 'string' && record.segmentId !== ''
        ? { segmentId: record.segmentId }
        : {}),
    });
  }
  return parsed;
}

/**
 * Reads one persisted artifact file as JSON, returning undefined when
 * the file is missing, unreadable, or not valid JSON so the audit
 * keeps running without it.
 *
 * @param filePath - Absolute artifact path from the run state.
 * @returns The parsed JSON value, or undefined.
 */
export function readJsonArtifact(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Collects the persisted align and captions artifacts of the current
 * run from the run state's recorded output paths. Later records win
 * when a run persisted more than one artifact of the same kind.
 *
 * @param editDir - Edit folder holding `.cutwright/runs/`.
 * @returns The persisted output paths by artifact port.
 */
async function persistedArtifactPaths(editDir: string): Promise<{
  wordsPath?: string;
  captionsPath?: string;
  cameraPath?: string;
  mattePath?: string;
  basePath?: string;
  headPath?: string;
}> {
  let state;
  try {
    state = await loadRunState(editDir, CHECK_RUN_ID);
  } catch {
    // A corrupt or unreadable run state must not stop check; the page
    // audit simply runs without persisted artifacts.
    return {};
  }
  if (state === null) {
    return {};
  }
  let wordsPath: string | undefined;
  let captionsPath: string | undefined;
  let cameraPath: string | undefined;
  let mattePath: string | undefined;
  let basePath: string | undefined;
  let headPath: string | undefined;
  for (const nodeId of Object.keys(state.nodes).sort()) {
    const record = state.nodes[nodeId];
    const paths = record?.outputPaths;
    if (paths === undefined) {
      continue;
    }
    if (typeof paths.words === 'string' && existsSync(paths.words)) {
      wordsPath = paths.words;
    }
    if (typeof paths.captionsAss === 'string' && existsSync(paths.captionsAss)) {
      captionsPath = paths.captionsAss;
    }
    if (typeof paths.camera === 'string' && existsSync(paths.camera)) {
      cameraPath = paths.camera;
    }
    if (typeof paths.matte === 'string' && existsSync(paths.matte)) {
      mattePath = paths.matte;
    }
    if (typeof paths.base === 'string' && existsSync(paths.base)) {
      basePath = paths.base;
    }
    if (typeof paths.head === 'string' && existsSync(paths.head)) {
      headPath = paths.head;
    }
  }
  return {
    ...(wordsPath === undefined ? {} : { wordsPath }),
    ...(captionsPath === undefined ? {} : { captionsPath }),
    ...(cameraPath === undefined ? {} : { cameraPath }),
    ...(mattePath === undefined ? {} : { mattePath }),
    ...(basePath === undefined ? {} : { basePath }),
    ...(headPath === undefined ? {} : { headPath }),
  };
}

/**
 * Converts persisted aligned words from source seconds into timeline
 * frames using the declared segment spans: each word belongs to the
 * segment whose source window contains its start time, and its frame
 * lands at the segment timeline start plus the offset into the window.
 * Words outside every segment are dropped.
 *
 * @param words - Aligned words in source seconds.
 * @param spans - Declared segment spans in timeline and source frames.
 * @param rate - Timeline rate.
 * @returns Aligned words in timeline frames.
 */
function wordsInTimelineFrames(
  words: readonly AlignedWordEntry[],
  spans: readonly DeclaredSegmentSpan[],
  rate: Rate,
): CueTimelineWord[] {
  const result: CueTimelineWord[] = [];
  for (const word of words) {
    const span = spans.find(
      (candidate) =>
        word.start >= candidate.sourceStartSeconds && word.start < candidate.sourceEndSeconds,
    );
    if (span === undefined) {
      continue;
    }
    const offsetSeconds =
      frameToSeconds(toFrame(span.timelineStartFrame), rate) - span.sourceStartSeconds;
    const startFrame = Math.max(
      span.timelineStartFrame,
      Number(secondsToFrame(Math.max(0, word.start + offsetSeconds), rate, 'nearest')),
    );
    const endFrame = Math.max(
      startFrame,
      Number(secondsToFrame(Math.max(0, word.end + offsetSeconds), rate, 'nearest')),
    );
    result.push({
      segmentId: span.id,
      text: word.text,
      startFrame: toFrame(startFrame),
      endFrame: toFrame(endFrame),
    });
  }
  return result;
}

/**
 * Loads the persisted align words and captions groups for one edit,
 * converting words into timeline frames as {@link wordsInTimelineFrames}
 * describes. A missing or unreadable artifact leaves the corresponding
 * list empty and marks it unavailable.
 *
 * @param editDir - Edit folder holding `.cutwright/runs/`.
 * @param spans - Declared segment spans in timeline and source frames.
 * @param rate - Timeline rate.
 * @returns The persisted words and caption groups.
 */
export async function loadPersistedTimelineArtifacts(
  editDir: string,
  spans: readonly DeclaredSegmentSpan[],
  rate: Rate,
): Promise<PersistedTimelineArtifacts> {
  const paths = await persistedArtifactPaths(editDir);
  let words: CueTimelineWord[] = [];
  let wordsAvailable = false;
  if (paths.wordsPath !== undefined) {
    const parsed = parsePersistedWords(readJsonArtifact(paths.wordsPath));
    if (parsed !== undefined) {
      words = wordsInTimelineFrames(parsed, spans, rate);
      wordsAvailable = true;
    }
  }
  let captionGroups: PersistedCaptionGroup[] = [];
  if (paths.captionsPath !== undefined) {
    const document = readJsonArtifact(paths.captionsPath);
    captionGroups = parsePersistedCaptionGroups(document) ?? [];
  }
  return {
    words,
    wordsAvailable,
    captionGroups,
    ...(paths.cameraPath === undefined ? {} : { cameraPath: paths.cameraPath }),
    ...(paths.mattePath === undefined ? {} : { mattePath: paths.mattePath }),
    ...(paths.basePath === undefined ? {} : { basePath: paths.basePath }),
    ...(paths.headPath === undefined ? {} : { headPath: paths.headPath }),
  };
}
