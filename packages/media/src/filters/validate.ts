import type { Rate } from '@cutroom/core';

import { escapeFilterValue } from './escape.js';
import { invalidFilterArgumentError } from './errors.js';

/**
 * Internal validation and formatting helpers shared by the filter
 * builders. Every helper either returns a clean ffmpeg argument string
 * or throws `CR-E3003` with a message naming the offending value (task
 * P2.03). Option objects are parsed-data boundaries inside the engine,
 * so, like core's time helpers, they are validated here on entry and
 * trusted afterwards.
 */

/**
 * Builds the rejection for one invalid argument value.
 *
 * @param label - Argument name for the message, for example `scale width`.
 * @param expectation - What the value must be, as a sentence fragment.
 * @param value - Offending value, rendered into the message.
 * @returns The error to throw.
 */
function invalidValueError(label: string, expectation: string, value: unknown): Error {
  return invalidFilterArgumentError(
    `${label} must be ${expectation}; got ${String(value)}.`,
    `Pass ${label} as ${expectation}.`,
  );
}

/**
 * Formats a finite number for a filter argument using the shortest
 * round-trip decimal form, normalising negative zero to `0`.
 *
 * @param value - Number to format.
 * @param label - Argument name for error messages.
 * @returns The formatted number.
 * @throws {CutroomError} `CR-E3003` when the value is not a finite number.
 */
export function formatFilterNumber(value: number, label: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidFilterArgumentError(
      `${label} must be a finite number; got ${String(value)}.`,
      `Pass a finite number for ${label}.`,
    );
  }
  return String(value === 0 ? 0 : value);
}

/**
 * Formats a whole frame/sample count argument.
 *
 * @param value - Count to format.
 * @param label - Argument name for error messages.
 * @returns The formatted integer.
 * @throws {CutroomError} `CR-E3003` when the value is not a whole number.
 */
export function formatInteger(value: number, label: string): string {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalidValueError(label, 'a whole number', value);
  }
  return String(value === 0 ? 0 : value);
}

/**
 * Formats a whole-number argument that must be above zero.
 *
 * @param value - Count to format.
 * @param label - Argument name for error messages.
 * @returns The formatted integer.
 * @throws {CutroomError} `CR-E3003` when the value is not a positive whole number.
 */
export function formatPositiveInteger(value: number, label: string): string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw invalidValueError(label, 'a positive whole number', value);
  }
  return String(value);
}

/**
 * Formats a whole-number argument that must be zero or above.
 *
 * @param value - Count to format.
 * @param label - Argument name for error messages.
 * @returns The formatted integer.
 * @throws {CutroomError} `CR-E3003` when the value is not a whole number at or above zero.
 */
export function formatNonNegativeInteger(value: number, label: string): string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidValueError(label, 'a whole number greater than or equal to 0', value);
  }
  return String(value === 0 ? 0 : value);
}

/**
 * Formats a whole-number argument inside an inclusive range. The bounds
 * are the ranges ffmpeg itself documents for the option, so a value
 * ffmpeg would reject with an opaque graph error fails here instead.
 *
 * @param value - Count to format.
 * @param min - Smallest allowed value.
 * @param max - Largest allowed value.
 * @param label - Argument name for error messages.
 * @returns The formatted integer.
 * @throws {CutroomError} `CR-E3003` when the value is not a whole number in range.
 */
export function formatIntegerInRange(
  value: number,
  min: number,
  max: number,
  label: string,
): string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalidValueError(label, `a whole number from ${String(min)} to ${String(max)}`, value);
  }
  return String(value);
}

/**
 * Formats a finite number inside an inclusive range (ffmpeg's own
 * documented range for the option).
 *
 * @param value - Number to format.
 * @param min - Smallest allowed value.
 * @param max - Largest allowed value.
 * @param label - Argument name for error messages.
 * @returns The formatted number.
 * @throws {CutroomError} `CR-E3003` when the value is not finite or is out of range.
 */
export function formatNumberInRange(
  value: number,
  min: number,
  max: number,
  label: string,
): string {
  const formatted = formatFilterNumber(value, label);
  if (value < min || value > max) {
    throw invalidValueError(
      label,
      `a number from ${String(min)} to ${String(max)} (the range ffmpeg accepts)`,
      value,
    );
  }
  return formatted;
}

/**
 * Formats a finite number that must be above zero (durations, factors).
 *
 * @param value - Number to format.
 * @param label - Argument name for error messages.
 * @returns The formatted number.
 * @throws {CutroomError} `CR-E3003` when the value is not finite or is not above zero.
 */
export function formatPositiveNumber(value: number, label: string): string {
  const formatted = formatFilterNumber(value, label);
  if (value <= 0) {
    throw invalidValueError(label, 'a number above 0', value);
  }
  return formatted;
}

/**
 * Formats a finite number that must be zero or above (start times).
 *
 * @param value - Number to format.
 * @param label - Argument name for error messages.
 * @returns The formatted number.
 * @throws {CutroomError} `CR-E3003` when the value is not finite or is negative.
 */
export function formatNonNegativeNumber(value: number, label: string): string {
  const formatted = formatFilterNumber(value, label);
  if (value < 0) {
    throw invalidValueError(label, 'a number greater than or equal to 0', value);
  }
  return formatted;
}

