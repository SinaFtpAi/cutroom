import { CutwrightError, finding } from '@cutwright/core';
import type { Rate } from '@cutwright/core';

import type { HfDiagnosticLine, HyperframesRunOutcome } from './layer-types.js';

/**
 * Finding code for a failed HyperFrames render invocation.
 */
export const RENDER_FAILED_CODE = 'CR-E6201';
/**
 * Finding code for a failed pre-render `hyperframes check`.
 */
export const CHECK_FAILED_CODE = 'CR-E6202';
/**
 * Finding code for a render spool past its byte cap.
 */
export const SPOOL_LIMIT_CODE = 'CR-E6203';
/**
 * Finding code for an invalid render argument.
 */
export const INVALID_ARGUMENT_CODE = 'CR-E6204';
/**
 * Finding code reused for a rendered frame-count mismatch.
 */
export const FRAME_COUNT_CODE = 'CR-E3101';
/**
 * Stderr lines kept in failure details (the media tail bound).
 */
export const STDERR_TAIL_LINES = 200;
/**
 * Stdout bytes kept from a HyperFrames child; its progress text
 * is long, but the `@hf-` machine lines sit at the end.
 */
export const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
/**
 * Keyframes captured per `snapshot` invocation; chunking keeps
 * the `--at` argument list portable.
 */
export const SNAPSHOT_TIMES_PER_CALL = 100;
/** Milliseconds one snapshot wrapper run may take before it is aborted. */
export const SNAPSHOT_WRAPPER_TIMEOUT_MS = 300_000;
/** Memory cap in megabytes for the snapshot wrapper when the caller states none. */
export const SNAPSHOT_WRAPPER_MEMORY_MB = 4096;

/**
 * Builds one registered render error.
 *
 * @param code - Registered finding code.
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
export function renderFailure(
  code: string,
  message: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, data }));
}

/**
 * Builds the `CR-E6203` error for a spool measured past its cap:
 * the back-pressure signal that stops a render before its frame
 * pile grows past the bound.
 *
 * @param layer - Graphics layer being rendered.
 * @param spoolDir - Bounded spool folder.
 * @param bytes - Measured spool bytes over the cap.
 * @param maxBytes - Byte cap that was passed.
 * @param stage - Render stage that measured the overflow.
 * @returns The error to throw.
 */
export function spoolExceededFailure(
  layer: string,
  spoolDir: string,
  bytes: number,
  maxBytes: number,
  stage: string,
): CutwrightError {
  return renderFailure(
    SPOOL_LIMIT_CODE,
    `Render spool limit exceeded: holding ${String(bytes)} bytes over the ${String(maxBytes)} byte cap.`,
    { layer, spoolDir, spoolBytes: bytes, maxBytes, stage },
  );
}

/**
 * Throws `CR-E6204` unless `value` is a whole number in range.
 *
 * @param value - Value to check.
 * @param label - Argument name for error messages.
 * @param minimum - Smallest allowed value.
 */
export function requireWhole(value: number, label: string, minimum: number): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw renderFailure(
      INVALID_ARGUMENT_CODE,
      `${label} must be a whole number of ${String(minimum)} or more; got ${String(value)}.`,
      { label, value },
    );
  }
}

/**
 * Formats one frame's start time in seconds for HyperFrames
 * `--start`/`--end`/`--at` flags: exact frame boundaries at a
 * rational rate, printed to microsecond precision (a frame is
 * milliseconds long, so no boundary can round across one).
 *
 * @param frame - Frame number.
 * @param rate - Timeline rate.
 * @returns Seconds text such as `3.003`.
 */
export function frameSecondsText(frame: number, rate: Rate): string {
  return ((frame * rate.den) / rate.num).toFixed(6).replace(/\.?0+$/u, '') || '0';
}
/**
 * Failure detail text from one child outcome: its diagnostic
 * code when present, else the stderr tail's last line.
 *
 * @param outcome - Child outcome.
 * @param diagnostics - Parsed diagnostic records.
 * @returns One-line detail for the finding message.
 */
export function outcomeDetail(
  outcome: HyperframesRunOutcome,
  diagnostics: readonly HfDiagnosticLine[],
): string {
  const code = diagnostics[diagnostics.length - 1]?.code;
  if (code !== undefined) {
    return `HyperFrames reported ${code}.`;
  }
  const lastLine = outcome.stderrTail[outcome.stderrTail.length - 1];
  if (lastLine !== undefined && lastLine !== '') {
    return lastLine;
  }
  if (outcome.timedOut) {
    return 'HyperFrames timed out.';
  }
  if (outcome.memoryExceeded) {
    return 'HyperFrames exceeded its memory cap.';
  }
  return 'HyperFrames produced no diagnostic.';
}
