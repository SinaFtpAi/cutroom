import { invalidIssueRequest, issueError } from './errors.js';
import { ISSUES_ARGUMENT_CODE } from './vocabularies.js';

/** Lowercase SHA-256 shape every issue fingerprint must have. */
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * Validates a nonnegative whole number input and refuses anything else
 * with CR-E9808 before it can distort counts or audit triggers.
 *
 * @param value - Number to check.
 * @param label - Field name shown in the message.
 * @param hint - Exact fix.
 * @returns The validated number.
 */
export function nonNegativeInteger(value: number, label: string, hint: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw invalidIssueRequest(
      `The ${label} must be a whole number at or above 0; got ${String(value)}.`,
      hint,
      { [label]: value },
    );
  }
  return value;
}

/**
 * Validates a caller-supplied issue fingerprint before it can group
 * unrelated events under a malformed key.
 *
 * @param fingerprint - Candidate 64-character lowercase hex digest.
 * @returns The validated fingerprint.
 * @throws {IssueError} CR-E4703 when the shape is not a SHA-256 hex digest.
 */
export function validateIssueFingerprint(fingerprint: string): string {
  if (!FINGERPRINT_PATTERN.test(fingerprint)) {
    throw issueError(
      ISSUES_ARGUMENT_CODE,
      'The issue event fingerprint must be 64 lowercase hex characters.',
      'Let Cutwright compute the fingerprint from the event, or pass a valid SHA-256 hex digest.',
      { fingerprint },
    );
  }
  return fingerprint;
}
