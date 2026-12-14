import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { cacheKeyFragment, writeTextAtomically } from './cache.js';

/**
 * Reference transcript slicing (task P8.02): cuts one manifest
 * reference transcript to a fixture window and writes a full
 * transcript document in the shape the align tool accepts, so the
 * sliced reference can feed the align node on a real machine.
 */

/**
 * One word record of a transcript document, in the exact shape the
 * align tool's `TranscriptFile` accepts (no extra keys survive).
 */
interface SlicedTranscriptWord {
  /** Word text. */
  text: string;
  /** Start in seconds from the slice start. */
  start: number;
  /** End in seconds from the slice start, clipped to the window. */
  end: number;
  /** Forced-alignment confidence, when the source carried one. */
  score?: number;
  /** Whether the source word was force-aligned, when carried. */
  aligned?: boolean;
}

/** One clipped segment of the sliced transcript document. */
interface SlicedTranscriptSegment {
  /** Segment start in seconds from the slice start. */
  start: number;
  /** Segment end in seconds from the slice start. */
  end: number;
  /** Segment words joined with spaces. */
  text: string;
  /** The segment's words, shifted and clipped. */
  words: SlicedTranscriptWord[];
}

/**
 * Tests whether a value is a plain record for transcript parsing.
 *
 * @param value - Value to test.
 * @returns True when the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads one source word for slicing: keeps text, times and the
 * optional alignment fields when the word overlaps the window,
 * shifted to the slice start and clipped to the slice bounds, so
 * a word straddling the window edge keeps its clipped part
 * instead of vanishing from the reference.
 *
 * @param value - One parsed word record.
 * @param startSeconds - Slice start inside the source file.
 * @param endSeconds - Slice end inside the source file.
 * @returns The shifted word, or undefined when outside or unusable.
 */
function slicedWord(
  value: unknown,
  startSeconds: number,
  endSeconds: number,
): SlicedTranscriptWord | undefined {
  if (!isRecord(value) || typeof value.text !== 'string' || value.text.trim() === '') {
    return undefined;
  }
  const wordStart =
    typeof value.start === 'number' && Number.isFinite(value.start) ? value.start : 0;
  const wordEnd =
    typeof value.end === 'number' && Number.isFinite(value.end) && value.end > wordStart
      ? value.end
      : wordStart + 0.001;
  if (wordEnd <= startSeconds || wordStart >= endSeconds) {
    return undefined;
  }
  const shiftedStart = Math.max(wordStart, startSeconds) - startSeconds;
  const shiftedEnd = Math.min(wordEnd, endSeconds) - startSeconds;
  return {
    text: value.text,
    start: shiftedStart,
    end: shiftedEnd > shiftedStart ? shiftedEnd : shiftedStart + 0.001,
    ...(typeof value.score === 'number' && Number.isFinite(value.score)
      ? { score: value.score }
      : {}),
    ...(typeof value.aligned === 'boolean' ? { aligned: value.aligned } : {}),
  };
}

/**
 * Shifts and clips every word of one source words array.
 *
 * @param values - Parsed word records.
 * @param startSeconds - Slice start inside the source file.
 * @param endSeconds - Slice end inside the source file.
 * @returns The sliced words in spoken order.
 */
function slicedWords(
  values: readonly unknown[],
  startSeconds: number,
  endSeconds: number,
): SlicedTranscriptWord[] {
  return values.flatMap((value) => {
    const word = slicedWord(value, startSeconds, endSeconds);
    return word === undefined ? [] : [word];
  });
}

/**
 * Slices one manifest fixture reference transcript to its window
 * and shifts word times to the slice start. The output is a full
 * transcript document in the shape the align tool accepts
 * (`source`/`engine`/`model` metadata preserved from the original,
 * `duration` set to the slice length, words inside clipped
 * segments, and a flat word list identical to the segment words);
 * a `{words}`-only file is rejected by the align tool's strict
 * model. Source segments that intersect the window keep their
 * grouping, clipped to the window; a flat-only source wraps its
 * sliced words in one segment. The sliced file is keyed by the
 * source path, window and source size/mtime, and written
 * temp-then-rename. This stays one function past 50 lines on
 * purpose: reading, segment clipping, the flat-word fallback and
 * the keyed atomic write share the parsed document, and splitting
 * them would only move that state into a context bag.
 *
 * @param referencePath - Full reference transcript under the fixtures root.
 * @param startSeconds - Slice start inside the source file.
 * @param durationSeconds - Slice length in seconds.
 * @param cacheDir - Bench cache folder for the sliced reference.
 * @param fixtureId - Fixture id naming the sliced file.
 * @returns The sliced reference path, or undefined when unreadable.
 */
export async function sliceReferenceTranscript(
  referencePath: string,
  startSeconds: number,
  durationSeconds: number,
  cacheDir: string,
  fixtureId: string,
): Promise<string | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(referencePath, 'utf8'));
    if (!isRecord(data)) {
      return undefined;
    }
    const endSeconds = startSeconds + durationSeconds;
    const segments: SlicedTranscriptSegment[] = [];
    if (Array.isArray(data.segments)) {
      for (const segmentValue of data.segments) {
        if (!isRecord(segmentValue) || !Array.isArray(segmentValue.words)) {
          continue;
        }
        const words = slicedWords(segmentValue.words, startSeconds, endSeconds);
        if (words.length === 0) {
          continue;
        }
        const segmentStart =
          (typeof segmentValue.start === 'number' && Number.isFinite(segmentValue.start)
            ? Math.max(segmentValue.start, startSeconds)
            : startSeconds) - startSeconds;
        const lastWordEnd = words[words.length - 1]?.end ?? segmentStart;
        const segmentEnd =
          typeof segmentValue.end === 'number' && Number.isFinite(segmentValue.end)
            ? Math.min(segmentValue.end, endSeconds) - startSeconds
            : lastWordEnd;
        segments.push({
          start: segmentStart,
          end: Math.max(segmentEnd, lastWordEnd),
          text: words.map((word) => word.text).join(' '),
          words,
        });
      }
    }
    if (segments.length === 0 && Array.isArray(data.words)) {
      const words = slicedWords(data.words, startSeconds, endSeconds);
      if (words.length > 0) {
        segments.push({
          start: words[0]?.start ?? 0,
          end: words[words.length - 1]?.end ?? 0,
          text: words.map((word) => word.text).join(' '),
          words,
        });
      }
    }
    const document = {
      source: typeof data.source === 'string' ? data.source : basename(referencePath),
      engine: typeof data.engine === 'string' ? data.engine : 'reference',
      model: typeof data.model === 'string' ? data.model : 'reference',
      duration: durationSeconds,
      segments,
      words: segments.flatMap((segment) => segment.words),
    };
    await mkdir(cacheDir, { recursive: true });
    const key = await cacheKeyFragment(referencePath, startSeconds, durationSeconds);
    const slicedPath = join(cacheDir, `${fixtureId}-reference-${key}.json`);
    if (!existsSync(slicedPath)) {
      await writeTextAtomically(slicedPath, `${JSON.stringify(document, null, 2)}\n`);
    }
    return slicedPath;
  } catch {
    return undefined;
  }
}
