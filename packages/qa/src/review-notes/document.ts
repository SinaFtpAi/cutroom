/**
 * Frame map creation, document reading, region and timestamp helpers,
 * and approval invalidation rules for review notes.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

import { frameToSeconds, toFrame } from '@cutwright/core';

import {
  corruptError,
  errorCode,
  isRecord,
  parseReviewNotesDocument,
  reviewError,
  roundDecimal,
} from './boundary.js';
import type {
  CreateReviewFrameMapInput,
  ParsedTimestamp,
  FrameLookup,
  ReviewApproval,
  ReviewApprovalCurrentState,
  ReviewApprovalStatus,
  ReviewCrop,
  ReviewFrame,
  ReviewFrameMap,
  ReviewNotesDocument,
  ReviewRegion,
  TimelineLocation,
} from './types.js';
import { REVIEW_CORRUPT_CODE, REVIEW_INPUT_CODE, REVIEW_IO_CODE, SHA256_PATTERN } from './types.js';

/**
 * Streams one file through SHA-256 without holding it in memory.
 *
 * @param filePath - File to hash.
 * @returns The lowercase hex SHA-256.
 * @throws {CutwrightError} CR-E7402 when the file cannot be read.
 */
export async function hashVideoFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  try {
    await pipeline(createReadStream(filePath), hash);
    return hash.digest('hex');
  } catch (error) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `The draft video could not be read: ${filePath}.`,
      'Check the video path exists and is readable, then register the draft again.',
      { path: filePath },
      error,
    );
  }
}

/**
 * Builds one frame map from measured frame content hashes.
 *
 * @param input - Draft ids, video path, rate, hashes and file hash.
 * @returns The frame map.
 * @throws {CutwrightError} CR-E7402 for empty hashes, a malformed hash,
 *   an empty id or an invalid rate.
 */
export function createReviewFrameMap(input: CreateReviewFrameMapInput): ReviewFrameMap {
  if (input.draftId.trim() === '' || input.variantId.trim() === '') {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'A review frame map needs a non-empty draft id and variant id.',
      'Pass the draft id and variant id that name the draft.',
      { draftId: input.draftId, variantId: input.variantId },
    );
  }
  if (input.videoPath.trim() === '') {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'A review frame map needs the video path it was measured from.',
      'Pass the draft video path when building the frame map.',
      {},
    );
  }
  if (!SHA256_PATTERN.test(input.fileSha256)) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `The frame map file hash must be a lowercase SHA-256 hex digest; got ${input.fileSha256}.`,
      'Hash the draft video file with SHA-256 and pass the digest.',
      { field: 'fileSha256' },
    );
  }
  try {
    frameToSeconds(toFrame(0), input.rate);
  } catch (error) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `The frame map rate is invalid: ${String(input.rate.num)}/${String(input.rate.den)}.`,
      'Pass a positive integer rational frame rate such as 30/1.',
      { field: 'rate' },
      error,
    );
  }
  if (input.frameHashes.length === 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'A review frame map needs at least one frame hash.',
      'Measure the draft frame hashes before building its frame map.',
      { field: 'frameHashes' },
    );
  }
  const frames: ReviewFrame[] = [];
  input.frameHashes.forEach((contentHash, index) => {
    if (!SHA256_PATTERN.test(contentHash)) {
      throw reviewError(
        REVIEW_INPUT_CODE,
        `Frame ${String(index)} hash must be a lowercase SHA-256 hex digest.`,
        'Pass one SHA-256 content hash per decoded frame in frame order.',
        { field: 'frameHashes', frame: index },
      );
    }
    frames.push({
      frame: index,
      seconds: roundDecimal(frameToSeconds(toFrame(index), input.rate), 6),
      contentHash,
    });
  });
  return {
    version: 1,
    draftId: input.draftId,
    variantId: input.variantId,
    videoPath: input.videoPath,
    rate: { num: input.rate.num, den: input.rate.den },
    frameCount: frames.length,
    fileSha256: input.fileSha256,
    frames,
  };
}

