import type { CheckRect, PageElement, PageFont, PageRun, PageSnapshot } from './types.js';

/**
 * Boundary parser for the snapshot JSON the browser extractor returns
 * (task P7.01, quality section 1: data crossing a process boundary is
 * validated before use). qa has no zod dependency, so the parser is a
 * small structural guard that rejects malformed values with a clear
 * message instead of trusting a browser response.
 */

/**
 * Narrows an unknown JSON value to a string-keyed record.
 *
 * @param value - Value to inspect.
 * @param label - Field path for the error message.
 * @returns The record.
 * @throws {Error} When the value is not a plain record.
 */
function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * Reads one string field from a record.
 *
 * @param record - Source record.
 * @param key - Field name.
 * @param label - Field path for the error message.
 * @returns The string value.
 * @throws {Error} When the field is not a string.
 */
function stringField(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string') {
    throw new Error(`${label}.${key} must be a string`);
  }
  return value;
}

/**
 * Reads one finite number field from a record.
 *
 * @param record - Source record.
 * @param key - Field name.
 * @param label - Field path for the error message.
 * @returns The number value.
 * @throws {Error} When the field is not a finite number.
 */
function numberField(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label}.${key} must be a finite number`);
  }
  return value;
}

/**
 * Reads one optional string field from a record.
 *
 * @param record - Source record.
 * @param key - Field name.
 * @param label - Field path for the error message.
 * @returns The string value, or undefined when absent.
 */
function optionalString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`${label}.${key} must be a string when present`);
  }
  return value;
}

/**
 * Parses one rectangle value.
 *
 * @param value - Raw rectangle.
 * @param label - Field path for the error message.
 * @returns The rectangle.
 */
function parseRect(value: unknown, label: string): CheckRect {
  const record = recordOf(value, label);
  return {
    x: numberField(record, 'x', label),
    y: numberField(record, 'y', label),
    width: numberField(record, 'width', label),
    height: numberField(record, 'height', label),
  };
}

/**
 * Parses one direction run.
 *
 * @param value - Raw run.
 * @param label - Field path for the error message.
 * @returns The run.
 */
function parseRun(value: unknown, label: string): PageRun {
  const record = recordOf(value, label);
  const dir = stringField(record, 'dir', label);
  if (dir !== 'ltr' && dir !== 'rtl') {
    throw new Error(`${label}.dir must be ltr or rtl`);
  }
  return {
    text: stringField(record, 'text', label),
    dir,
    x: numberField(record, 'x', label),
    lineY: numberField(record, 'lineY', label),
  };
}

/**
 * Parses one page element.
 *
 * @param value - Raw element.
 * @param label - Field path for the error message.
 * @returns The element.
 */
function parseElement(value: unknown, label: string): PageElement {
  const record = recordOf(value, label);
  const styleRecord = recordOf(record.style, `${label}.style`);
  const styleLabel = `${label}.style`;
  const direction = stringField(styleRecord, 'direction', styleLabel);
  if (direction !== 'ltr' && direction !== 'rtl') {
    throw new Error(`${styleLabel}.direction must be ltr or rtl`);
  }
  const isCaption = record.isCaption;
  if (typeof isCaption !== 'boolean') {
    throw new Error(`${label}.isCaption must be a boolean`);
  }
  const runsValue = record.runs;
  let runs: PageRun[] | undefined;
  if (runsValue !== undefined) {
    if (!Array.isArray(runsValue)) {
      throw new Error(`${label}.runs must be an array when present`);
    }
    runs = runsValue.map((run, index) => parseRun(run, `${label}.runs[${String(index)}]`));
  }
  const captionBoxId = optionalString(record, 'captionBoxId', label);
  return {
    selector: stringField(record, 'selector', label),
    text: stringField(record, 'text', label),
    rect: parseRect(record.rect, `${label}.rect`),
    overflowX: numberField(record, 'overflowX', label),
    overflowY: numberField(record, 'overflowY', label),
    style: {
      color: stringField(styleRecord, 'color', styleLabel),
      background: stringField(styleRecord, 'background', styleLabel),
      fontSizePx: numberField(styleRecord, 'fontSizePx', styleLabel),
      fontWeight: numberField(styleRecord, 'fontWeight', styleLabel),
      fontFamily: stringField(styleRecord, 'fontFamily', styleLabel),
      direction,
      unicodeBidi: stringField(styleRecord, 'unicodeBidi', styleLabel),
    },
    isCaption,
    ...(captionBoxId === undefined ? {} : { captionBoxId }),
    ...(runs === undefined ? {} : { runs }),
  };
}

/**
 * Parses one font entry.
 *
 * @param value - Raw font.
 * @param label - Field path for the error message.
 * @returns The font entry.
 */
function parseFont(value: unknown, label: string): PageFont {
  const record = recordOf(value, label);
  const selector = optionalString(record, 'selector', label);
  return {
    family: stringField(record, 'family', label),
    weight: stringField(record, 'weight', label),
    status: stringField(record, 'status', label),
    ...(selector === undefined ? {} : { selector }),
  };
}

/**
 * Validates the raw browser snapshot JSON and returns a typed
 * {@link PageSnapshot}.
 *
 * @param value - Value returned by the browser extractor.
 * @returns The typed snapshot.
 * @throws {Error} When any field is missing or has the wrong type.
 */
export function parsePageSnapshot(value: unknown): PageSnapshot {
  const record = recordOf(value, 'snapshot');
  const elementsValue = record.elements;
  const fontsValue = record.fonts;
  if (!Array.isArray(elementsValue)) {
    throw new Error('snapshot.elements must be an array');
  }
  if (!Array.isArray(fontsValue)) {
    throw new Error('snapshot.fonts must be an array');
  }
  return {
    page: stringField(record, 'page', 'snapshot'),
    frame: numberField(record, 'frame', 'snapshot'),
    width: numberField(record, 'width', 'snapshot'),
    height: numberField(record, 'height', 'snapshot'),
    elements: elementsValue.map((element, index) =>
      parseElement(element, `snapshot.elements[${String(index)}]`),
    ),
    fonts: fontsValue.map((font, index) => parseFont(font, `snapshot.fonts[${String(index)}]`)),
  };
}
