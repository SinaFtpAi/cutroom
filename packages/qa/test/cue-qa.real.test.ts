import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runCueQa } from '../src/cue-qa.js';
import type { CueQaCue, CueQaWord } from '../src/cue-qa.js';

/**
 * Real-world cue QA on migrated reels 10 to 15 (task P5.03 done-when,
 * `@real`): the Studio stage data of every Sina series reel from 10 to
 * 15 is migrated into Cutwright cues and run through `runCueQa`, which
 * must come back with zero findings.
 *
 * Fixture source: `$CUTWRIGHT_FIXTURES/creators/sina/reels/<reel>/stage/`
 * (`data.js` timeline + aligned words, `scenes.js` anchors), the reels
 * `fixtures.manifest.yaml` lists as RW-5 (10), RW-3 (11), RW-6 (13),
 * RW-2 (14), and RW-1 (15), plus reel 12, which the manifest does not
 * list separately. Fixtures stay outside the repo
 * (`plan/testing.md` section 5); a missing reel skips its case like
 * the other `@real` suites.
 *
 * Migration semantics (the `cutwright migrate` command lands in P9.03,
 * so this harness states the rules it will need):
 * - Segment cues: one cue per kept timeline segment at its start
 *   frame, on every reel.
 * - Word cues: reels 10, 14, and 15 anchor scene props with
 *   `name: T(sourceSeconds)` in `scenes.js`. `T()` maps source
 *   seconds into the kept segment containing them (the formula is
 *   replicated here from the `scenes.js` header, gate tolerance and
 *   clamp included); anchors whose segment is not in this cut are
 *   variant-gated in Studio and migrate to nothing. When the
 *   aligned word nearest the anchor second starts within one frame
 *   of the `T()` frame, the cue migrates as that word anchor (exact
 *   text, segment, occurrence); otherwise it migrates as the
 *   absolute frame `T()` produced, because the anchor deliberately
 *   lands between words (reel 15 `l4_70` fires mid-word).
 * - Reels 11 to 13 drive scenes from segment starts, so they
 *   migrate segment cues only.
 * - Layer is `front` for every migrated scene cue and overlap on it
 *   is allowed: series props coexist on the band by design, and the
 *   per-block layer assignment lands with the P5.06/P5.07 port.
 *   Durations are a nominal one second; QA here proves timing.
 *
 * File-size reason (quality section 1): the fixture narrowing, the
 * `T()` replication, and the per-reel assertions stay in this one
 * harness because they are one migration definition; splitting them
 * would scatter the semantics a reader must check against Studio.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';

/** Sina series reels 10 to 15, by Studio folder name. */
const REEL_FOLDERS = [
  '10-tl-database',
  '11-1110-engineer',
  '12-dont-say-yes',
  '13-52-minutes',
  '14-ram-307-to-8',
  '15-twenty-times-faster',
] as const;

/**
 * Word-anchored cues the migration must produce per reel, counted from
 * the verified fixtures: reels 10, 14, and 15 anchor scene props with
 * `T()` in `scenes.js`; reels 11 to 13 are segment-driven only. Pinning
 * the exact count keeps a broken anchor regex or `T()` replication
 * (which would migrate zero scene anchors) from passing vacuously.
 * Update a count only when the fixture scenes change on purpose.
 */
const EXPECTED_WORD_ANCHORED_COUNTS: Readonly<Record<(typeof REEL_FOLDERS)[number], number>> = {
  '10-tl-database': 57,
  '11-1110-engineer': 0,
  '12-dont-say-yes': 0,
  '13-52-minutes': 0,
  '14-ram-307-to-8': 79,
  '15-twenty-times-faster': 75,
};

/** One `T(sourceSeconds)` anchor line in a `scenes.js` anchors block. */
const SCENE_ANCHOR_PATTERN = /(\w+):\s*T\(([0-9.]+)\)/g;

/** One kept timeline segment from `data.js`, in reel frames. */
interface MigratedSegment {
  /** Segment id, such as `L04`. */
  id: string;
  /** First frame of the segment, inclusive. */
  startFrame: number;
  /** First frame after the segment, exclusive. */
  endFrame: number;
  /** Segment start in source seconds, for `T()` mapping. */
  sourceInSeconds: number;
}

/** One aligned word from `data.js`, in source and reel seconds. */
interface MigratedWord {
  /** Segment the word was spoken in, such as `L04`. */
  segmentId: string;
  /** Word text exactly as aligned. */
  text: string;
  /** Word start in reel seconds. */
  startSeconds: number;
  /** Word end in reel seconds. */
  endSeconds: number;
  /** Word start in source seconds, for `T()` anchor matching. */
  sourceSeconds: number;
}

/** Everything one reel's migration reads from its stage folder. */
interface MigratedReel {
  /** Timeline rate in frames per second (integer in every fixture). */
  fps: number;
  /** Kept segments in timeline order. */
  segments: MigratedSegment[];
  /** Aligned words in timeline order. */
  words: MigratedWord[];
  /** `scenes.js` source text. */
  scenesText: string;
}

