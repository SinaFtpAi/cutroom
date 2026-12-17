import type { Finding } from '@cutwright/core';

import { EXIT_CODES } from './commands.js';
import type { ExitCode } from './commands.js';

/**
 * Finding code for a malformed command line. The frozen exit-code table
 * (architecture section 7) gives usage errors their own code, 2, distinct
 * from findings with an error, so this one code decides that branch.
 */
const USAGE_FINDING_CODE = 'CR-E8001';

/**
 * Maps the findings of one command run to its frozen exit code
 * (architecture section 7): 130 when the run was interrupted, 2 for a
 * usage error, 1 when any finding is an error, otherwise 0. Warnings and
 * info findings never fail a command on their own.
 *
 * @param findings - Every finding raised while the command ran.
 * @param interrupted - Whether the user interrupted the run (SIGINT or
 *   SIGTERM via the abort signal `main` wires up).
 * @returns The process exit code for this run.
 */
export function exitCodeForFindings(findings: readonly Finding[], interrupted = false): ExitCode {
  if (interrupted) {
    return EXIT_CODES.interrupted;
  }
  if (findings.some((item) => item.code === USAGE_FINDING_CODE)) {
    return EXIT_CODES.usageError;
  }
  if (findings.some((item) => item.severity === 'error')) {
    return EXIT_CODES.findingsError;
  }
  return EXIT_CODES.success;
}
