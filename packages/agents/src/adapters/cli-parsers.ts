/**
 * Narrows untrusted JSON output to a plain record, when it is one.
 *
 * @param value - Parsed JSON value from a CLI boundary.
 * @returns The record, or `undefined` for arrays and scalars.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reads one string field of a JSON record, or `undefined` when absent
 * or not a string. Parsers treat CLI output as boundary data.
 *
 * @param record - JSON record to read.
 * @param key - Field name.
 * @returns The string value, or `undefined`.
 */
export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value: unknown = record[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads one finite number field of a JSON record, or `undefined`.
 *
 * @param record - JSON record to read.
 * @param key - Field name.
 * @returns The number value, or `undefined`.
 */
export function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value: unknown = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Parses one JSON text into a record, or `undefined` when the text is
 * not a JSON object.
 *
 * @param text - CLI stdout to parse.
 * @returns The record, or `undefined`.
 */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * Parses JSON-lines CLI output (one event per line) into records,
 * skipping blank and unparsable lines, which partial final lines can be.
 *
 * @param text - CLI stdout with one JSON event per line.
 * @returns The parsed records in output order.
 */
export function jsonRecordsFromLines(text: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const record = parseJsonObject(line);
    if (record !== undefined) {
      records.push(record);
    }
  }
  return records;
}
