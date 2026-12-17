import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { measureLevelWindowsDb, measureSilences } from '@cutwright/media';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { planSegmentsFromChoices } from '../src/cut-reel.js';
import type { CutReelChoiceInput } from '../src/cut-reel.js';

/**
 * Real-world cut-edge checks (task P4.03, `@real`): reel 15's saved
 * owner choices (`edit/choices.json`) go through the real measured
 * edge planner ({@link planSegmentsFromChoices}) against silences
 * and 20 ms level windows measured on the raw mic audio
 * (`audio/R15.wav`) and the stored aligned words
 * (`transcripts/R15-aligned.json`), and every planned
 * segment edge must pass the measured-silence proof. This is the
 * task's Done-when: "reel 15 choices produce segments whose edges
 * pass the checks". The measurement runs in memory and the test
 * writes nothing; fixtures stay under `$CUTWRIGHT_FIXTURES`.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** The owner's saved line choices on the picks page. */
const choicesPath = join(reel15Dir, 'edit/choices.json');
/** The stored aligned words (top-level word list carries the times). */
const alignedWordsPath = join(reel15Dir, 'transcripts/R15-aligned.json');
/** The raw mic audio every choice cuts from. */
const audioPath = join(reel15Dir, 'audio/R15.wav');
/** Whether every reel-15 fixture is on this machine. */
const fixturesPresent =
  existsSync(choicesPath) && existsSync(alignedWordsPath) && existsSync(audioPath);

/** One aligned word row of `R15-aligned.json`, as the aligner writes it. */
const AlignedWordSchema = z.looseObject({
  text: z.string(),
  start: z.number(),
  end: z.number(),
});

/** The aligned-words document: a duration plus its flat word list. */
const AlignedWordsDocumentSchema = z.looseObject({
  duration: z.number().positive(),
  words: z.array(AlignedWordSchema),
});

/** One saved line choice of `edit/choices.json` (skipped lines carry no range). */
const ChoiceEntrySchema = z.looseObject({
  choice: z.enum(['take', 'other', 'skip']),
  start: z.number().optional(),
  end: z.number().optional(),
});

/** The saved choices document: one entry per script line id. */
const ChoicesDocumentSchema = z.looseObject({
  lines: z.record(z.string(), ChoiceEntrySchema),
});

describe('cut-reel edges on reel 15 choices (@real)', () => {
  it.skipIf(!fixturesPresent)(
    'plans segments from the saved choices whose edges pass the silence proof',
    async () => {
      const choicesDocument = ChoicesDocumentSchema.parse(
        JSON.parse(readFileSync(choicesPath, 'utf8')) as unknown,
      );
      const alignedDocument = AlignedWordsDocumentSchema.parse(
        JSON.parse(readFileSync(alignedWordsPath, 'utf8')) as unknown,
      );
      const keptChoices: CutReelChoiceInput[] = Object.entries(choicesDocument.lines)
        .filter((entry) => entry[1].choice !== 'skip')
        .map(([lineId, entry]) => ({
          id: lineId,
          source: 'A',
          choice: entry.choice === 'other' ? 'other' : 'take',
          startSeconds: entry.start,
          endSeconds: entry.end,
        }));
      expect(keptChoices.length).toBeGreaterThan(0);

      // Silence and 20 ms level windows measured on the raw mic
      // audio with the house defaults the node proof itself uses
      // when no preset overrides them. The level windows are the
      // kit measurement: they resolve the ~40 ms gaps between
      // back-to-back takes and the measured decays behind
      // aligner-stretched word ends.
      const silenceReport = await measureSilences(audioPath);
      expect(silenceReport.spans.length).toBeGreaterThan(0);
      const levelWindowsDb = await measureLevelWindowsDb(audioPath);
      expect(levelWindowsDb.length).toBeGreaterThan(0);

      const planned = planSegmentsFromChoices(
        keptChoices,
        new Map([
          [
            'A',
            {
              silences: silenceReport.spans,
              levelWindowsDb,
              words: alignedDocument.words.map((word) => ({
                text: word.text,
                startSeconds: word.start,
                endSeconds: word.end,
              })),
              durationSeconds: alignedDocument.duration,
            },
          ],
        ]),
      );

      expect(planned.segments.map((segment) => segment.id)).toEqual(
        keptChoices.map((choice) => choice.id),
      );
      expect(
        planned.violations,
        `every reel 15 choice edge must sit in measured silence: ${JSON.stringify(planned.violations)}`,
      ).toEqual([]);
    },
    900_000,
  );
});
