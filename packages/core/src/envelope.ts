import { z } from 'zod';

import type { Finding } from './findings.js';
import { FindingSchema } from './findings.js';

/**
 * Version stamped on every envelope (architecture section 4). It mirrors
 * the `@cutwright/core` package version in `packages/core/package.json`;
 * bump both together when the package version changes.
 */
export const ENVELOPE_VERSION = '0.1.0' as const;

/**
 * The single JSON shape every `cutwright --json` command prints (architecture
 * section 4): success flag, the command that ran, the Cutwright version, how
 * long it took in milliseconds, an optional typed `result`, and every
 * finding raised on the way. The `result` stays absent on failure paths
 * that produce no value, rather than being present-but-empty.
 */
export interface Envelope<T> {
  ok: boolean;
  command: string;
  version: string;
  durationMs: number;
  result?: T;
  findings: Finding[];
}

/**
 * Builds the envelope one `cutwright --json` command prints.
 *
 * `ok` is false exactly when a finding is an error, so warnings and info
 * findings never fail a command on their own. The findings list is
 * copied, so later edits to the caller's list cannot leak into the
 * printed envelope. A result of `undefined` leaves the `result` key
 * absent instead of printing an empty one.
 *
 * @param command - Command name as printed, for example `lint`.
 * @param result - Command result, or `undefined` for no result.
 * @param findings - Every finding raised while the command ran.
 * @param durationMs - Wall time of the command in milliseconds; the CLI
 *   measures it around the command and defaults here to zero for callers
 *   that have no measurement.
 * @returns The envelope to serialize as the command's JSON output.
 */
export function envelope<T>(
  command: string,
  result: T | undefined,
  findings: readonly Finding[],
  durationMs = 0,
): Envelope<T> {
  return {
    ok: !findings.some((item) => item.severity === 'error'),
    command,
    version: ENVELOPE_VERSION,
    durationMs,
    ...(result !== undefined ? { result } : {}),
    findings: [...findings],
  };
}

/**
 * Builds the boundary schema for an envelope whose `result` has a known
 * shape, for validating one command's JSON output against its result
 * type (architecture section 4 and testing section 2).
 *
 * @param resultSchema - Schema for the command's result value.
 * @returns A strict schema for `Envelope` of that result type: unknown
 *   top-level keys are rejected, and `result` may be absent.
 */
export function makeEnvelopeSchema<T>(resultSchema: z.ZodType<T>) {
  return z.strictObject({
    ok: z.boolean(),
    command: z.string().min(1),
    version: z.string().min(1),
    durationMs: z.number().nonnegative(),
    result: resultSchema.optional(),
    findings: z.array(FindingSchema),
  });
}

/**
 * Boundary schema for an envelope of any command, with the result left
 * untyped (`unknown`): the shape every `cutwright --json` output must
 * have before a consumer trusts its findings. Commands with a typed
 * result validate with {@link makeEnvelopeSchema} instead.
 */
export const EnvelopeSchema = makeEnvelopeSchema(z.unknown());
