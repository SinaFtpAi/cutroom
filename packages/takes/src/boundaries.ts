import { ScriptFileSchema, expandScriptLines, normalizeScriptEntries } from '@cutroom/schema';
import type { ScriptLine } from '@cutroom/schema';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { inputError } from './finding.js';
import type { TimedWord } from './types.js';

/**
 * File boundaries of take matching (task P4.01): the aligned-words
 * transcript document and the `script.yaml` file, parsed with zod at
 * the boundary so impossible times never reach discovery or the
 * bridge score operation.
 */

/**
 * One aligned word as it crosses the transcript-file boundary: finite,
 * nonnegative times with a positive duration, the same rules the
 * Python bridge request enforces.
 */
const AlignedWordEntrySchema = z
  .looseObject({
    text: z.string(),
    start: z.number().nonnegative(),
    end: z.number().positive(),
  })
  .refine((word) => word.end > word.start, {
    error: 'An aligned word end must be after its start.',
  });

/** Transcript document as the align and transcribe tools write it. */
const TranscriptDocumentSchema = z.looseObject({
  segments: z
    .array(z.looseObject({ words: z.array(AlignedWordEntrySchema).optional() }))
    .optional(),
  words: z.array(AlignedWordEntrySchema).optional(),
});

/**
 * Reads aligned words from a parsed transcript document (the align or
 * transcribe JSON shape). Segment words win over the flat list when any
 * segment carries words, exactly like the takepick transcript reader:
 * the flat list can be regenerated downstream and drift from the
 * segments the bridge scores against.
 *
 * @param value - The parsed JSON document, untrusted at this boundary.
 * @returns The timed words in spoken order, blank texts dropped.
 * @throws {CutroomError} `CR-E3701` when the document shape or a word time is wrong.
 */
export function parseAlignedWords(value: unknown): TimedWord[] {
  const parsed = TranscriptDocumentSchema.safeParse(value);
  if (!parsed.success) {
    throw inputError('The words file is not a transcript document.', {
      issues: parsed.error.issues.slice(0, 5).map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  const segments = parsed.data.segments ?? [];
  const entries = segments.some((segment) => segment.words !== undefined)
    ? segments.flatMap((segment) => segment.words ?? [])
    : (parsed.data.words ?? []);
  const words: TimedWord[] = [];
  for (const entry of entries) {
    const text = entry.text.trim();
    if (text.length === 0) {
      continue;
    }
    words.push({ text, start: entry.start, end: entry.end });
  }
  words.sort((first, second) => first.start - second.start || first.end - second.end);
  return words;
}

/**
 * Reads and expands a `script.yaml` file text: YAML is parsed, the
 * entries validated against the script schema, string entries given
 * positional ids, and split parts expanded to flat picker lines.
 *
 * @param text - The script file content.
 * @returns The flat script lines matching works on.
 * @throws {CutroomError} `CR-E3701` for invalid YAML or schema violations.
 */
export function parseScriptYaml(text: string): ScriptLine[] {
  let raw: unknown;
  try {
    raw = parseYaml(text) as unknown;
  } catch (error) {
    throw inputError(
      'The script file is not valid YAML.',
      {
        detail: error instanceof Error ? error.message : 'unknown error',
      },
      error,
    );
  }
  const parsed = ScriptFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw inputError('The script file does not follow the script schema.', {
      issues: parsed.error.issues.slice(0, 5).map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return expandScriptLines(normalizeScriptEntries(parsed.data));
}
