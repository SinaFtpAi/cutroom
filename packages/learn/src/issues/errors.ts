import { ISSUE_INVALID_VERDICT_CODE, ISSUE_NOT_FOUND_CODE } from './vocabularies.js';

/**
 * Local finding and error shapes for `@cutwright/learn` (P13.03). The
 * learn package has no workspace dependencies, so it mirrors the
 * `CutwrightError` and `Finding` shapes from `@cutwright/core` with the
 * same registered finding codes and location fields.
 */

/**
 * Severity values a finding can carry; issue findings are all errors.
 */
export type IssueFindingSeverity = 'error' | 'warning' | 'info';

/**
 * Where an issue finding happened, mirroring the core finding location.
 */
export interface IssueFindingLocation {
  /** User file that carries the problem, when known. */
  file?: string;
  /** One-based line in the user file, when known. */
  line?: number;
  /** One-based column in the user file, when known. */
  column?: number;
  /** Key path inside the user file, when known. */
  keyPath?: string;
  /** Timeline frame the finding points at, when known. */
  frame?: number;
  /** Time in seconds the finding points at, when known. */
  seconds?: number;
  /** Graph node the finding points at, when known. */
  node?: string;
  /** Selector the finding points at, when known. */
  selector?: string;
}

/**
 * One typed, actionable problem report mirroring the core finding shape.
 */
export interface IssueFinding {
  /** Registered finding code such as `CR-E9808`. */
  code: string;
  /** Severity of the finding. */
  severity: IssueFindingSeverity;
  /** One sentence on what is wrong. */
  message: string;
  /** One sentence on the exact fix. */
  hint: string;
  /** Where the problem happened, when known. */
  location?: IssueFindingLocation;
  /** Documentation page for the code. */
  docs?: string;
  /** Optional machine-readable detail. */
  data?: Record<string, unknown>;
}

/**
 * Per-occurrence fields a caller supplies when building a finding.
 */
export interface IssueFindingOverrides {
  /** One sentence on what is wrong. */
  message: string;
  /** One sentence on the exact fix. */
  hint: string;
  /** Severity override; errors by default. */
  severity?: IssueFindingSeverity;
  /** Where the problem happened, when known. */
  location?: IssueFindingLocation;
  /** Documentation page override; `docs/findings/<code>.md` by default. */
  docs?: string;
  /** Optional machine-readable detail. */
  data?: Record<string, unknown>;
}

/**
 * The error type the dependency-free learn package throws: it carries a
 * finding with a registered code so server and CLI callers can render it
 * like a `@cutwright/core` `CutwrightError` without importing that package.
 */
export class IssueError extends Error {
  /**
   * Wraps a finding as a throwable error, keeping any root cause attached.
   *
   * @param finding - Finding describing what failed.
   * @param options - Optional underlying cause.
   */
  constructor(
    readonly finding: IssueFinding,
    options?: { cause?: unknown },
  ) {
    super(finding.message, options);
    this.name = 'IssueError';
  }
}

/**
 * Builds an issue finding with its registered code and docs link.
 *
 * @param code - Registered finding code such as `CR-E9808`.
 * @param overrides - Message, hint and optional detail for this occurrence.
 * @returns The finding for this occurrence.
 */
export function issueFinding(code: string, overrides: IssueFindingOverrides): IssueFinding {
  return {
    code,
    severity: overrides.severity ?? 'error',
    message: overrides.message,
    hint: overrides.hint,
    ...(overrides.location === undefined ? {} : { location: overrides.location }),
    docs: overrides.docs ?? `docs/findings/${code}.md`,
    ...(overrides.data === undefined ? {} : { data: overrides.data }),
  };
}

/**
 * Builds one issue error with a registered finding.
 *
 * @param code - Registered finding code.
 * @param message - What is wrong, in plain words.
 * @param hint - Exact fix for the caller.
 * @param data - Optional machine-readable detail.
 * @returns The error to throw.
 */
export function issueError(
  code: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): IssueError {
  return new IssueError(
    issueFinding(code, {
      message,
      hint,
      ...(data === undefined ? {} : { data }),
    }),
  );
}

/**
 * Builds the CR-E9808 error for an invalid issue operation or verdict.
 *
 * @param message - What is wrong with the request.
 * @param hint - Exact fix.
 * @param data - Optional detail for the finding.
 * @returns The error to throw.
 */
export function invalidIssueRequest(
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): IssueError {
  return issueError(ISSUE_INVALID_VERDICT_CODE, message, hint, data);
}

/**
 * Builds the CR-E9807 error for a missing issue or primary target.
 *
 * @param id - Missing id.
 * @param kind - What kind of record was looked up.
 * @returns The error to throw.
 */
export function issueNotFound(id: string, kind: 'issue' | 'primary issue'): IssueError {
  return issueError(
    ISSUE_NOT_FOUND_CODE,
    `No ${kind} has id '${id}'.`,
    'Run cutwright issues audit or cutwright issues list to see the existing issue ids.',
    { id },
  );
}
