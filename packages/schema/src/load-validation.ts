import { z } from 'zod';

import { suggest } from './suggest.js';

import type { LoadFinding, YamlSourceLocation } from './load-types.js';
import {
  INVALID_VALUE_CODE,
  MISSING_REQUIRED_CODE,
  UNKNOWN_KEY_CODE,
  WRONG_TYPE_CODE,
  displayPath,
  ensureSentence,
  isPlainRecord,
  joinKeyPath,
  makeFinding,
  positionAt,
  valueAtPath,
} from './load-yaml.js';
import type { IndexedLocation } from './load-yaml.js';

/**
 * A zod schema viewed without its output type, for the introspection
 * that finds the allowed keys at a given key path.
 */
type SchemaLike = z.ZodType;

/**
 * Context for turning one zod issue into findings.
 */
interface IssueContext {
  data: unknown;
  schema: SchemaLike;
  locations: ReadonlyMap<string, IndexedLocation>;
  file: string | undefined;
}

/**
 * Collects the concrete schemas below wrappers (optional, nullable,
 * default) and unions, so key lookups can see through them. Schemas in
 * this package are trees, so no cycle guard is needed here.
 *
 * @param schema - Schema to expand.
 * @param collected - Concrete schemas found so far.
 */
function collectConcreteSchemas(schema: SchemaLike, collected: SchemaLike[]): void {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault
  ) {
    collectConcreteSchemas(schema.unwrap() as unknown as SchemaLike, collected);
    return;
  }
  if (schema instanceof z.ZodUnion) {
    for (const option of schema.options) {
      collectConcreteSchemas(option as SchemaLike, collected);
    }
    return;
  }
  collected.push(schema);
}

/**
 * Returns the schemas reached by following one key path segment:
 * object shapes by key, arrays and tuples by index, records by any key.
 *
 * @param schema - Concrete schema at the current path.
 * @param segment - Next path segment.
 * @returns The child schema, or `undefined` when none applies.
 */
function childSchema(schema: SchemaLike, segment: PropertyKey): SchemaLike | undefined {
  // Zod issue paths always use strings for object keys and numbers for
  // indexes, matching the segment kinds handled in each branch below.
  if (schema instanceof z.ZodObject) {
    return schema.shape[segment as string] as SchemaLike | undefined;
  }
  if (schema instanceof z.ZodArray) {
    return schema.element as unknown as SchemaLike;
  }
  if (schema instanceof z.ZodTuple) {
    return schema._zod.def.items[segment as number] as unknown as SchemaLike | undefined;
  }
  if (schema instanceof z.ZodRecord) {
    return schema.valueType as unknown as SchemaLike;
  }
  return undefined;
}

/**
 * Follows a whole key path through a schema, keeping every candidate
 * schema a union could leave open, and returns the schemas at its end.
 *
 * @param root - Schema at the document root.
 * @param path - Key path segments to follow.
 * @returns Candidate schemas at the end of the path.
 */
function schemasAtPath(root: SchemaLike, path: readonly PropertyKey[]): SchemaLike[] {
  let current: SchemaLike[] = [root];
  for (const segment of path) {
    const next: SchemaLike[] = [];
    const seen = new Set<SchemaLike>();
    for (const schema of current) {
      const concrete: SchemaLike[] = [];
      collectConcreteSchemas(schema, concrete);
      for (const concreteSchema of concrete) {
        const child = childSchema(concreteSchema, segment);
        if (child !== undefined && !seen.has(child)) {
          seen.add(child);
          next.push(child);
        }
      }
    }
    current = next;
  }
  return current;
}

/**
 * Lists every key the schema allows inside the object at a key path,
 * across any union branches open there. Open records allow any key, so
 * they contribute none and simply never produce unknown-key issues.
 *
 * @param root - Schema at the document root.
 * @param path - Key path of the object in question.
 * @returns The allowed keys at that object.
 */
function allowedKeysAtPath(root: SchemaLike, path: readonly PropertyKey[]): string[] {
  const keys = new Set<string>();
  for (const schema of schemasAtPath(root, path)) {
    const concrete: SchemaLike[] = [];
    collectConcreteSchemas(schema, concrete);
    for (const concreteSchema of concrete) {
      if (concreteSchema instanceof z.ZodObject) {
        for (const key of Object.keys(concreteSchema.shape)) {
          keys.add(key);
        }
      }
    }
  }
  return [...keys];
}

/**
 * Builds the `CR-E1101` finding for one unknown key, with a
 * "did you mean" suggestion from the allowed keys at its object.
 *
 * @param key - The unknown key as written in the file.
 * @param parentPath - Path segments of the object holding the key.
 * @param context - Issue mapping context.
 * @returns The unknown-key finding.
 */
