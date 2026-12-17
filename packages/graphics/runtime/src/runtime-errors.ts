/**
 * Finding code for a runtime helper called with an invalid argument:
 * registered in `@cutwright/core` as `CR-E6103` (task P5.02 review
 * finding 2). The literal lives here too because the single-file
 * browser bundle cannot import the core registry.
 */
export const RUNTIME_INVALID_ARGUMENT_CODE = 'CR-E6103' as const;

/**
 * Finding code for a runtime lookup that found nothing (a word, a
 * marker, a camera frame, or no installed context at all): registered
 * in `@cutwright/core` as `CR-E6104` (task P5.02 review finding 2).
 */
export const RUNTIME_LOOKUP_FAILED_CODE = 'CR-E6104' as const;

/**
 * The finding-shaped record a {@link CutwrightRuntimeError} carries. It
 * mirrors the core `Finding` shape (code, severity, message, hint,
 * docs page) so a Node host can render a browser runtime failure
 * without importing browser code into the finding pipeline.
 */
export interface CutwrightRuntimeFinding {
  /** Registered finding code, such as `CR-E6103`. */
  code: string;
  /** Always `error`: a thrown runtime failure stops the draw. */
  severity: 'error';
  /** What is wrong, with the offending value. */
  message: string;
  /** The exact fix. */
  hint: string;
  /** Generated docs page for the code. */
  docs: string;
}

/**
 * The one error type this browser bundle throws. It extends
 * `TypeError` so plain-JavaScript callers that probe argument types
 * keep working, and it carries its registered finding code and
 * finding-shaped record for hosts that render findings. It exists
 * here, rather than importing `CutwrightError` from `@cutwright/core`,
 * because the bundle must run alone in a layer page with no imports.
 */
export class CutwrightRuntimeError extends TypeError {
  /** Registered finding code for this failure. */
  readonly code: string;
  /** Finding-shaped record for this failure. */
  readonly finding: CutwrightRuntimeFinding;

  /**
   * Builds one coded runtime failure.
   *
   * @param code - Registered finding code, such as `CR-E6103`.
   * @param message - What is wrong, with the offending value.
   * @param hint - The exact fix.
   */
  constructor(code: string, message: string, hint: string) {
    super(message);
    this.name = 'CutwrightRuntimeError';
    this.code = code;
    this.finding = {
      code,
      severity: 'error',
      message,
      hint,
      docs: `docs/findings/${code}.md`,
    };
  }
}

/** Default hint for {@link RUNTIME_INVALID_ARGUMENT_CODE} failures. */
const INVALID_ARGUMENT_HINT =
  'Fix the argument named in the message to a finite, in-range value, then call the helper again.';
/** Default hint for {@link RUNTIME_LOOKUP_FAILED_CODE} failures. */
const LOOKUP_FAILED_HINT =
  'Check the data installed with installCutwrightRuntime (words, markers, camera) and fix the segment id, marker name, or frame named in the message.';

/**
 * Builds an invalid-argument runtime error (`CR-E6103`).
 *
 * @param message - What is wrong, with the offending value.
 * @param hint - The exact fix; defaults to the generic argument hint.
 * @returns The coded error to throw.
 */
export function invalidArgumentError(
  message: string,
  hint: string = INVALID_ARGUMENT_HINT,
): CutwrightRuntimeError {
  return new CutwrightRuntimeError(RUNTIME_INVALID_ARGUMENT_CODE, message, hint);
}

/**
 * Builds a failed-lookup runtime error (`CR-E6104`).
 *
 * @param message - What was looked up and not found.
 * @param hint - The exact fix; defaults to the generic lookup hint.
 * @returns The coded error to throw.
 */
export function lookupFailedError(
  message: string,
  hint: string = LOOKUP_FAILED_HINT,
): CutwrightRuntimeError {
  return new CutwrightRuntimeError(RUNTIME_LOOKUP_FAILED_CODE, message, hint);
}

/**
 * Asserts one numeric input is a finite number.
 *
 * @param value - Value to check.
 * @param label - Argument name for the message, such as `fps`.
 * @throws {CutwrightRuntimeError} When the value is not a finite number.
 */
export function assertFiniteNumber(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidArgumentError(`${label} must be a finite number; got ${String(value)}.`);
  }
}

/**
 * Asserts one numeric input is a positive finite number.
 *
 * @param value - Value to check.
 * @param label - Argument name for the message, such as `width`.
 * @throws {CutwrightRuntimeError} When the value is not finite or not above zero.
 */
export function assertPositiveNumber(value: number, label: string): void {
  assertFiniteNumber(value, label);
  if (value <= 0) {
    throw invalidArgumentError(`${label} must be greater than 0; got ${String(value)}.`);
  }
}
