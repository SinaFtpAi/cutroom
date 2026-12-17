import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

/**
 * Finding codes and construction for take matching and the picks app
 * (tasks P4.01 and P4.02). Every code raised here is registered in
 * `@cutwright/core`: the matching codes `CR-E3701` and `CR-W3701`, the
 * process codes `CR-E2001` (failed), `CR-E2002` (timed out) and
 * `CR-E4306` (interrupted), the file-operation code `CR-E4303`, and
 * the picks-port code `CR-E4308`, so every finding built here goes
 * through the registry: message, hint, severity and docs page all
 * come from that one table.
 */

/**
 * Finding code for invalid matching inputs (script, words, options or a
 * score row that disagrees).
 */
export const MATCH_INPUT_CODE = 'CR-E3701' as const;

/**
 * Finding code for a script line with no candidate take at all.
 */
export const MATCH_NO_CANDIDATE_CODE = 'CR-W3701' as const;

/**
 * Finding code for a failed external program (ffmpeg or ffprobe): the
 * registered process code, reused so a runner failure surfaces once, in
 * one shape, instead of a plain Error the CLI renders as generic input.
 */
export const PICKS_PROCESS_CODE = 'CR-E2001' as const;

/**
 * Finding code for a failed filesystem operation in the picks app (the
 * registered run file-operation code): every write, rename and read here
 * is wrapped in it instead of escaping as a bare `Error`.
 */
export const FILE_OPERATION_CODE = 'CR-E4303' as const;

/** Finding code for an external program that ran past its timeout. */
export const PROCESS_TIMEOUT_CODE = 'CR-E2002' as const;

/** Finding code for a run the caller's signal interrupted. */
export const RUN_INTERRUPTED_CODE = 'CR-E4306' as const;

/**
 * Finding code for a picks server port that is already taken. This is
 * its own code, never `CR-E4301` ("Edit is already running"): one
 * code, one meaning, so a bind failure cannot read as a run lock.
 */
export const PICKS_PORT_IN_USE_CODE = 'CR-E4308' as const;

/** Hint for a failed ffmpeg or ffprobe run (the doctor install line). */
export const FFMPEG_INSTALL_HINT = 'Install ffmpeg with: sudo apt install ffmpeg';

/** A finding code this package raises. */
export type MatchFindingCode = typeof MATCH_INPUT_CODE | typeof MATCH_NO_CANDIDATE_CODE;

/**
 * Builds a finding from the core registry. Per-occurrence overrides win
 * over the registry defaults, and the docs page follows the usual
 * convention.
 *
 * @param code - One of the P4.01 matching finding codes.
 * @param overrides - Per-occurrence message, hint, location and data.
 * @returns The finding for this occurrence.
 */
export function matchFinding(
  code: MatchFindingCode,
  overrides: Partial<Omit<Finding, 'code'>> = {},
): Finding {
  return finding(code, overrides);
}

/**
 * Builds the thrown error for an invalid matching input.
 *
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable details attached to the finding.
 * @param cause - Underlying error, when this failure wraps another one.
 * @returns A `CR-E3701` CutwrightError carrying the finding.
 */
export function inputError(
  message: string,
  data?: Record<string, unknown>,
  cause?: unknown,
  hint?: string,
): CutwrightError {
  const built = matchFinding(MATCH_INPUT_CODE, {
    message,
    ...(data !== undefined ? { data } : {}),
    ...(hint !== undefined ? { hint } : {}),
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Wraps one filesystem failure in the registered file-operation code
 * (`CR-E4303`) with the path it failed on, so a disk or permission
 * problem in the picks app always surfaces as a finding (quality
 * section 3.5), never a bare `Error`.
 *
 * @param message - One sentence naming the operation and path.
 * @param filePath - Path the operation failed on.
 * @param cause - Underlying filesystem error.
 * @returns A `CR-E4303` CutwrightError carrying the finding.
 */
export function fileOperationError(
  message: string,
  filePath: string,
  cause?: unknown,
): CutwrightError {
  const detail = cause instanceof Error ? cause.message : undefined;
  const built = finding(FILE_OPERATION_CODE, {
    message,
    hint: 'Check that the folder exists and is writable and has enough free space, then run cutwright picks --open again.',
    location: { file: filePath },
    data: { path: filePath, ...(detail === undefined ? {} : { detail }) },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Wraps one external-program failure once, with a sanitized stderr tail
 * in the finding data, so a missing or failing ffmpeg never surfaces as
 * a bare Error. The code names the failure kind: `CR-E2001` for a crash
 * or spawn failure, `CR-E2002` when the program ran past its timeout,
 * and `CR-E4306` when the caller's signal interrupted the run.
 *
 * @param program - Program that failed (ffmpeg or ffprobe).
 * @param detail - Sanitized stderr tail, when the runner kept any.
 * @param cause - Underlying error from the runner.
 * @param kind - Failure kind selecting the code, message and hint.
 * @returns A CutwrightError carrying the finding for this failure kind.
 */
export function runnerFailureError(
  program: string,
  detail: string,
  cause?: unknown,
  kind: 'failed' | 'timeout' | 'interrupted' = 'failed',
): CutwrightError {
  const code =
    kind === 'timeout'
      ? PROCESS_TIMEOUT_CODE
      : kind === 'interrupted'
        ? RUN_INTERRUPTED_CODE
        : PICKS_PROCESS_CODE;
  const action =
    kind === 'timeout'
      ? 'timed out while rendering picks previews'
      : kind === 'interrupted'
        ? 'was interrupted while rendering picks previews'
        : 'failed while rendering picks previews';
  const built = finding(code, {
    message:
      detail.length > 0
        ? `The ${program} program ${action}. ${detail}`
        : `The ${program} program ${action}.`,
    hint:
      kind === 'failed'
        ? `${FFMPEG_INSTALL_HINT}, then run cutwright picks --open again.`
        : 'Run cutwright picks --open again; finished previews are reused.',
    data: { program, kind, ...(detail.length > 0 ? { detail } : {}) },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Builds the `CR-E4308` error for a picks server port that another
 * process already holds, naming the address and port that could not
 * be bound.
 *
 * @param address - Loopback address the server tried to bind.
 * @param port - Port the server tried to bind.
 * @param cause - Underlying listen error from Node.
 * @returns A `CR-E4308` CutwrightError carrying the finding.
 */
export function portInUseError(address: string, port: number, cause?: unknown): CutwrightError {
  const detail = cause instanceof Error ? cause.message : undefined;
  const built = finding(PICKS_PORT_IN_USE_CODE, {
    message: `Cannot listen on ${address}:${String(port)}${detail === undefined ? '' : `: ${detail}`}`,
    hint: 'Stop the other picks server (cutwright picks --status shows it), then run cutwright picks --open again.',
    data: { address, port, ...(detail === undefined ? {} : { detail }) },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}
