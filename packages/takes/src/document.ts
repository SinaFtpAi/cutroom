import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

import { inputError } from './finding.js';
import { roundSeconds } from './types.js';
import type { MatchedLine, MatchedTake } from './types.js';

/**
 * The `edit/takes.yaml` document (task P4.01): presentation options,
 * the zod schema mirroring the takepick Python loader field for
 * field, and the builder that safe-parses what it built so an invalid
 * document fails here with `CR-E3701` instead of later in the picker.
 */

/** Takepick line ids: letters and digits only (its config loader). */
const TAKEPICK_LINE_ID_PATTERN = /^[0-9A-Za-z]+$/;

/** Most takes per line the takepick clip names allow (two digits). */
const MAX_TAKES_PER_LINE = 99;

/**
 * A required text field as the takepick loader reads it: the value is
 * kept exactly as written, but blank after trimming is rejected (the
 * loader's `Section.text` with no default). A `trim().min(1)` schema
 * would also silently rewrite accepted values instead.
 *
 * @param fieldName - Field name used in the error message.
 * @returns The string schema rejecting blank-after-trim values.
 */
function requiredTextField(fieldName: string) {
  return z.string().refine((value) => value.trim().length > 0, {
    error: `A ${fieldName} must not be blank.`,
  });
}

/**
 * Options naming the generated takes file: the presentation fields the
 * takepick loader requires, taken from the edit and its source files.
 */
export interface TakesDocumentOptions {
  /** Page title and header. */
  title: string;
  /** Browser-draft key: lowercase letters, digits and dashes. */
  key: string;
  /** Local picker port, 1024 to 65535. */
  port: number;
  /** Footage file shown in the intro (relative to the reel folder). */
  source: string;
  /** Proxy video path (relative to the reel folder). */
  proxy: string;
  /** Transcript or aligned-words path (relative to the reel folder). */
  transcript: string;
  /** Seconds added before and after each take in its preview clip. */
  handles: number;
  /** Seconds around all takes of a line in the whole-line clip. */
  regionPad: number;
  /** Free text shown above the lines. */
  intro: string;
}

/** One take of a `takes.yaml` line, in the takepick file format. */
const TakesDocumentTakeSchema = z
  .strictObject({
    start: z.number().nonnegative(),
    end: z.number().positive(),
    pick: z.boolean().optional(),
    note: z.string().optional(),
  })
  .refine((take) => take.end > take.start, {
    error: 'A take end must be after its start.',
  });

/**
 * A takepick line id at the YAML boundary: the Python loader accepts
 * a numeric id (`1` unquoted reads as a number) and keeps it as text,
 * while `3+4` style merged ids are not loadable at all.
 */
const TakesLineIdSchema = z.union([
  z.string().regex(TAKEPICK_LINE_ID_PATTERN),
  z
    .number()
    .int()
    .nonnegative()
    .transform((value) => String(value)),
]);

/** One line of a `takes.yaml` document, in the takepick file format. */
const TakesDocumentLineSchema = z
  .strictObject({
    id: TakesLineIdSchema,
    script: requiredTextField('script line'),
    optional: z.boolean().optional(),
    takes: z.array(TakesDocumentTakeSchema).max(MAX_TAKES_PER_LINE),
  })
  .refine((line) => line.takes.filter((take) => take.pick === true).length <= 1, {
    error: 'Only one take per line can have pick: true.',
  });

/** One answer a takepick question offers, in the takepick file format. */
const TakesDocumentOptionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  label: requiredTextField('option label'),
  note: z.string().optional(),
  pick: z.boolean().optional(),
});

/**
 * One question the owner answers after the lines, mirroring the
 * loader's `_questions`: a slug id, required text, at least two
 * options with unique ids, and at most one suggested pick unless the
 * question allows several answers (`multi`).
 */
const TakesDocumentQuestionSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]+$/),
    text: requiredTextField('question text'),
    multi: z.boolean().optional(),
    options: z.array(TakesDocumentOptionSchema).min(2),
  })
  .refine(
    (question) =>
      new Set(question.options.map((option) => option.id)).size === question.options.length,
    {
      error: 'Question option ids must be unique.',
    },
  )
  .refine(
    (question) =>
      question.multi === true ||
      question.options.filter((option) => option.pick === true).length <= 1,
    { error: 'Only one option can have pick: true unless multi is true.' },
  );

/**
 * A validated `edit/takes.yaml` document in the takepick format. The
 * shape mirrors the Python takepick config loader field for field
 * (unique line ids, at most 99 takes per line, one pick per line,
 * optional questions, `handles`/`region_pad` defaulted when absent,
 * required text never blank), so a generated file loads in the picker
 * unchanged, and a hand file the loader accepts parses here too.
 */
