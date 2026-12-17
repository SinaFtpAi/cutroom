/**
 * Local finding and error types for `@cutwright/learn` (P13.05). The learn
 * package has no workspace dependencies (`structure.yaml` allows none),
 * so it mirrors the `CutwrightError` and `Finding` shape from
 * `@cutwright/core` with the same registered finding codes and location
 * fields. Callers shape the error exactly as the core type expects.
 */

/** Where a learning finding happened: a file and its YAML key path. */
export interface LearningFindingLocation {
  /** User file that carries the problem, for example `factory.yaml`. */
  file: string;
  /** Key path inside that file, for example `learning.schedule`. */
  keyPath: string;
}

/** One typed, actionable problem report mirroring the core finding shape. */
export interface LearningFinding {
  /** Registered finding code such as `CR-E1104`. */
  code: string;
  /** Severity of the finding; learn findings are all errors. */
  severity: 'error';
  /** One sentence on what is wrong. */
  message: string;
  /** One sentence on the exact fix. */
  hint: string;
  /** Where the problem happened, when known. */
  location?: LearningFindingLocation;
  /** Documentation page for the code. */
  docs: string;
}

/** Per-occurrence fields a caller supplies when building a finding. */
export interface LearningFindingOverrides {
  /** One sentence on what is wrong. */
  message: string;
  /** One sentence on the exact fix. */
  hint: string;
  /** Where the problem happened, when known. */
  location?: LearningFindingLocation;
}

/**
 * The error type the dependency-free learn package throws: it carries a
 * finding with a registered code so server and CLI callers can render it
 * like a `@cutwright/core` `CutwrightError` without importing that package.
 */
export class LearningError extends Error {
  /**
   * Wraps a finding as a throwable error, keeping any root cause attached.
   *
   * @param finding - Finding describing what failed.
   * @param options - Optional underlying cause.
   */
  constructor(
    readonly finding: LearningFinding,
    options?: { cause?: unknown },
  ) {
    super(finding.message, options);
    this.name = 'LearningError';
  }
}

/**
 * Builds a learning finding with its registered code and docs link.
 *
 * @param code - Registered finding code such as `CR-E1104`.
 * @param overrides - Message, hint and optional location for this occurrence.
 * @returns The finding for this occurrence.
 */
export function learningFinding(
  code: string,
  overrides: LearningFindingOverrides,
): LearningFinding {
  return {
    code,
    severity: 'error',
    message: overrides.message,
    hint: overrides.hint,
    ...(overrides.location === undefined ? {} : { location: overrides.location }),
    docs: `docs/findings/${code}.md`,
  };
}