/**
 * Returns a fresh, empty review notes document.
 *
 * @returns The empty document.
 */
export function emptyReviewNotesDocument(): ReviewNotesDocument {
  return {
    schemaVersion: 1,
    drafts: {},
    notes: [],
    approvals: {},
    latestDraftByVariant: {},
    currentSharedBody: null,
  };
}

/**
 * Reads and validates an explicit review notes file.
 *
 * @param filePath - Path of the `review_notes.json` file.
 * @returns The parsed document.
 * @throws {CutwrightError} CR-E7401 when the file is missing or invalid;
 *   CR-E7404 when it cannot be read for another reason.
 */
export async function readReviewNotesDocument(filePath: string): Promise<ReviewNotesDocument> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw reviewError(
        REVIEW_CORRUPT_CODE,
        `Review notes file not found: ${filePath}.`,
        'Check the notes path is the edit folder review_notes.json file.',
        { path: filePath },
        error,
      );
    }
    throw reviewError(
      REVIEW_IO_CODE,
      `Could not read the review notes file: ${filePath}.`,
      'Check the file is readable, then run again.',
      { path: filePath },
      error,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw reviewError(
      REVIEW_CORRUPT_CODE,
      `The review notes file at ${filePath} is not valid JSON.`,
      'Fix or delete review_notes.json, then run again.',
      { path: filePath },
      error,
    );
  }
  return parseReviewNotesDocument(raw, filePath);
}

/**
 * Normalizes a pixel box into fractions of its container, clamping the
 * box inside the container first.
 *
 * @param x - Left edge in pixels.
 * @param y - Top edge in pixels.
 * @param width - Box width in pixels.
 * @param height - Box height in pixels.
 * @param containerWidth - Container width in pixels.
 * @param containerHeight - Container height in pixels.
 * @returns Normalized region, rounded to 6 decimals.
 * @throws {CutwrightError} CR-E7402 when the container is not positive or
 *   the box is empty after clamping.
 */
export function normalizeRegion(
  x: number,
  y: number,
  width: number,
  height: number,
  containerWidth: number,
  containerHeight: number,
): ReviewRegion {
  const values = [x, y, width, height, containerWidth, containerHeight];
  if (values.some((value) => !Number.isFinite(value))) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Region and container values must be finite numbers.',
      'Pass pixel coordinates and positive container sizes.',
      {},
    );
  }
  if (containerWidth <= 0 || containerHeight <= 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Container dimensions must be positive.',
      'Pass the rendered image width and height in pixels.',
      { containerWidth, containerHeight },
    );
  }
  const x0 = Math.max(0, Math.min(x, containerWidth));
  const y0 = Math.max(0, Math.min(y, containerHeight));
  const x1 = Math.max(0, Math.min(x + width, containerWidth));
  const y1 = Math.max(0, Math.min(y + height, containerHeight));
  if (x1 <= x0 || y1 <= y0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Region width and height must be positive inside the frame.',
      'Draw the region inside the frame with a positive width and height.',
      { x, y, width, height },
    );
  }
  return {
    x: roundDecimal(x0 / containerWidth, 6),
    y: roundDecimal(y0 / containerHeight, 6),
    width: roundDecimal((x1 - x0) / containerWidth, 6),
    height: roundDecimal((y1 - y0) / containerHeight, 6),
  };
}

/**
 * Converts a normalized region into pixel coordinates for any container.
 *
 * @param region - Normalized region in `[0, 1]`.
 * @param containerWidth - Target width in pixels.
 * @param containerHeight - Target height in pixels.
 * @returns Pixel rectangle rounded to 3 decimals.
 * @throws {CutwrightError} CR-E7402 for a non-positive container or an
 *   out-of-range region.
 */
