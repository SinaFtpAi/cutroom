import { ScriptFileSchema } from '@cutwright/schema';
import type { ScriptLine } from '@cutwright/schema';

/**
 * Pure line operations for the script editor (task P10.05): minting
 * the next line id, and the immutable edits the editor applies on
 * every keystroke. Ids stay stable while text changes, because
 * takes, choices and segments address lines by id (`script.yaml`
 * ids survive editing; only the text is the person's to fix).
 */

/**
 * The expanded ids a line already claims: its own id plus every
 * split-part id, with merged ids in picker form, matching the
 * uniqueness rule of `ScriptFileSchema`.
 *
 * @param lines - The script lines.
 * @returns The claimed ids.
 */
function claimedIds(lines: readonly ScriptLine[]): Set<string> {
  const claimed = new Set<string>();
  for (const line of lines) {
    claimed.add(line.id.split('+').join('plus'));
    for (const part of line.parts ?? []) {
      claimed.add(part.id.split('+').join('plus'));
    }
  }
  return claimed;
}

/**
 * The smallest unused positive integer as a line id string, so a
 * new line slots into the numbering a person reads (1, 2, 3, ...)
 * instead of appending past the largest id a split part claimed.
 *
 * @param lines - The current script lines.
 * @returns The next free positional id.
 */
export function nextScriptLineId(lines: readonly ScriptLine[]): string {
  const claimed = claimedIds(lines);
  let candidate = 1;
  while (claimed.has(String(candidate))) {
    candidate += 1;
  }
  return String(candidate);
}

/**
 * Replaces the text of one line, keeping its id, optional flag and
 * split parts. An out-of-range index returns the lines unchanged.
 *
 * @param lines - The current script lines.
 * @param index - The line position to edit.
 * @param text - The new line text as typed.
 * @returns The next lines.
 */
export function updateScriptLineText(
  lines: ScriptLine[],
  index: number,
  text: string,
): ScriptLine[] {
  const line = lines[index];
  if (line === undefined) {
    return lines;
  }
  return lines.map((candidate, candidateIndex) =>
    candidateIndex === index ? { ...candidate, text } : candidate,
  );
}

/**
 * Sets or clears one line's optional flag. Clearing removes the key
 * so an absent flag stays absent, like the schema writes it. An
 * out-of-range index returns the lines unchanged.
 *
 * @param lines - The current script lines.
 * @param index - The line position to toggle.
 * @param optional - Whether the line may be left out.
 * @returns The next lines.
 */
export function withScriptLineOptional(
  lines: ScriptLine[],
  index: number,
  optional: boolean,
): ScriptLine[] {
  const line = lines[index];
  if (line === undefined) {
    return lines;
  }
  return lines.map((candidate, candidateIndex) => {
    if (candidateIndex !== index) {
      return candidate;
    }
    if (optional) {
      return { ...candidate, optional: true };
    }
    // Clearing removes the key so an absent flag stays absent.
    const cleared: ScriptLine = { ...candidate };
    delete cleared.optional;
    return cleared;
  });
}

/**
 * Appends one empty line with the next free positional id, ready
 * for the editor to type into.
 *
 * @param lines - The current script lines.
 * @returns The next lines, one longer.
 */
export function withAddedScriptLine(lines: readonly ScriptLine[]): ScriptLine[] {
  return [...lines, { id: nextScriptLineId(lines), text: '' }];
}

/**
 * Removes one line by position. An out-of-range index returns the
 * lines unchanged.
 *
 * @param lines - The current script lines.
 * @param index - The line position to remove.
 * @returns The next lines.
 */
export function withoutScriptLine(lines: ScriptLine[], index: number): ScriptLine[] {
  if (lines[index] === undefined) {
    return lines;
  }
  return lines.filter((_, candidateIndex) => candidateIndex !== index);
}

/**
 * Whether the lines would pass the script schema as written: at
 * least one line, every line has text, and expanded ids are
 * unique. The editor saves only when this holds, so the server
 * never sees a script its own schema refuses.
 *
 * @param lines - The script lines as edited.
 * @returns True when the lines are a valid script file.
 */
export function scriptLinesAreValid(lines: readonly ScriptLine[]): boolean {
  return ScriptFileSchema.safeParse(lines).success;
}
