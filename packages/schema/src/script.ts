import { z } from 'zod';

/**
 * The reel script file (`script.yaml`, architecture section 3.3): the
 * numbered lines a creator speaks, matched against the aligned words by
 * the `match-takes` node (task P4.01) and shown in the take picker.
 *
 * Two entry shapes are accepted. A plain string is one spoken line (the
 * shape the minimal examples and older edits already use); it receives
 * its positional id (`1`, `2`, ...) when normalized. An object entry
 * carries its own `id` and `text`, an `optional` flag for lines that may
 * be left out or unsigned lines that were never shot, and optional
 * `parts`: split parts of the line (reel 15 line 17 is either one whole
 * take or the parts 17a and 17b). Expansion keeps the whole line first,
 * then each part, parts optional by default, matching the hand-fixed
 * `takes.yaml` for reel 15.
 *
 * Two lines said in one breath are written as two ordinary entries (3
 * and 4 on reel 15); the matcher splits their shared take at the
 * boundary word. A merged id such as `3+4` is also accepted at script
 * input for one entry spoken as a single breath: expansion normalizes
 * it to the picker-compatible id `3plus4` (see {@link pickerLineId}),
 * keeping both components in order, so the takepick loader, clip
 * names and choices can address the merged line as one pick.
 */

/**
 * A script line id: letters and digits only, or a merged id joining
 * such components with `+` (`3+4`, said in one breath), so `+3`, `3+`
 * and `3++4` are not ids. Merged ids are input-only: expansion maps
 * them to picker-compatible ids (see {@link pickerLineId}). An
 * unquoted numeric id (`- id: 1` in YAML) arrives as a number; like
 * the takepick loader it is kept as its text form instead of failing,
 * because quoting every numeric id is a trap nobody reads in errors.
 */
export const ScriptLineIdSchema = z
  .union([
    z
      .string()
      .trim()
      .regex(
        /^[0-9A-Za-z]+(?:\+[0-9A-Za-z]+)*$/,
        'A script line id is letters and digits, or merged components joined with +, such as 3+4.',
      ),
    z
      .number()
      .int()
      .nonnegative()
      .transform((value) => String(value)),
  ])
  .describe(
    'Script line id: letters and digits such as 17a, or a merged id such as 3+4; an unquoted number keeps its text form.',
  );

/**
 * Maps a script line id to the id the picker (takes document, clip
 * names, choices) addresses it by: a plain id is unchanged, a merged
 * id joins its components with the word `plus` in order, so `3+4`
 * becomes `3plus4` and `3+4+5` becomes `3plus4plus5`. The grouping
 * survives normalization, and a collision with a literal `3plus4`
 * line is caught by the script file's expanded-id uniqueness check.
 *
 * @param scriptLineId - A validated script line id, merged or plain.
 * @returns The picker-compatible line id.
 */
export function pickerLineId(scriptLineId: string): string {
  return scriptLineId.split('+').join('plus');
}

/**
 * Inferred script-line-id type.
 */
export type ScriptLineId = z.infer<typeof ScriptLineIdSchema>;

/**
 * One split part of a script line: the part has its own id (such as
 * `17a`) and its own text. A part is optional by default when the line
 * is expanded, because the whole line can be picked instead; set
 * `optional: false` for a part that must be shot.
 */
export const ScriptPartSchema = z
  .strictObject({
    id: ScriptLineIdSchema.describe('Split part id, such as 17a or 17b.'),
    text: z.string().trim().min(1).describe('The part as written for the creator to speak.'),
    optional: z
      .boolean()
      .describe('Whether this part may be left out; defaults to true when the line expands.')
      .optional(),
  })
  .describe('One split part of a script line: its own id, text and optional flag.');

/**
 * Inferred split-part type.
 */
export type ScriptPart = z.infer<typeof ScriptPartSchema>;

/**
 * One script line: an id, the text as written, an optional flag, and
 * optional split parts (at least two parts when the field is present,
 * because a one-part split is just the line itself).
 */