export function denormalizeRegion(
  region: ReviewRegion,
  containerWidth: number,
  containerHeight: number,
): ReviewCrop {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0
  ) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Container dimensions must be positive numbers.',
      'Pass the rendered image width and height in pixels.',
      { containerWidth, containerHeight },
    );
  }
  const values = [region.x, region.y, region.width, region.height];
  if (values.some((value) => !Number.isFinite(value))) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Region values must be finite numbers.',
      'Pass a normalized region with finite x, y, width and height.',
      {},
    );
  }
  if (
    region.x < 0 ||
    region.y < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    region.x + region.width > 1 + 1e-6 ||
    region.y + region.height > 1 + 1e-6
  ) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `Invalid normalized region: x=${String(region.x)}, y=${String(region.y)}, width=${String(region.width)}, height=${String(region.height)}.`,
      'Keep the normalized region inside the unit square with positive width and height.',
      { region },
    );
  }
  return {
    x: roundDecimal(region.x * containerWidth, 3),
    y: roundDecimal(region.y * containerHeight, 3),
    width: roundDecimal(region.width * containerWidth, 3),
    height: roundDecimal(region.height * containerHeight, 3),
  };
}

/**
 * Reads a finite number or a numeric string, falling back when invalid.
 *
 * @param value - Boundary value.
 * @param fallback - Value to use when absent or invalid.
 * @returns The finite number or fallback.
 */
function finiteNumberOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

/**
 * Reads a non-empty string or null.
 *
 * @param value - Boundary value.
 * @returns The string, or null when absent or blank.
 */
function nonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * Resolves line and shot ids for one frame from either the legacy
 * timeline/captions shape or a Cutwright timeline document.
 *
 * @param timelineData - Parsed timeline, captions list, or null.
 * @param frameIndex - Zero-based frame index on the draft.
 * @returns Line and shot ids, either of which may be null.
 */
export function resolveLineAndShot(timelineData: unknown, frameIndex: number): TimelineLocation {
  if (timelineData === null || timelineData === undefined) {
    return { lineId: null, shotId: null };
  }
  if (Array.isArray(timelineData)) {
    for (const item of timelineData) {
      if (!isRecord(item)) {
        continue;
      }
      const f0 = Math.trunc(finiteNumberOr(item.f0, -1));
      const f1 = Math.trunc(finiteNumberOr(item.f1, -1));
      if (f0 <= frameIndex && frameIndex < f1) {
        const lineId = nonEmptyStringOrNull(item.line ?? item.seg ?? item.id);
        const shotId = nonEmptyStringOrNull(item.shot_id);
        return { lineId, shotId };
      }
    }
    return { lineId: null, shotId: null };
  }
  if (!isRecord(timelineData)) {
    return { lineId: null, shotId: null };
  }
  const segmentsValue = timelineData.segments ?? timelineData.lines;
  if (Array.isArray(segmentsValue)) {
    for (const segment of segmentsValue) {
      if (!isRecord(segment)) {
        continue;
      }
      const f0 = Math.trunc(finiteNumberOr(segment.f0, -1));
      const f1 = Math.trunc(finiteNumberOr(segment.f1, -1));
      if (f0 <= frameIndex && frameIndex < f1) {
        const lineId = nonEmptyStringOrNull(segment.line ?? segment.id);
        const shots = segment.shots;
        if (Array.isArray(shots)) {
          for (let index = 0; index < shots.length; index += 1) {
            const shot: unknown = shots[index];
            if (!isRecord(shot)) {
              continue;
            }
            const shotStart = Math.trunc(finiteNumberOr(shot.f0, -1));
            const shotEnd = Math.trunc(finiteNumberOr(shot.f1, -1));
            if (shotStart <= frameIndex && frameIndex < shotEnd) {
              const explicit = nonEmptyStringOrNull(shot.id);
              const shotId =
                explicit ??
                (lineId === null ? `shot_${String(index)}` : `${lineId}:shot_${String(index)}`);
              return { lineId, shotId };
            }
          }
        }
        return { lineId, shotId: null };
      }
    }
    return { lineId: null, shotId: null };
  }
  const tracks = timelineData.tracks;
  if (!isRecord(tracks)) {
    return { lineId: null, shotId: null };
  }
  const trackChildren = tracks.children;
  if (!Array.isArray(trackChildren)) {
    return { lineId: null, shotId: null };
  }
  const trackRecords = trackChildren.filter((child): child is Record<string, unknown> =>
    isRecord(child),
  );
  const videoTrack = trackRecords.find((track) => track.kind === 'Video') ?? trackRecords[0];
  if (videoTrack === undefined) {
    return { lineId: null, shotId: null };
  }
  const children = videoTrack.children;
  if (!Array.isArray(children)) {
    return { lineId: null, shotId: null };
  }
  let cursor = 0;
  for (const child of children) {
    if (!isRecord(child)) {
      continue;
    }
    const childType = child.type;
    if (childType === 'Clip') {
      const sourceRange = child.sourceRange;
      if (isRecord(sourceRange)) {
        const start = Math.trunc(finiteNumberOr(sourceRange.start, 0));
        const end = Math.trunc(finiteNumberOr(sourceRange.end, start));
        const duration = Math.max(0, end - start);
        if (cursor <= frameIndex && frameIndex < cursor + duration) {
          return {
            lineId: nonEmptyStringOrNull(child.name),
            shotId: nonEmptyStringOrNull(child.shotId),
          };
        }
        cursor += duration;
      }
    } else if (childType === 'Gap') {
      cursor += Math.max(0, Math.trunc(finiteNumberOr(child.durationFrames, 0)));
    }
    // Transitions overlap their neighbours and do not advance the cursor;
    // the declared cut timeline carries no transitions, so this simple
    // walk stays exact for the timeline the review page reads.
  }
  return { lineId: null, shotId: null };
}

