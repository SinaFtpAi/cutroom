import type { Frame } from './time.js';

/**
 * Finding severity: `CR-E` codes are errors, `CR-W` warnings, `CR-I` info.
 */
export type Severity = 'error' | 'warning' | 'info';

/**
 * Where a finding happened: a place in a user file, a frame on a timeline,
 * or a graph node. Every field is optional because not every finding has
 * every kind of location; at least one is set by whoever raises it.
 */
export interface Location {
  file?: string;
  line?: number;
  column?: number;
  /** Key path into a user file, for example `cues[3].at.word`. */
  keyPath?: string;
  frame?: Frame;
  seconds?: number;
  node?: string;
  selector?: string;
}

/**
 * One typed, actionable problem report (constitution C4): what is wrong,
 * how to fix it, and where. The `code` prefix (`E`, `W` or `I`) matches
 * `severity` and names the entry in {@link FINDINGS}.
 */
export interface Finding {
  /** Registry id such as `CR-E1203`; prefix E error, W warning, I info. */
  code: string;
  severity: Severity;
  /** One sentence, what is wrong, no jargon. */
  message: string;
  /** One sentence, what to do about it. */
  hint: string;
  location?: Location;
  /** Documentation page for the code, usually `docs/findings/<code>.md`. */
  docs?: string;
  data?: Record<string, unknown>;
}

/**
 * Receiver for findings raised while a node runs, so a node reports
 * problems without owning the run's finding list.
 */
export interface FindingSink {
  /**
   * Records one finding raised by the caller.
   *
   * @param finding - Finding to record.
   */
  add(finding: Finding): void;
}

/**
 * The one error type user-facing code throws: always carries a finding, so
 * the CLI can render it without a stack trace unless `--debug` is passed.
 */
export class CutroomError extends Error {
  /**
   * Wraps a finding as a throwable error, keeping any root cause attached.
   *
   * @param finding - Registered finding describing the failure.
   * @param options - Optional underlying cause, for errors raised by other
   *   libraries or processes at this boundary.
   */
  constructor(
    readonly finding: Finding,
    options?: { cause?: unknown },
  ) {
    super(finding.message, options);
    this.name = 'CutroomError';
  }
}

/**
 * Registry code for stubs: everything in P1.01 that is not yet implemented
 * throws this code (from the internal `E0xxx` range of `plan/tasks/P1.md`
 * P1.03) until its own task replaces the stub.
 */
export const NOT_IMPLEMENTED_CODE = 'CR-E0001' as const;

/**
 * Registry entry of the stub code, held once so {@link FINDINGS} and
 * {@link notImplemented} derive severity and hint from the same source
 * instead of duplicating the literals.
 */
const NOT_IMPLEMENTED_ENTRY: { severity: Severity; title: string; hint: string } = {
  severity: 'error',
  title: 'Not implemented yet',
  hint: 'This part of Cutroom is not implemented yet; check the task that owns it.',
};

/**
 * The finding-code registry: code, severity, title and default hint.
 *
 * P1.01 registers only the stub code, because no other code is thrown yet;
 * P1.03 grows this table by category range and generates its docs.
 */
export const FINDINGS: Record<string, { severity: Severity; title: string; hint: string }> = {
  [NOT_IMPLEMENTED_CODE]: NOT_IMPLEMENTED_ENTRY,
};

/**
 * Builds the not-implemented finding every P1.01 stub throws.
 *
 * @param operation - Name of the stubbed operation, for example
 *   `secondsToFrame`, so the message can name what was called.
 * @returns A `CR-E0001` error finding naming the operation.
 */
export function notImplemented(operation: string): Finding {
  return {
    code: NOT_IMPLEMENTED_CODE,
    severity: NOT_IMPLEMENTED_ENTRY.severity,
    message: `Not implemented yet: ${operation}.`,
    hint: NOT_IMPLEMENTED_ENTRY.hint,
  };
}