function unknownKeyFinding(
  key: string,
  parentPath: readonly PropertyKey[],
  context: IssueContext,
): LoadFinding {
  const segments = [...parentPath, key];
  const keyPath = joinKeyPath(segments);
  const allowedKeys = allowedKeysAtPath(context.schema, parentPath);
  const suggestion = suggest(key, allowedKeys)[0];
  return makeFinding(
    {
      code: UNKNOWN_KEY_CODE,
      message: `Unknown key '${key}'.`,
      hint:
        suggestion === undefined
          ? `Remove '${key}' or replace it with a valid key.`
          : `Rename '${key}' to '${suggestion}' or remove '${key}'.`,
      position: positionAt(context.locations, segments, true),
      keyPath,
      data: {
        key,
        allowedKeys,
        ...(suggestion === undefined ? {} : { suggestion }),
      },
    },
    context.file,
  );
}

/**
 * Collects every unrecognized key named anywhere inside a list of
 * issues, descending through union branch failures, because a strict
 * object inside a union reports its unknown keys there.
 *
 * @param issues - Zod issues to search.
 * @returns The unknown keys found, in issue order.
 */
function collectUnrecognizedKeys(issues: readonly z.core.$ZodIssue[]): string[] {
  const keys: string[] = [];
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      keys.push(...issue.keys);
    } else if (issue.code === 'invalid_union') {
      keys.push(...collectUnrecognizedKeys(issue.errors.flat()));
    }
  }
  return keys;
}

/**
 * Describes what one failed union branch expected, in words a user can
 * act on: the literal values for a literal branch, the type name for a
 * type branch, and nothing for branches that are irrelevant here.
 *
 * @param issue - One branch failure issue.
 * @returns A short expectation phrase, or `undefined`.
 */
function describeUnionIssue(issue: z.core.$ZodIssue): string | undefined {
  if (issue.code === 'invalid_value') {
    return issue.values
      .map((value) => (typeof value === 'string' ? `"${value}"` : String(value)))
      .join('|');
  }
  if (issue.code === 'invalid_type') {
    return issue.expected;
  }
  return undefined;
}

/**
 * Turns a failed union into findings in one decision sequence
 * (unknown keys first, then the generic shape message). When the
 * input is an object whose keys no branch allows, those keys are
 * reported as unknown keys with
 * suggestions, which is what the user most likely mistyped. Otherwise
 * the finding names the expected shapes, coded as a wrong type for
 * non-string input and as an invalid value for a wrong string.
 *
 * @param issue - The `invalid_union` issue.
 * @param context - Issue mapping context.
 * @returns The findings for this union failure.
 */
function findingsForUnionIssue(
  issue: Extract<z.core.$ZodIssue, { code: 'invalid_union' }>,
  context: IssueContext,
): LoadFinding[] {
  const keyPath = joinKeyPath(issue.path);
  const lookup = valueAtPath(context.data, issue.path);
  if (isPlainRecord(lookup.value)) {
    const allowedKeys = allowedKeysAtPath(context.schema, issue.path);
    const unknownKeys = [...new Set(collectUnrecognizedKeys(issue.errors.flat()))].filter(
      (key) => !allowedKeys.includes(key),
    );
    if (unknownKeys.length > 0) {
      return unknownKeys.map((key) => unknownKeyFinding(key, issue.path, context));
    }
  }
  const descriptors = [
    ...new Set(
      issue.errors
        .flat()
        .map((branchIssue) => describeUnionIssue(branchIssue))
        .filter((descriptor): descriptor is string => descriptor !== undefined),
    ),
  ];
  const expectedClause = descriptors.length > 0 ? `: expected ${descriptors.join(' or ')}` : '';
  const code = typeof lookup.value === 'string' ? INVALID_VALUE_CODE : WRONG_TYPE_CODE;
  const display = displayPath(keyPath);
  return [
    makeFinding(
      {
        code,
        message: ensureSentence(`Invalid input for ${display}${expectedClause}`),
        hint:
          descriptors.length > 0
            ? `Use ${descriptors.join(' or ')} for ${display}.`
            : `Fix the value at ${display}.`,
        position: positionAt(context.locations, issue.path),
        keyPath,
        data: { allowedValues: descriptors },
      },
      context.file,
    ),
  ];
}

/**
 * Builds the `CR-E1103` finding for a required value that is absent:
 * a missing object key, or the first missing element of a tuple or
 * array that is shorter than its schema requires.
 *
 * @param segments - Path segments of the missing value.
 * @param data - Extra finding data (the expected type or size).
 * @param context - Issue mapping context.
 * @returns The missing-value finding.
 */