/**
 * Parses a legacy review timestamp into seconds.
 *
 * @param raw - Timestamp text such as `12.5`, `12.5s`, `01:23.450` or
 *   `01:23.15`.
 * @param fps - Frame rate used for `:ff` frame fields and ambiguity.
 * @returns Seconds plus whether the spelling is ambiguous.
 * @throws {CutwrightError} CR-E7402 for an unsupported timestamp or a
 *   non-positive frame rate.
 */
export function parseTimestampToSeconds(raw: string, fps: number): ParsedTimestamp {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `Frame rate must be a positive number; got ${String(fps)}.`,
      'Pass the draft frame rate in frames per second.',
      { fps },
    );
  }
  let text = raw.trim();
  if (text.endsWith('s')) {
    text = text.slice(0, -1).trim();
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return { seconds: Number(text), ambiguous: false, ambiguityReason: null };
  }
  const colonMatch = /^(?:(\d+):)?(\d+):(\d{1,2}):(\d{1,3})$/.exec(text);
  if (colonMatch !== null) {
    const hours = Number(colonMatch[1] ?? '0');
    const minutes = Number(colonMatch[2] ?? '0');
    const secondsPart = Number(colonMatch[3] ?? '0');
    const frames = Number(colonMatch[4] ?? '0');
    return {
      seconds: hours * 3600 + minutes * 60 + secondsPart + frames / fps,
      ambiguous: false,
      ambiguityReason: null,
    };
  }
  const dotMatch = /^(\d+):(\d{1,2})\.(\d+)$/.exec(text);
  if (dotMatch !== null) {
    const minutes = Number(dotMatch[1] ?? '0');
    const secondsPart = Number(dotMatch[2] ?? '0');
    const fraction = dotMatch[3] ?? '';
    const base = minutes * 60 + secondsPart;
    if (fraction.length === 2 && Number(fraction) < fps) {
      return {
        seconds: base + Number(fraction) / fps,
        ambiguous: true,
        ambiguityReason: `'${raw}' has 2-digit suffix: interpreted as frames at ${String(fps)} fps, could be centiseconds`,
      };
    }
    return { seconds: base + Number(`0.${fraction}`), ambiguous: false, ambiguityReason: null };
  }
  throw reviewError(
    REVIEW_INPUT_CODE,
    `Unsupported timestamp format: '${raw}'.`,
    'Write timestamps as seconds (12.5), frames (00:12.15) or mm:ss.frac (01:23.450).',
    { timestamp: raw },
  );
}