/**
 * Checks a string argument is non-empty text. Emptiness is checked here
 * because an empty filter argument renders as a dangling separator that
 * ffmpeg reports as a graph parse error far from the cause.
 *
 * @param value - String to check.
 * @param label - Argument name for error messages.
 * @returns The same string.
 * @throws {CutroomError} `CR-E3003` when the value is not a non-empty string.
 */
export function assertNonEmptyString(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidFilterArgumentError(
      `${label} must be non-empty text; got ${value}.`,
      `Pass a non-empty string for ${label}.`,
    );
  }
  return value;
}

/**
 * Checks a short token argument (a pixel format name, a flags word)
 * against a pattern for the characters ffmpeg accepts there. Tokens
 * with spaces or separators would silently split the filter string.
 *
 * @param value - Token to check.
 * @param label - Argument name for error messages.
 * @param pattern - Allowed token shape.
 * @param example - Example valid value for the hint.
 * @returns The same token.
 * @throws {CutroomError} `CR-E3003` when the token does not match.
 */
export function assertToken(
  value: string,
  label: string,
  pattern: RegExp,
  example: string,
): string {
  assertNonEmptyString(value, label);
  if (!pattern.test(value)) {
    throw invalidFilterArgumentError(
      `${label} ${JSON.stringify(value)} is not a valid token.`,
      `Use a token such as ${example} for ${label}.`,
    );
  }
  return value;
}

/**
 * Checks an enum argument against the values ffmpeg accepts. The static
 * type already restricts callers, but option values arrive here from
 * parsed preset data, so the runtime check turns a bad preset value
 * into a `CR-E3003` instead of an ffmpeg graph error.
 *
 * @param value - Enum candidate.
 * @param allowed - Values ffmpeg accepts.
 * @param label - Argument name for error messages.
 * @returns The same value narrowed to the allowed union.
 * @throws {CutroomError} `CR-E3003` when the value is not allowed.
 */
export function assertOneOf<T extends string>(
  value: string,
  allowed: readonly T[],
  label: string,
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw invalidFilterArgumentError(
      `${label} must be one of ${allowed.join(', ')}; got ${value}.`,
      `Pass one of ${allowed.join(', ')} for ${label}.`,
    );
  }
  return value as T;
}

/**
 * Formats a rational frame rate as ffmpeg writes it: `30` for a whole
 * rate or `30000/1001` for NTSC. The rate parts must be positive whole
 * numbers, matching core's `Rate` contract.
 *
 * @param rate - Rational rate to format.
 * @param label - Argument name for error messages.
 * @returns The formatted rate.
 * @throws {CutroomError} `CR-E3003` when either part is not a positive whole number.
 */
export function formatRate(rate: Rate, label: string): string {
  const candidate: unknown = rate;
  if (candidate === null || typeof candidate !== 'object') {
    throw invalidFilterArgumentError(
      `${label} must be a rate object with num and den; got ${String(candidate)}.`,
      `Pass a rate such as { num: 30, den: 1 } for ${label}.`,
    );
  }
  const rateRecord = candidate as { num?: unknown; den?: unknown };
  const numText = formatPositiveInteger(rateRecord.num as number, `${label} num`);
  const denText = formatPositiveInteger(rateRecord.den as number, `${label} den`);
  // A denominator of 1 is written bare, matching Studio's fps=30 form.
  return rateRecord.den === 1 ? numText : `${numText}/${denText}`;
}

/**
 * Formats a dimension argument that is either a positive whole pixel
 * count (crop, pad, zoom output) or an ffmpeg expression such as
 * `iw/1.5`, which is escaped as a filter value.
 *
 * @param value - Dimension value.
 * @param label - Argument name for error messages.
 * @returns The formatted or escaped dimension text.
 * @throws {CutroomError} `CR-E3003` when a numeric dimension is not a
 *   positive whole number, or a string dimension is empty.
 */
export function formatSizeDimension(value: number | string, label: string): string {
  if (typeof value === 'number') {
    return formatPositiveInteger(value, label);
  }
  return escapeFilterValue(assertNonEmptyString(value, label), label);
}

/**
 * Formats a scale dimension argument. Like {@link formatSizeDimension},
 * except ffmpeg's aspect-preserving `-1` and `-2` are allowed, because
 * scaling to one fixed side is the normal way to size a proxy or a
 * still.
 *
 * @param value - Dimension value.
 * @param label - Argument name for error messages.
 * @returns The formatted or escaped dimension text.
 * @throws {CutroomError} `CR-E3003` when a numeric dimension is zero, a
 *   non-integer, or below -2.
 */
export function formatScaleDimension(value: number | string, label: string): string {
  if (typeof value === 'number') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value === 0 || value < -2) {
      throw invalidValueError(
        label,
        'a non-zero whole number, or -1 or -2 to preserve aspect ratio',
        value,
      );
    }
    return String(value);
  }
  return escapeFilterValue(assertNonEmptyString(value, label), label);
}

/**
 * Formats an offset or expression argument that is either a finite
 * number (offsets may be negative or fractional expressions in ffmpeg
 * are truncated per frame) or an expression string, escaped.
 *
 * @param value - Offset or expression value.
 * @param label - Argument name for error messages.
 * @returns The formatted or escaped argument text.
 * @throws {CutroomError} `CR-E3003` when a numeric value is not finite
 *   or a string value is empty or unrepresentable.
 */
export function formatValueArg(value: number | string, label: string): string {
  if (typeof value === 'number') {
    return formatFilterNumber(value, label);
  }
  return escapeFilterValue(assertNonEmptyString(value, label), label);
}