export const TakesDocumentSchema = z
  .strictObject({
    title: requiredTextField('title'),
    key: z.string().regex(/^[a-z0-9-]+$/),
    port: z.number().int().min(1024).max(65535),
    source: requiredTextField('source'),
    proxy: requiredTextField('proxy'),
    transcript: requiredTextField('transcript'),
    // The loader defaults these when absent (DEFAULT_HANDLES 0.4,
    // DEFAULT_REGION_PAD 2.0 in config.py), so parsing applies the
    // same defaults instead of rejecting a file that omits them.
    handles: z.number().nonnegative().default(0.4),
    region_pad: z.number().nonnegative().default(2),
    intro: requiredTextField('intro'),
    questions: z.array(TakesDocumentQuestionSchema).optional(),
    lines: z
      .array(TakesDocumentLineSchema)
      .min(1)
      .refine((lines) => new Set(lines.map((line) => line.id)).size === lines.length, {
        error: 'Takes line ids must be unique.',
      }),
  })
  .refine(
    (document) =>
      new Set((document.questions ?? []).map((question) => question.id)).size ===
      (document.questions ?? []).length,
    { error: 'Question ids must be unique.' },
  );

/**
 * Inferred takes-document type.
 */
export type TakesDocument = z.infer<typeof TakesDocumentSchema>;

/**
 * Chooses the suggested pick of a line: the best-scored timed take
 * (a later take wins a tie, per the take-picker skill: cleanest
 * wording, then the later take). Untimed takes are never suggested
 * while a scored timed take exists, because nobody has heard them
 * scored; a line with only untimed takes gets no suggestion.
 *
 * @param takes - The line's takes in start order.
 * @returns The take to mark `pick: true`, or undefined.
 */
function choosePickTake(takes: readonly MatchedTake[]): MatchedTake | undefined {
  const timed = takes.filter((take) => !take.wordsNotTimed);
  const scored = timed.filter((take) => take.score !== undefined);
  const pool = scored.length > 0 ? scored : timed;
  let best: MatchedTake | undefined;
  for (const take of pool) {
    if (best === undefined) {
      best = take;
      continue;
    }
    const takeScore = take.score ?? take.discoveryScore;
    const bestScore = best.score ?? best.discoveryScore;
    if (takeScore > bestScore || (takeScore === bestScore && take.start > best.start)) {
      best = take;
    }
  }
  return best;
}

/**
 * The picker note of one generated take: untimed takes are marked
 * "words not timed"; timed takes carry their bridge score reasons.
 *
 * @param take - The matched take.
 * @returns The note text, empty when there is nothing to say.
 */
function noteForTake(take: MatchedTake): string {
  if (take.wordsNotTimed) {
    return 'words not timed';
  }
  return take.reasons.join('; ');
}

/**
 * Builds the `takes.yaml` document for matched lines: times rounded
 * to milliseconds, takes in chronological order, one suggested pick
 * per line, and notes from the bridge scores. The built document is
 * safe-parsed against {@link TakesDocumentSchema} before it returns,
 * so invalid options, negative or collapsed times, duplicate line
 * ids and overlong take lists fail here with `CR-E3701`.
 *
 * @param options - Presentation fields from the edit and its sources.
 * @param lines - Matched (and usually scored) lines.
 * @returns The takes document in the takepick format.
 * @throws {CutroomError} `CR-E3701` when the built document is invalid.
 */
export function buildTakesDocument(
  options: TakesDocumentOptions,
  lines: readonly MatchedLine[],
): TakesDocument {
  const document = {
    title: options.title,
    key: options.key,
    port: options.port,
    source: options.source,
    proxy: options.proxy,
    transcript: options.transcript,
    handles: roundSeconds(options.handles),
    region_pad: roundSeconds(options.regionPad),
    intro: options.intro,
    lines: lines.map((line) => {
      const takes = [...line.takes].sort(
        (first, second) => first.start - second.start || first.end - second.end,
      );
      const pickTake = choosePickTake(takes);
      return {
        id: line.id,
        script: line.script,
        ...(line.optional ? { optional: true } : {}),
        takes: takes.map((take) => {
          const note = noteForTake(take);
          return {
            start: roundSeconds(take.start),
            end: roundSeconds(take.end),
            ...(take === pickTake ? { pick: true } : {}),
            ...(note.length > 0 ? { note } : {}),
          };
        }),
      };
    }),
  };
  const parsed = TakesDocumentSchema.safeParse(document);
  if (!parsed.success) {
    throw inputError('The generated takes document does not follow the takepick format.', {
      issues: parsed.error.issues.slice(0, 5).map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

/**
 * Renders a takes document as YAML text. Long lines stay on one line
 * (`lineWidth: 0`): script lines are long Persian sentences and folding
 * them across lines only hurts reading the generated file.
 *
 * @param document - The takes document.
 * @returns The YAML text, ending with a newline.
 */
export function renderTakesYaml(document: TakesDocument): string {
  return stringifyYaml(document, { indent: 2, lineWidth: 0 });
}

/**
 * Reads a `takes.yaml` text back through the document schema (the same
 * field rules the takepick Python loader enforces, numeric line ids
 * included).
 *
 * @param text - The takes file content.
 * @returns The validated document.
 * @throws {CutroomError} `CR-E3701` for invalid YAML or schema violations.
 */
export function parseTakesYaml(text: string): TakesDocument {
  let raw: unknown;
  try {
    raw = parseYaml(text) as unknown;
  } catch (error) {
    throw inputError(
      'The takes file is not valid YAML.',
      {
        detail: error instanceof Error ? error.message : 'unknown error',
      },
      error,
    );
  }
  const parsed = TakesDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    throw inputError('The takes file does not follow the takepick format.', {
      issues: parsed.error.issues.slice(0, 5).map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}