/**
 * Looks up the nearest decoded frame in a frame map for a time in
 * seconds, flagging timestamps outside the video and near frame
 * boundaries.
 *
 * @param frameMap - Frame map to search.
 * @param targetSeconds - Timestamp in seconds.
 * @param boundaryRatio - Fraction of one frame interval within which a
 *   near-midpoint timestamp is ambiguous; defaults to 0.15.
 * @returns Nearest frame and ambiguity details.
 * @throws {CutwrightError} CR-E7401 for an empty map, CR-E7402 for a
 *   non-finite time or negative ratio.
 */
export function lookupFrameBySeconds(
  frameMap: ReviewFrameMap,
  targetSeconds: number,
  boundaryRatio = 0.15,
): FrameLookup {
  const firstEntry = frameMap.frames[0];
  const lastEntry = frameMap.frames[frameMap.frames.length - 1];
  if (firstEntry === undefined || lastEntry === undefined) {
    throw corruptError('frameMap', 'the frame map holds no frames.');
  }
  if (!Number.isFinite(targetSeconds)) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `Timestamp must be a finite number of seconds; got ${String(targetSeconds)}.`,
      'Pass the timestamp in seconds as a finite number.',
      { targetSeconds },
    );
  }
  if (!Number.isFinite(boundaryRatio) || boundaryRatio < 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Boundary ratio must be a non-negative finite number.',
      'Pass a boundary ratio of at least 0.',
      { boundaryRatio },
    );
  }
  if (targetSeconds < firstEntry.seconds - 1e-6 || targetSeconds > lastEntry.seconds + 1e-6) {
    const clamped = targetSeconds < firstEntry.seconds ? firstEntry : lastEntry;
    return {
      frameIndex: clamped.frame,
      ambiguous: true,
      ambiguityReason: `timestamp ${targetSeconds.toFixed(3)}s is outside video range [${firstEntry.seconds.toFixed(3)}s, ${lastEntry.seconds.toFixed(3)}s]`,
    };
  }
  let best = firstEntry;
  let bestDistance = Math.abs(firstEntry.seconds - targetSeconds);
  let second: ReviewFrame | undefined;
  let secondDistance = Number.POSITIVE_INFINITY;
  for (const entry of frameMap.frames) {
    const distance = Math.abs(entry.seconds - targetSeconds);
    if (distance < bestDistance || (distance === bestDistance && entry.frame < best.frame)) {
      second = best;
      secondDistance = bestDistance;
      best = entry;
      bestDistance = distance;
    } else if (entry.frame !== best.frame && distance < secondDistance) {
      // The chosen best frame must never also become its own second
      // neighbour: exact timestamps (especially 0 s) and single-frame
      // maps would otherwise report a zero-distance boundary.
      second = entry;
      secondDistance = distance;
    }
  }
  if (second !== undefined) {
    const frameStep = frameMap.rate.den / frameMap.rate.num;
    if (Math.abs(secondDistance - bestDistance) <= boundaryRatio * frameStep) {
      return {
        frameIndex: best.frame,
        ambiguous: true,
        ambiguityReason: `timestamp ${targetSeconds.toFixed(4)}s sits near boundary between frame ${String(best.frame)} and ${String(second.frame)}`,
      };
    }
  }
  return { frameIndex: best.frame, ambiguous: false, ambiguityReason: null };
}

/**
 * Compares two crop configurations for equality.
 *
 * @param left - Approved crop or null.
 * @param right - Current crop or null.
 * @returns True when both carry the same rectangle.
 */