function missingValueFinding(
  segments: readonly PropertyKey[],
  data: Record<string, unknown>,
  context: IssueContext,
): LoadFinding {
  const keyPath = joinKeyPath(segments);
  const lastSegment = segments.at(-1);
  const parentPath = joinKeyPath(segments.slice(0, -1));
  const hint =
    typeof lastSegment === 'number'
      ? parentPath === ''
        ? `Add an element at index ${String(lastSegment)} at the top level.`
        : `Add an element at index ${String(lastSegment)} in '${parentPath}'.`
      : parentPath === ''
        ? `Add '${String(lastSegment)}' at the top level.`
        : `Add '${String(lastSegment)}' inside '${parentPath}'.`;
  return makeFinding(
    {
      code: MISSING_REQUIRED_CODE,
      message: `Missing required value ${displayPath(keyPath)}.`,
      hint,
      position: positionAt(context.locations, segments),
      keyPath,
      data,
    },
    context.file,
  );
}

/**
 * Turns one zod issue into one or more findings through one
 * exhaustive switch, so every issue kind maps through the same
 * context, following the code map of task P1.04: unrecognized keys
 * are `CR-E1101`, a present value
 * of the wrong type is `CR-E1102`, an absent required key (or a short
 * tuple) is `CR-E1103`, and every remaining value problem (bad enum or
 * literal, out of range, failed refinement, format) is `CR-E1104`.
 *
 * @param issue - One zod issue from a failed parse.
 * @param context - Issue mapping context.
 * @returns The findings for this issue.
 */
export function findingsForIssue(issue: z.core.$ZodIssue, context: IssueContext): LoadFinding[] {
  const keyPath = joinKeyPath(issue.path);
  const display = displayPath(keyPath);
  switch (issue.code) {
    case 'unrecognized_keys': {
      return issue.keys.map((key) => unknownKeyFinding(key, issue.path, context));
    }
    case 'invalid_type': {
      const lookup = valueAtPath(context.data, issue.path);
      if (!lookup.exists) {
        return [missingValueFinding(issue.path, { expected: issue.expected }, context)];
      }
      return [
        makeFinding(
          {
            code: WRONG_TYPE_CODE,
            message: ensureSentence(issue.message),
            hint: `Set ${display} to the expected type (${issue.expected}).`,
            position: positionAt(context.locations, issue.path),
            keyPath,
            data: { expected: issue.expected },
          },
          context.file,
        ),
      ];
    }
    case 'invalid_value': {
      const lookup = valueAtPath(context.data, issue.path);
      const allowedStrings = issue.values.filter(
        (value): value is string => typeof value === 'string',
      );
      const suggestions =
        typeof lookup.value === 'string' ? suggest(lookup.value, allowedStrings) : [];
      const suggestion = suggestions[0];
      const allowedList = allowedStrings.map((value) => `'${value}'`).join(', ');
      return [
        makeFinding(
          {
            code: INVALID_VALUE_CODE,
            message: ensureSentence(issue.message),
            hint:
              suggestion === undefined
                ? allowedStrings.length > 0
                  ? `Use one of ${allowedList}.`
                  : `Use one of: ${issue.values.map((value) => String(value)).join(', ')}.`
                : `Use '${suggestion}' if that is what you meant, otherwise use one of ${allowedList}.`,
            position: positionAt(context.locations, issue.path),
            keyPath,
            data: {
              allowedValues: issue.values,
              suggestions,
              ...(suggestion === undefined ? {} : { suggestion }),
            },
          },
          context.file,
        ),
      ];
    }
    case 'invalid_union': {
      return findingsForUnionIssue(issue, context);
    }
    default: {
      if (issue.code === 'too_small' && issue.origin === 'array') {
        // A tuple or sized array shorter than its schema is missing
        // the element at its current length. Zod only reports this
        // issue when the input is an array, so the length is safe.
        const lookup = valueAtPath(context.data, issue.path);
        const actualLength = (lookup.value as unknown[]).length;
        return [
          missingValueFinding([...issue.path, actualLength], { minimum: issue.minimum }, context),
        ];
      }
      return [
        makeFinding(
          {
            code: INVALID_VALUE_CODE,
            message: ensureSentence(issue.message),
            hint: keyPath === '' ? 'Fix this value.' : `Fix the value at '${keyPath}'.`,
            position: positionAt(context.locations, issue.path),
            keyPath,
            data: { issueCode: issue.code },
          },
          context.file,
        ),
      ];
    }
  }
}

/**
 * Converts the CST location index into the plain per-key-path record a
 * successful load returns, preferring each value's own position and
 * falling back to its key's position for valueless entries.
 *
 * @param locations - Indexed CST locations from parsing.
 * @returns Value positions keyed by joined key path.
 */
export function sourceLocations(
  locations: ReadonlyMap<string, IndexedLocation>,
): Record<string, YamlSourceLocation> {
  const record: Record<string, YamlSourceLocation> = {};
  for (const [keyPath, entry] of locations) {
    const position = entry.value ?? entry.key;
    if (position !== undefined) {
      record[keyPath] = { line: position.line, column: position.column };
    }
  }
  return record;
}
