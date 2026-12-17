import { CutwrightError, finding } from '@cutwright/core';

/** Finding code for a Range header (or media hash) this server cannot parse. */
export const INVALID_MEDIA_REQUEST_CODE = 'CR-E9612';

/** Finding code for a well-formed range that falls outside the object. */
export const RANGE_NOT_SATISFIABLE_CODE = 'CR-E9611';

/**
 * One satisfiable byte range of a media object, half-open:
 * `start` is the first byte served and `endExclusive` is one past the last.
 */
export interface ByteRange {
  /** First byte of the range (0-based). */
  start: number;
  /** One past the last byte of the range, so `endExclusive - start` is its length. */
  endExclusive: number;
}

/**
 * Builds the invalid-request error for a Range header or media hash the
 * caller sent, naming the header so the fix is obvious (C4).
 *
 * @param detail - What was wrong, without a trailing period.
 * @param header - The offending header or hash value.
 * @returns The error to throw at the HTTP boundary.
 */
function invalidMediaRequest(detail: string, header: string): CutwrightError {
  return new CutwrightError(
    finding(INVALID_MEDIA_REQUEST_CODE, {
      message: `Invalid media request: ${detail}.`,
      data: { header },
    }),
  );
}

/**
 * Builds the unsatisfiable-range error for a range outside the object,
 * carrying the object size so the caller can retry inside it.
 *
 * @param size - The object size in bytes.
 * @param header - The Range header that could not be satisfied.
 * @returns The error to throw at the HTTP boundary.
 */
function rangeNotSatisfiable(size: number, header: string): CutwrightError {
  return new CutwrightError(
    finding(RANGE_NOT_SATISFIABLE_CODE, {
      message: `Range not satisfiable: the object holds ${String(size)} bytes.`,
      data: { bytes: size, header },
    }),
  );
}

/**
 * Parses one HTTP `Range` header against an object size (RFC 9110
 * section 14): a single `bytes=` range, closed (`bytes=2-5`), open-ended
 * (`bytes=3-`) or suffix (`bytes=-4`). An end past the object clamps to
 * the object, as the RFC requires. More than about 25 lines because
 * every spelling gets its own refusal reason.
 *
 * @param header - The Range header value.
 * @param size - The object size in bytes.
 * @returns The satisfiable range to serve.
 * @throws {CutwrightError} `CR-E9612` for a malformed or multi-range header,
 *   `CR-E9611` for a range that starts at or past the end (or a `-0` suffix).
 */
export function parseRangeHeader(header: string, size: number): ByteRange {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) {
    throw invalidMediaRequest('expected one range such as bytes=100-199', header);
  }
  const [, first, last] = match;
  if (first === '' && last === '') {
    throw invalidMediaRequest('expected one range such as bytes=100-199', header);
  }
  if (first === '') {
    // Suffix range: the last N bytes, or the whole object when N covers it.
    const suffixLength = Number(last);
    if (suffixLength === 0) {
      throw rangeNotSatisfiable(size, header);
    }
    if (size === 0) {
      throw rangeNotSatisfiable(size, header);
    }
    return { start: Math.max(0, size - suffixLength), endExclusive: size };
  }
  const start = Number(first);
  if (start >= size) {
    throw rangeNotSatisfiable(size, header);
  }
  if (last === '') {
    return { start, endExclusive: size };
  }
  const requestedEnd = Number(last);
  if (requestedEnd < start) {
    throw invalidMediaRequest('the range end is before its start', header);
  }
  return { start, endExclusive: Math.min(requestedEnd + 1, size) };
}