export const ScriptLineSchema = z
  .strictObject({
    id: ScriptLineIdSchema.describe('Line id used by takes, choices and segments, such as 17a.'),
    text: z.string().trim().min(1).describe('The line as written for the creator to speak.'),
    optional: z
      .boolean()
      .describe('Whether this line may be left out of the reel or was not shot.')
      .optional(),
    parts: z
      .array(ScriptPartSchema.describe('One split part of this line.'))
      .min(2)
      .describe('Split parts of this line, such as 17a and 17b; the whole line stays pickable.')
      .optional(),
  })
  .describe('One script line: id, spoken text, optional flag and optional split parts.');

/**
 * Inferred script-line type.
 */
export type ScriptLine = z.infer<typeof ScriptLineSchema>;

/**
 * One entry of a script file: either a plain spoken line or a full
 * script-line object.
 */
export const ScriptEntrySchema = z
  .union([
    z.string().trim().min(1).describe('One spoken line, given its positional id when normalized.'),
    ScriptLineSchema.describe('One script line with its own id and text.'),
  ])
  .describe('One script entry: a plain spoken line or a full script-line object.');

/**
 * Inferred script-entry type.
 */
export type ScriptEntry = z.infer<typeof ScriptEntrySchema>;

/**
 * Normalizes script entries to script lines: a plain string becomes a
 * line with its positional id (`1` for the first entry, `2` for the
 * second, and so on); an object entry is kept as written. Absent
 * optional fields stay absent rather than becoming `undefined`.
 *
 * @param entries - Parsed script entries.
 * @returns The script lines, in file order.
 */
export function normalizeScriptEntries(entries: readonly ScriptEntry[]): ScriptLine[] {
  return entries.map((entry, index) => {
    if (typeof entry === 'string') {
      return { id: String(index + 1), text: entry };
    }
    return entry;
  });
}

/**
 * Expands script lines to the flat picker lines take matching works on:
 * a line without parts stays as it is; a line with parts yields the
 * whole line first (without its parts), then each part as its own line,
 * optional unless the part says otherwise. This is the reel 15 line 17
 * shape: pick the whole line, or leave it out and pick 17a and 17b.
 *
 * @param lines - Normalized script lines.
 * @returns The flat lines, in reading order.
 */
export function expandScriptLines(lines: readonly ScriptLine[]): ScriptLine[] {
  const expanded: ScriptLine[] = [];
  for (const line of lines) {
    // Every emitted id is picker-compatible: a merged `3+4` (whole
    // line or part) becomes `3plus4` here, the one normalization
    // point every matcher and picker path passes through.
    const linePickerId = pickerLineId(line.id);
    if (line.parts === undefined) {
      expanded.push(linePickerId === line.id ? line : { ...line, id: linePickerId });
      continue;
    }
    expanded.push(
      line.optional === undefined
        ? { id: linePickerId, text: line.text }
        : { id: linePickerId, text: line.text, optional: line.optional },
    );
    for (const part of line.parts) {
      expanded.push({
        id: pickerLineId(part.id),
        text: part.text,
        optional: part.optional ?? true,
      });
    }
  }
  return expanded;
}

/**
 * The script file: a non-empty list of entries whose expanded ids are
 * unique. The uniqueness check runs on the expanded ids, so a part id
 * colliding with another line (or a positional id colliding with an
 * explicit one) is rejected here rather than confusing the picker.
 */
export const ScriptFileSchema = z
  .array(ScriptEntrySchema.describe('One script entry: a plain line or a full script line.'))
  .min(1)
  .refine(
    (entries) => {
      const ids = expandScriptLines(normalizeScriptEntries(entries)).map((line) => line.id);
      return new Set(ids).size === ids.length;
    },
    {
      error: 'Script line ids must be unique after expanding split parts and positional ids.',
    },
  )
  .describe('The reel script: numbered spoken lines with ids, text and optional split parts.');

/**
 * Inferred script-file type: the entries as written, before
 * normalization. Use {@link normalizeScriptEntries} and
 * {@link expandScriptLines} to reach the flat lines matching works on.
 */
export type ScriptFile = z.infer<typeof ScriptFileSchema>;
