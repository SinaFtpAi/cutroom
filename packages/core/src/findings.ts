import { z } from 'zod';

import { FINDING_CODE_RANGES, FINDINGS } from './findings/registry.js';
import type { Frame } from './time.js';

export { FINDING_CODE_RANGES, FINDINGS };
export type { FindingCodeRange, FindingRegistryEntry } from './findings/registry.js';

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
 * Registry code {@link finding} throws for a code missing from
 * {@link FINDINGS}. It is itself registered, in the internal `E0xxx`
 * range, so the unknown-code error always has a docs page.
 */
const UNKNOWN_FINDING_CODE = 'CR-E0002' as const;

/**
 * Builds a finding from the registry.
 *
 * The entry supplies the default severity, the message (its title) and
 * the hint, and `docs` defaults to the generated page for the code.
 * Overrides replace any of those defaults and add the location and data
 * of this occurrence; the code itself always stays the requested one.
 *
 * @param code - Registered finding code, for example `CR-E1101`.
 * @param overrides - Per-occurrence severity, message, hint, location,
 *   docs link and data.
 * @returns The finding for this occurrence.
 * @throws {CutroomError} `CR-E0002`, naming the requested code, when the
 *   code is not registered.
 */
export function finding(code: string, overrides: Partial<Omit<Finding, 'code'>> = {}): Finding {
  const entry = FINDINGS[code];
  if (entry === undefined) {
    throw new CutroomError(
      finding(UNKNOWN_FINDING_CODE, {
        message: `Unknown finding code: ${code}.`,
        data: { requestedCode: code },
      }),
    );
  }
  return {
    code,
    severity: overrides.severity ?? entry.severity,
    message: overrides.message ?? entry.title,
    hint: overrides.hint ?? entry.hint,
    ...(overrides.location !== undefined ? { location: overrides.location } : {}),
    docs: overrides.docs ?? `docs/findings/${code}.md`,
    ...(overrides.data !== undefined ? { data: overrides.data } : {}),
  };
}

/**
 * Builds the not-implemented finding every P1.01 stub throws.
 *
 * @param operation - Name of the stubbed operation, for example
 *   `secondsToFrame`, so the message can name what was called.
 * @returns A `CR-E0001` error finding naming the operation.
 */
export function notImplemented(operation: string): Finding {
  return finding(NOT_IMPLEMENTED_CODE, {
    message: `Not implemented yet: ${operation}.`,
  });
}

/**
 * Severity values as a boundary schema, for findings that arrive from
 * user files or other processes rather than from {@link finding}.
 */
const SeveritySchema = z.enum(['error', 'warning', 'info']);

/**
 * A frame number at a boundary: a whole, non-negative count re-branded
 * as {@link Frame} once the shape is known good.
 */
const FrameSchema = z
  .number()
  .int()
  .nonnegative()
  .transform((value): Frame => value as Frame);

/**
 * Boundary schema for {@link Location}: findings parsed from files, the
 * Python bridge or other processes validate against this before their
 * locations are trusted inside a package.
 */
export const LocationSchema = z.strictObject({
  file: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  keyPath: z.string().min(1).optional(),
  frame: FrameSchema.optional(),
  seconds: z.number().nonnegative().optional(),
  node: z.string().min(1).optional(),
  selector: z.string().min(1).optional(),
});

/**
 * Boundary schema for {@link Finding}: one finding as it crosses a file,
 * process or network boundary. Findings built in-process come from
 * {@link finding} and are not re-validated with this schema.
 */
export const FindingSchema = z.strictObject({
  code: z.string().regex(/^CR-[EWI]\d{4}$/),
  severity: SeveritySchema,
  message: z.string().min(1),
  hint: z.string().min(1),
  location: LocationSchema.optional(),
  docs: z.string().min(1).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Whether a value is a plain object: a parsed-JSON shape with the
 * default (or no) prototype, as opposed to a `Date`, a class instance
 * or any other value carrying behaviour key-by-key rebuilding would
 * destroy (round 4, finding 4).
 *
 * @param value - Value to check.
 * @returns True when rebuilding it key by key keeps it faithful.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Recursive worker for {@link stripUndefinedValues}: walks plain
 * objects and arrays, passing every other value (and any branch that
 * cycles back to an ancestor) through unchanged instead of looping.
 *
 * @param value - Parsed value to clean.
 * @param ancestors - Objects and arrays on the current walk path.
 * @returns The value with every undefined object entry removed.
 */
function stripUndefinedValuesInner(value: unknown, ancestors: Set<object>): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      return value;
    }
    ancestors.add(value);
    const cleaned = value.map((item) => stripUndefinedValuesInner(item, ancestors));
    ancestors.delete(value);
    return cleaned;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      return value;
    }
    ancestors.add(value);
    const cleaned: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (entryValue !== undefined) {
        cleaned[key] = stripUndefinedValuesInner(entryValue, ancestors);
      }
    }
    ancestors.delete(value);
    return cleaned;
  }
  return value;
}

/**
 * Strips `undefined` object values recursively, so a boundary-parsed
 * shape whose absent optionals read as present-but-undefined (the way
 * zod spells them) becomes a plain value carrying only the fields that
 * were actually set. Arrays keep their order and length; primitives,
 * `null`, `undefined` itself and every non-plain object (a `Date`, a
 * class instance) pass through unchanged with their identity intact,
 * because rebuilding those key by key would mangle them, and a branch
 * cycling back to an ancestor stops the walk instead of looping
 * (round 4, finding 4). Generic on purpose: a future optional field
 * is stripped without this helper having to name it (round 3,
 * finding 7).
 *
 * @param value - Parsed value to clean.
 * @returns The value with every undefined object entry removed.
 */
export function stripUndefinedValues(value: unknown): unknown {
  return stripUndefinedValuesInner(value, new Set<object>());
}

/**
 * Converts one finding parsed through {@link FindingSchema} back to a
 * {@link Finding} the rest of the engine carries. Zod's output spells
 * every absent optional field as present-but-undefined, which the
 * strict optional types on {@link Finding} reject, so the parsed shape
 * goes through {@link stripUndefinedValues}, which drops those fields
 * generically instead of copying each one by name. The cast is sound
 * for this caller only: the input is a zod-parsed JSON shape, so every
 * object the helper rebuilds is the plain object it recurses into.
 *
 * @param parsedFinding - One finding as parsed from a file boundary.
 * @returns The finding, with no undefined optional fields.
 */
export function parsedFindingToFinding(parsedFinding: z.infer<typeof FindingSchema>): Finding {
  return stripUndefinedValues(parsedFinding) as Finding;
}
