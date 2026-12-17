import { inputError } from '../finding.js';
import type { TakesDocument } from '../document.js';
import { roundSeconds } from '../types.js';
import type { TimedWord } from '../types.js';

/**
 * The picks manifest (task P4.02): the one data set the page, the clip
 * renderer and the choices checks share, built from a validated
 * `takes.yaml`, the transcript words and the proxy duration. The JSON
 * keys keep the Python takepick names (`clip_start`, `clip_name`,
 * `src`) because the page script consumes this object verbatim, so
 * the TS app and the Python tool serve interchangeable pages.
 */

/** URL prefix every preview clip is served under. */
export const CLIPS_URL_PREFIX = '/clips/' as const;

/** Digits in the centisecond counts inside clip file names. */
const CENTISECOND_DIGITS = 6;
/** Centiseconds in one second, for clip file names. */
const CENTISECONDS_PER_SECOND = 100;
/** Digits of the take number inside clip file names (two at most 99). */
const TAKE_NUMBER_DIGITS = 2;

/**
 * Names the server accepts for a clip or poster file: a line id, a
 * two-digit take number or the whole-line marker, then start and end
 * in centiseconds. Anything else is refused before a path is built.
 */
export const CLIP_NAME_PATTERN = /^[0-9A-Za-z]+-(?:[0-9]{2}|whole)-[0-9]{6}-[0-9]{6}\.(?:mp4|jpg)$/;

/**
 * One take as the page sees it.
 */
export interface PicksManifestTake {
  /** 1-based take number within its line. */
  n: number;
  /** Take start in proxy seconds, rounded to milliseconds. */
  start: number;
  /** Take end in proxy seconds, rounded to milliseconds. */
  end: number;
  /** Whether this is the agent's suggested take. */
  pick: boolean;
  /** Short fact about the take, shown under it on the page. */
  note: string;
  /** Transcript words spoken inside the take (by word midpoint). */
  text: string;
  /** Preview clip start in proxy seconds, handles added and clamped. */
  clip_start: number;
  /** Preview clip end in proxy seconds, handles added and clamped. */
  clip_end: number;
  /** Preview clip file name inside the clips folder. */
  clip_name: string;
  /** URL of the preview clip. */
  src: string;
}

/**
 * The whole-line preview clip of a line, covering all its takes and
 * the footage between them.
 */
export interface PicksManifestRegion {
  /** Region start in proxy seconds, pad added and clamped. */
  start: number;
  /** Region end in proxy seconds, pad added and clamped. */
  end: number;
  /** Region clip file name inside the clips folder. */
  clip_name: string;
  /** URL of the region clip. */
  src: string;
}

/**
 * One script line as the page sees it.
 */
export interface PicksManifestLine {
  /** Script line id. */
  id: string;
  /** The line as written in the script. */
  script: string;
  /** Whether the line may be left out of the reel. */
  optional: boolean;
  /** Takes in file order; may be empty. */
  takes: PicksManifestTake[];
  /** Whole-line clip, or null when the line has no takes. */
  region: PicksManifestRegion | null;
}

/**
 * One answer a question offers, as the page sees it.
 */
export interface PicksManifestOption {
  /** Option id, unique within its question. */
  id: string;
  /** Text shown next to the choice. */
  label: string;
  /** Longer text shown under the choice. */
  note: string;
  /** Whether this is the agent's suggested answer. */
  pick: boolean;
}

/**
 * One question the owner answers after the lines.
 */
export interface PicksManifestQuestion {
  /** Question id. */
  id: string;
  /** Question text as shown. */
  text: string;
  /** True when more than one option may be chosen. */
  multi: boolean;
  /** Answers in file order. */
  options: PicksManifestOption[];
}

/**
 * Everything the page, the clip renderer and the choices checks need.
 */
export interface PicksManifest {
  /** Page title and header. */
  title: string;
  /** Browser-draft key from the takes document. */
  key: string;
  /** Footage file name shown in the intro. */
  source: string;
  /** Intro text shown above the lines. */
  intro: string;
  /** Proxy duration in seconds the takes were clamped against. */
  duration: number;
  /** Seconds added before and after each take in its preview clip. */
  handles: number;
  /** Script lines in document order. */
  lines: PicksManifestLine[];
  /** Owner questions in document order. */
  questions: PicksManifestQuestion[];
}

/**
 * Formats one time as the zero-padded centisecond count clip names use.
 *
 * @param seconds - Time already rounded to milliseconds.
 * @returns Six digits, such as `001190` for 11.9 seconds.
 */
function centisecondsText(seconds: number): string {
  return String(Math.round(seconds * CENTISECONDS_PER_SECOND)).padStart(CENTISECOND_DIGITS, '0');
}

