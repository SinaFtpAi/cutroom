import type { PicksManifest } from './manifest.js';

/**
 * The plain choices read table (task P4.02, split from `choices.ts`):
 * the takepick tables `cutwright picks --read` prints, one row per
 * manifest line and question. Kept apart from validation and the
 * store so each file stays one concern; `choices.ts` re-exports
 * {@link renderChoicesTable} for existing callers.
 */

/** Cell shown for a missing value in the read table. */
const EMPTY_CELL = '-';
/** Decimals in the read table times (seconds, as the page writes them). */
const TIME_DECIMALS = 2;

/**
 * Reads a JSON number as a number, or undefined for anything else. A
 * boolean is not a number, matching the Python validator.
 *
 * @param value - The decoded value.
 * @returns The number, or undefined.
 */
export function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Reads a plain object from decoded JSON, or an empty record when the
 * value is missing or not an object (the table reader behaviour).
 *
 * @param value - The decoded value.
 * @param key - The key to read.
 * @returns The nested object, or an empty record.
 */
function mappingValue(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const nested = (value as Record<string, unknown>)[key];
  return typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : {};
}

/**
 * Formats one raw saved value as one table cell: strings with white
 * space runs collapsed, integers as digits, everything else a dash.
 *
 * @param value - The decoded value.
 * @returns The cell text.
 */
function cellText(value: unknown): string {
  if (typeof value === 'string') {
    return value
      .split(/\s+/)
      .filter((part) => part.length > 0)
      .join(' ');
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return String(value);
  }
  return EMPTY_CELL;
}

/**
 * Formats one raw time value for the read table: two decimals, or a
 * dash when it is missing or not a number.
 *
 * @param value - The decoded value.
 * @returns The cell text.
 */
function timeText(value: unknown): string {
  const seconds = numberValue(value);
  return seconds === undefined ? EMPTY_CELL : seconds.toFixed(TIME_DECIMALS);
}

/**
 * Lays out a table with columns padded to the widest cell.
 *
 * @param header - Column names.
 * @param rows - Row cells in header order.
 * @returns The table text.
 */
function formatTable(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const allRows = [header, ...rows];
  const widths = header.map((_, column) =>
    Math.max(...allRows.map((row) => (row[column] ?? '').length)),
  );
  return allRows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join(' | ')
        .trimEnd(),
    )
    .join('\n');
}

/**
 * Formats the saved choices as the plain tables `cutwright picks
 * --read` prints: one row per manifest line, then one per question
 * when the document has questions. Missing parts show a dash, so a
 * partly saved file still reads.
 *
 * @param manifest - The manifest setting row order.
 * @param saved - The decoded saved choices (any JSON value).
 * @returns The tables as text, blocks separated by a blank line.
 */
export function renderChoicesTable(manifest: PicksManifest, saved: unknown): string {
  const lines = mappingValue(saved, 'lines');
  const answers = mappingValue(saved, 'answers');
  const lineRows = manifest.lines.map((line) => {
    const entry = lines[line.id];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return [line.id, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL, EMPTY_CELL];
    }
    const record = entry as Record<string, unknown>;
    const start = numberValue(record.start);
    const end = numberValue(record.end);
    const length =
      start !== undefined && end !== undefined ? (end - start).toFixed(TIME_DECIMALS) : EMPTY_CELL;
    return [
      line.id,
      cellText(record.choice),
      cellText(record.take),
      timeText(record.start),
      timeText(record.end),
      length,
      cellText(record.note),
    ];
  });
  const blocks = [
    formatTable(['id', 'choice', 'take', 'start', 'end', 'length', 'note'], lineRows),
  ];
  if (manifest.questions.length > 0) {
    const questionRows = manifest.questions.map((question) => {
      const entry = answers[question.id];
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        return [question.id, EMPTY_CELL, EMPTY_CELL];
      }
      const record = entry as Record<string, unknown>;
      const chosen = Array.isArray(record.options)
        ? record.options.map((option) => cellText(option)).join(', ')
        : EMPTY_CELL;
      return [question.id, chosen, cellText(record.note)];
    });
    blocks.push(formatTable(['question', 'chosen option ids', 'note'], questionRows));
  }
  return blocks.join('\n\n');
}
