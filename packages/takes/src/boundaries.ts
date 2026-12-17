import { readFile } from 'node:fs/promises';

import {
  ScriptFileSchema,
  expandScriptLines,
  loadYamlWithSchema,
  normalizeScriptEntries,
} from '@cutwright/schema';
import type { ScriptLine } from '@cutwright/schema';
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
 * Python bridge request enforces — except the flagged zero-length
 * unplaced words `py/tools/align` emits (`aligned: false`,
 * `zero_length: true`, `end` not after `start`), which
 * {@link parseAlignedWords} accepts and filters out instead of
 * aborting take matching and picker startup. An unflagged collapsed
 * or reversed word is still malformed and rejected.
 */
const AlignedWordEntrySchema = z
  .looseObject({
    text: z.string(),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
    aligned: z.boolean().optional(),
    zero_length: z.boolean().optional(),
  })
  .refine(
    (word) =>
      word.end > word.start ||
      ((word.zero_length === true || word.aligned === false) && word.end <= word.start),
    {
      error: 'An aligned word end must be after its start.',
    },
  );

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
 * @throws {CutwrightError} `CR-E3701` when the document shape or a word time is wrong.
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
    // Flagged unplaced aligner words (zero length by the schema's
    // refine above) carry no usable time: drop them here, at the
    // boundary, so timed matching and bridge scoring never see them.
    if (entry.end <= entry.start) {
      continue;
    }
    words.push({ text, start: entry.start, end: entry.end });
  }
  words.sort((first, second) => first.start - second.start || first.end - second.end);
  return words;
}

/**
 * Reads the transcript words file a takes document names, failing with
 * a finding when the file is missing, unreadable, not JSON, or the
 * wrong shape. This is the one transcript reader: serve and page paths
 * call it so a broken transcript is reported, while validation-only
 * paths skip the transcript entirely instead of reading and swallowing.
 *
 * @param transcriptPath - Absolute transcript path.
 * @returns The timed words.
 * @throws {CutwrightError} `CR-E3701` naming the transcript file.
 */
export async function readTranscriptWordsFile(transcriptPath: string): Promise<TimedWord[]> {
  let text: string;
  try {
    text = await readFile(transcriptPath, 'utf8');
  } catch (error) {
    throw inputError(
      `The transcript ${transcriptPath} could not be read.`,
      { path: transcriptPath, detail: error instanceof Error ? error.message : 'unknown error' },
      error,
      'Regenerate the transcript named in takes.yaml, then run cutwright picks --open again.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw inputError(
      `The transcript ${transcriptPath} is not valid JSON.`,
      { path: transcriptPath },
      error,
      'Regenerate the transcript named in takes.yaml, then run cutwright picks --open again.',
    );
  }
  try {
    return parseAlignedWords(parsed);
  } catch (error) {
    throw inputError(
      `The transcript ${transcriptPath} does not hold aligned words.`,
      { path: transcriptPath },
      error,
      'Regenerate the transcript named in takes.yaml, then run cutwright picks --open again.',
    );
  }
}

/**
 * Reads and expands a `script.yaml` file text through the shared
 * schema loader (`loadYamlWithSchema`, the same one `cutwright lint`
 * uses), so a script fails here with the loader's file, line, column
 * and key-path locations and unknown-key suggestions instead of a
 * bare schema verdict; string entries are then given positional ids
 * and split parts expanded to flat picker lines. Environment
 * expansion is allowed nowhere in a script, matching lint.
 *
 * @param text - The script file content.
 * @param fileName - File name recorded in loader finding locations.
 * @returns The flat script lines matching works on.
 * @throws {CutwrightError} `CR-E3701` for invalid YAML or schema violations,
 *   with the loader findings (code, line, column, key path, hint) in its data.
 */
export function parseScriptYaml(text: string, fileName?: string): ScriptLine[] {
  const loaded = loadYamlWithSchema(text, ScriptFileSchema, {
    ...(fileName !== undefined ? { file: fileName } : {}),
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    throw inputError('The script file does not follow the script schema.', {
      issues: loaded.findings.slice(0, 5).map((item) => ({
        code: item.code,
        line: item.location.line,
        column: item.location.column,
        ...(item.location.keyPath !== undefined ? { keyPath: item.location.keyPath } : {}),
        message: item.message,
        hint: item.hint,
      })),
    });
  }
  return expandScriptLines(normalizeScriptEntries(loaded.data));
}