/**
 * Returns the transcript words whose midpoint lies inside a range, in
 * spoken order. Midpoint membership (the takepick rule) keeps a word
 * that straddles a take edge counted once, in the take holding its
 * middle.
 *
 * @param words - Timed transcript words in spoken order.
 * @param start - Range start in seconds.
 * @param end - Range end in seconds.
 * @returns The words inside the range.
 */
function wordsWithin(words: readonly TimedWord[], start: number, end: number): TimedWord[] {
  return words.filter(
    (word) => start <= (word.start + word.end) / 2 && (word.start + word.end) / 2 <= end,
  );
}

/**
 * Builds the manifest of one takes document.
 *
 * Every time is rounded to milliseconds first, so a clip name changes
 * exactly when its clip changes and a stale clip can never keep an
 * old name. Clip times clamp at zero and at the proxy duration; a
 * take ending past the duration is an input error instead, because
 * the document and the proxy then disagree about the footage.
 *
 * @param document - The validated takes document.
 * @param words - Transcript words for the take excerpts.
 * @param durationSeconds - Proxy duration in seconds.
 * @returns The manifest.
 * @throws {CutwrightError} `CR-E3701` when a take ends past the duration.
 */
export function buildPicksManifest(
  document: TakesDocument,
  words: readonly TimedWord[],
  durationSeconds: number,
): PicksManifest {
  const duration = roundSeconds(durationSeconds);
  const lines: PicksManifestLine[] = document.lines.map((line) => {
    const takes: PicksManifestTake[] = line.takes.map((take, index) => {
      const takeNumber = index + 1;
      const start = roundSeconds(take.start);
      const end = roundSeconds(take.end);
      if (end > duration) {
        throw inputError(
          `Line ${line.id}, take ${String(takeNumber)}: end ${String(end)} is past the proxy duration ${String(duration)} seconds.`,
          { lineId: line.id, takeNumber, end, duration },
        );
      }
      const clipStart = roundSeconds(Math.max(0, start - document.handles));
      const clipEnd = roundSeconds(Math.min(duration, end + document.handles));
      const clipName = `${line.id}-${String(takeNumber).padStart(TAKE_NUMBER_DIGITS, '0')}-${centisecondsText(clipStart)}-${centisecondsText(clipEnd)}.mp4`;
      return {
        n: takeNumber,
        start,
        end,
        pick: take.pick === true,
        note: take.note ?? '',
        text: wordsWithin(words, start, end)
          .map((word) => word.text)
          .join(' '),
        clip_start: clipStart,
        clip_end: clipEnd,
        clip_name: clipName,
        src: `${CLIPS_URL_PREFIX}${clipName}`,
      };
    });
    let region: PicksManifestRegion | null = null;
    if (takes.length > 0) {
      const regionStart = roundSeconds(
        Math.max(0, Math.min(...takes.map((take) => take.start)) - document.region_pad),
      );
      const regionEnd = roundSeconds(
        Math.min(duration, Math.max(...takes.map((take) => take.end)) + document.region_pad),
      );
      const regionClipName = `${line.id}-whole-${centisecondsText(regionStart)}-${centisecondsText(regionEnd)}.mp4`;
      region = {
        start: regionStart,
        end: regionEnd,
        clip_name: regionClipName,
        src: `${CLIPS_URL_PREFIX}${regionClipName}`,
      };
    }
    return {
      id: line.id,
      script: line.script,
      optional: line.optional === true,
      takes,
      region,
    };
  });
  return {
    title: document.title,
    key: document.key,
    source: document.source,
    intro: document.intro,
    duration,
    handles: roundSeconds(document.handles),
    lines,
    questions: (document.questions ?? []).map((question) => ({
      id: question.id,
      text: question.text,
      multi: question.multi === true,
      options: question.options.map((option) => ({
        id: option.id,
        label: option.label,
        note: option.note ?? '',
        pick: option.pick === true,
      })),
    })),
  };
}

/**
 * Returns every clip and poster file name the manifest uses.
 *
 * @param manifest - The manifest to read.
 * @returns Sorted unique file names, videos and posters together.
 */
export function manifestClipFiles(manifest: PicksManifest): string[] {
  const names = new Set<string>();
  for (const line of manifest.lines) {
    for (const take of line.takes) {
      names.add(take.clip_name);
      names.add(take.clip_name.replace(/\.mp4$/, '.jpg'));
    }
    if (line.region !== null) {
      names.add(line.region.clip_name);
      names.add(line.region.clip_name.replace(/\.mp4$/, '.jpg'));
    }
  }
  return [...names].sort();
}