function sameCrop(left: ReviewCrop | null, right: ReviewCrop | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

/**
 * Reads one own property from a string-keyed record. User-supplied
 * draft ids, variant ids and segment names can be prototype keys such
 * as `__proto__` or `constructor`, so inherited properties never count
 * as stored entries.
 *
 * @param record - Record to inspect.
 * @param key - Own key to read.
 * @returns The stored value, or undefined when the key is not own.
 */
export function ownRecordValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Writes one own data property on a string-keyed record. A plain
 * assignment for `__proto__` invokes the inherited prototype setter
 * and silently drops the value, so defineProperty is used instead.
 *
 * @param record - Record to update.
 * @param key - Own key to write.
 * @param value - Value to store.
 */
export function setOwnRecordValue<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * Compares two string fingerprint records and returns changed keys.
 *
 * @param approved - Approved record.
 * @param current - Current record.
 * @returns Sorted changed keys.
 */
function changedKeys(approved: Record<string, string>, current: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(approved), ...Object.keys(current)]);
  return [...keys]
    .filter((key) => ownRecordValue(approved, key) !== ownRecordValue(current, key))
    .sort((left, right) => left.localeCompare(right));
}

/**
 * Evaluates which saved approvals remain valid against current render,
 * source, segment, crop and note-frame state.
 *
 * @param approvals - Saved approvals keyed by variant id.
 * @param currentVariants - Current state keyed by variant id.
 * @param currentSharedBody - Latest shared-body fingerprint, when any.
 * @returns One validity verdict and reason list per variant.
 */
export function evaluateApprovalInvalidation(
  approvals: Readonly<Record<string, ReviewApproval>>,
  currentVariants: Readonly<Record<string, ReviewApprovalCurrentState>>,
  currentSharedBody: string | null = null,
): Record<string, ReviewApprovalStatus> {
  const results: Record<string, ReviewApprovalStatus> = {};
  for (const [variantId, approval] of Object.entries(approvals)) {
    const reasons: string[] = [];
    const current = ownRecordValue(currentVariants, variantId);
    if (current === undefined) {
      setOwnRecordValue(results, variantId, { valid: false, reasons: ['variant_missing'] });
      continue;
    }
    if (current.renderMissing === true) {
      reasons.push('render_missing');
    } else if (approval.renderFingerprint !== (current.renderFingerprint ?? '')) {
      reasons.push('render_changed');
    }
    const approvedSources = approval.sourceFingerprints;
    const currentSources = current.sourceFingerprints ?? {};
    for (const key of changedKeys(approvedSources, currentSources)) {
      reasons.push(`source_changed:${key}`);
    }
    const approvedSegments = approval.segmentFingerprints;
    const currentSegments: Record<string, string> = { ...(current.segmentFingerprints ?? {}) };
    if (currentSharedBody !== null && Object.hasOwn(approvedSegments, 'body')) {
      currentSegments.body = currentSharedBody;
    }
    for (const key of changedKeys(approvedSegments, currentSegments)) {
      reasons.push(`segment_changed:${key}`);
    }
    if (!sameCrop(approval.crop, current.crop ?? null)) {
      reasons.push('crop_changed');
    }
    const approvedNoteFrames = approval.noteFrames;
    const currentNoteFrames = current.noteFrames ?? {};
    for (const noteId of Object.keys(approvedNoteFrames).sort((left, right) =>
      left.localeCompare(right),
    )) {
      const approvedFrame = ownRecordValue(approvedNoteFrames, noteId);
      const currentFrame = ownRecordValue(currentNoteFrames, noteId);
      if (approvedFrame === undefined) {
        continue;
      }
      if (currentFrame === undefined) {
        reasons.push(`note_missing:${noteId}`);
      } else if (
        currentFrame.frameIndex !== approvedFrame.frameIndex ||
        currentFrame.contentHash !== approvedFrame.contentHash
      ) {
        reasons.push(`note_frame_changed:${noteId}`);
      }
    }
    setOwnRecordValue(results, variantId, { valid: reasons.length === 0, reasons });
  }
  return results;
}