/**
 * Narrows one unknown JSON value to a record, failing with the label
 * of the fixture field that broke instead of a type-error stack.
 *
 * @param value - Value to narrow.
 * @param label - Fixture field path, for the failure message.
 * @returns The record.
 */
function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected ${label} to be an object in the Studio fixture`);
  }
  return value as Record<string, unknown>;
}

/**
 * Reads one finite number field from a fixture record.
 *
 * @param record - Record holding the field.
 * @param key - Field name.
 * @param label - Fixture field path, for the failure message.
 * @returns The number.
 */
function numberField(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`expected ${label} to be a finite number in the Studio fixture`);
  }
  return value;
}

/**
 * Reads one string field from a fixture record.
 *
 * @param record - Record holding the field.
 * @param key - Field name.
 * @param label - Fixture field path, for the failure message.
 * @returns The string.
 */
function stringField(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`expected ${label} to be a non-empty string in the Studio fixture`);
  }
  return value;
}

/**
 * Reads one array field from a fixture record.
 *
 * @param record - Record holding the field.
 * @param key - Field name.
 * @param label - Fixture field path, for the failure message.
 * @returns The array entries.
 */
function arrayField(record: Record<string, unknown>, key: string, label: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new Error(`expected ${label} to be a list in the Studio fixture`);
  }
  return value;
}

/**
 * Loads one reel's stage data: the `window.DATA` JSON from `data.js`
 * (timeline and aligned words) plus the `scenes.js` source.
 *
 * @param reelFolder - Studio reel folder name, such as `15-twenty-times-faster`.
 * @returns The migrated-reel inputs.
 */
function loadReel(reelFolder: string): MigratedReel {
  const stageDir = join(fixturesRoot, 'creators/sina/reels', reelFolder, 'stage');
  const dataText = readFileSync(join(stageDir, 'data.js'), 'utf8');
  const document: unknown = JSON.parse(
    dataText
      .slice(dataText.indexOf('=') + 1)
      .trim()
      .replace(/;$/, ''),
  );
  const data = recordOf(document, 'window.DATA');
  const timeline = recordOf(data.timeline, 'timeline');
  const fps = numberField(timeline, 'fps', 'timeline.fps');
  const segments = arrayField(timeline, 'segments', 'timeline.segments').map((entry, index) => {
    const segment = recordOf(entry, `timeline.segments[${String(index)}]`);
    return {
      id: stringField(segment, 'id', `timeline.segments[${String(index)}].id`),
      startFrame: numberField(segment, 'f0', `timeline.segments[${String(index)}].f0`),
      endFrame: numberField(segment, 'f1', `timeline.segments[${String(index)}].f1`),
      sourceInSeconds: numberField(segment, 'src_in', `timeline.segments[${String(index)}].src_in`),
    };
  });
  const sourceInBySegment = new Map(
    segments.map((segment) => [segment.id, segment.sourceInSeconds]),
  );
  const words = arrayField(data, 'words', 'words').map((entry, index) => {
    const word = recordOf(entry, `words[${String(index)}]`);
    const segmentId = stringField(word, 'seg', `words[${String(index)}].seg`);
    const startSeconds = numberField(word, 'start', `words[${String(index)}].start`);
    // Reels 10, 14, and 15 store each word's source second (`src`);
    // the segment-driven reels 11 to 13 derive it from the segment.
    const storedSource = word.src;
    const segmentSourceIn = sourceInBySegment.get(segmentId);
    if (typeof storedSource !== 'number' && segmentSourceIn === undefined) {
      throw new Error(
        `expected words[${String(index)}].src or a segment for ${segmentId} in the Studio fixture`,
      );
    }
    return {
      segmentId,
      text: stringField(word, 'text', `words[${String(index)}].text`),
      startSeconds,
      endSeconds: numberField(word, 'end', `words[${String(index)}].end`),
      sourceSeconds:
        typeof storedSource === 'number' ? storedSource : (segmentSourceIn ?? 0) + startSeconds,
    };
  });
  return { fps, segments, words, scenesText: readFileSync(join(stageDir, 'scenes.js'), 'utf8') };
}

/**
 * Replicates the Studio `T()` source-seconds map from a `scenes.js`
 * header: the segment whose source span contains the second (with
 * the same 0.04 s gate tolerance) owns the anchor, clamped into its
 * frame span. Returns undefined for variant-gated anchors whose
 * segment is not in this cut (`T()` returns -999999 there).
 *
 * @param reel - Migrated reel inputs.
 * @param sourceSeconds - Anchor time in source seconds.
 * @returns The segment and frame `T()` produces, or undefined.
 */
function studioFrameAt(
  reel: MigratedReel,
  sourceSeconds: number,
): { segment: MigratedSegment; frame: number } | undefined {
  for (const segment of reel.segments) {
    const durationSeconds = (segment.endFrame - segment.startFrame) / reel.fps;
    if (
      sourceSeconds >= segment.sourceInSeconds - 0.04 &&
      sourceSeconds <= segment.sourceInSeconds + durationSeconds + 0.04
    ) {
      const frame = Math.round((sourceSeconds - segment.sourceInSeconds) * reel.fps);
      return {
        segment,
        frame: Math.min(
          Math.max(segment.startFrame + frame, segment.startFrame),
          segment.endFrame - 1,
        ),
      };
    }
  }
  return undefined;
}

/**
 * Migrates one reel's stage data into QA cues: segment-start cues for
 * every kept segment, plus word or frame cues for every `scenes.js`
 * `T()` anchor that survives the variant gate.
 *
 * @param reel - Migrated reel inputs.
 * @returns The cues, the QA word list, and how many cues anchored to words.
 */
function migrateReel(reel: MigratedReel): {
  cues: CueQaCue[];
  words: CueQaWord[];
  wordAnchoredCount: number;
} {
  const words: CueQaWord[] = reel.words.map((word) => ({
    segmentId: word.segmentId,
    text: word.text,
    startFrame: Math.round(word.startSeconds * reel.fps),
    endFrame: Math.round(word.endSeconds * reel.fps),
  }));
  const cues: CueQaCue[] = reel.segments.map((segment) => ({
    block: segment.id,
    layer: 'front',
    startFrame: segment.startFrame,
    endFrame: segment.startFrame + reel.fps,
    anchor: { kind: 'segment', segmentId: segment.id },
  }));
  let wordAnchoredCount = 0;
  for (const match of reel.scenesText.matchAll(SCENE_ANCHOR_PATTERN)) {
    const anchorName = match[1] ?? '';
    const anchorSeconds = Number(match[2]);
    const located = studioFrameAt(reel, anchorSeconds);
    if (located === undefined) {
      continue;
    }
    const segmentWords = reel.words.filter((word) => word.segmentId === located.segment.id);
    let nearest: MigratedWord | undefined;
    for (const word of segmentWords) {
      if (
        nearest === undefined ||
        Math.abs(word.sourceSeconds - anchorSeconds) <
          Math.abs(nearest.sourceSeconds - anchorSeconds)
      ) {
        nearest = word;
      }
    }
    const wordFrame =
      nearest === undefined ? undefined : Math.round(nearest.startSeconds * reel.fps);
    if (
      nearest !== undefined &&
      wordFrame !== undefined &&
      Math.abs(located.frame - wordFrame) <= 1
    ) {
      const matches = segmentWords.filter((word) => word.text === nearest.text);
      const occurrence = matches.indexOf(nearest);
      cues.push({
        block: anchorName,
        layer: 'front',
        startFrame: located.frame,
        endFrame: located.frame + reel.fps,
        anchor: {
          kind: 'word',
          segmentId: located.segment.id,
          word: nearest.text,
          occurrence,
        },
      });
      wordAnchoredCount += 1;
    } else {
      cues.push({
        block: anchorName,
        layer: 'front',
        startFrame: located.frame,
        endFrame: located.frame + reel.fps,
        anchor: { kind: 'frame' },
      });
    }
  }
  return { cues, words, wordAnchoredCount };
}

describe('cue QA on migrated reels 10 to 15 (@real)', () => {
  for (const reelFolder of REEL_FOLDERS) {
    const stageDir = join(fixturesRoot, 'creators/sina/reels', reelFolder, 'stage');
    const fixturesPresent =
      existsSync(join(stageDir, 'data.js')) && existsSync(join(stageDir, 'scenes.js'));
    it.skipIf(!fixturesPresent)(
      `passes cue QA on migrated reel ${reelFolder} cue set`,
      () => {
        const reel = loadReel(reelFolder);
        const { cues, words, wordAnchoredCount } = migrateReel(reel);
        const expectedWordAnchoredCount = EXPECTED_WORD_ANCHORED_COUNTS[reelFolder];
        expect(wordAnchoredCount, `reel ${reelFolder} must migrate its pinned word anchors`).toBe(
          expectedWordAnchoredCount,
        );
        if (expectedWordAnchoredCount > 0) {
          expect(wordAnchoredCount).toBeGreaterThan(0);
          expect(cues.length).toBeGreaterThan(reel.segments.length);
        } else {
          expect(cues.length).toBe(reel.segments.length);
        }
        expect(words.length).toBeGreaterThan(0);
        const findings = runCueQa(cues, { words, allowOverlappingLayers: ['front'] });
        expect(
          findings,
          `reel ${reelFolder}: ${String(wordAnchoredCount)} word-anchored cues migrated; findings: ${findings.map((item) => `${item.code} ${item.message}`).join(' | ')}`,
        ).toEqual([]);
      },
      120_000,
    );
  }
});
