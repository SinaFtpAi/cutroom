import {
  LineCounter,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  stringify,
} from 'yaml';
import type { Document, Node } from 'yaml';

import type {
  LoadFinding,
  LoadFindingLocation,
  LoadYamlOptions,
  LoadYamlParseResult,
} from './load-types.js';

/** Finding code for a key the schema does not allow. */
export const UNKNOWN_KEY_CODE = 'CR-E1101';
/** Finding code for a value of the wrong type. */
export const WRONG_TYPE_CODE = 'CR-E1102';
/** Finding code for a required value that is absent. */
export const MISSING_REQUIRED_CODE = 'CR-E1103';
/** Finding code for a value outside the allowed set or range. */
export const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a YAML syntax error. */
export const SYNTAX_ERROR_CODE = 'CR-E1105';
/** Finding code for environment expansion where it is not allowed. */
export const ENV_EXPANSION_CODE = 'CR-E1106';

/**
 * Key path prefixes where `${VAR}` expansion is allowed by default: the
 * `fixtures` key and everything below `paths` in
 * `cutwright.workspace.yaml` (architecture section 3.1).
 */
const DEFAULT_ENV_ALLOWED_KEY_PATHS: readonly string[] = ['fixtures', 'paths'];

/**
 * A `${VAR}` environment reference. Only the braced form counts as
 * expansion; a bare `$VAR` or a shell style `${VAR:-default}` stays a
 * literal string.
 */
const ENV_REFERENCE_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * One line and column position in a YAML document, both 1-based.
 */
export interface SourcePosition {
  line: number;
  column: number;
}

/**
 * Locations indexed for one key path while walking the YAML CST: where
 * its key sits and where its value starts.
 */
export interface IndexedLocation {
  key?: SourcePosition;
  value?: SourcePosition;
}

/**
 * Options with every default applied.
 */
export interface NormalizedLoadOptions {
  file: string | undefined;
  env: Readonly<Record<string, string | undefined>>;
  envAllowedKeyPaths: readonly string[];
}

/**
 * Shared state for the CST walk that indexes locations and reports
 * unresolved aliases.
 */
interface LocationIndexContext {
  document: Document;
  lineCounter: LineCounter;
  index: Map<string, IndexedLocation>;
  visited: Set<object>;
  aliasFindings: LoadFinding[];
  file: string | undefined;
}

/**
 * Shared state for environment expansion over the parsed value.
 */
interface ExpansionContext {
  env: Readonly<Record<string, string | undefined>>;
  allowedKeyPaths: readonly string[];
  locations: ReadonlyMap<string, IndexedLocation>;
  findings: LoadFinding[];
  inProgress: Map<object, unknown>;
  file: string | undefined;
}

/**
 * Outcome of parsing and expanding one document, before schema checks.
 */
export interface ParsedYaml {
  data: unknown;
  findings: LoadFinding[];
  locations: ReadonlyMap<string, IndexedLocation>;
  hasSyntaxError: boolean;
}

/**
 * Applies the option defaults. The environment defaults to
 * `process.env`; tests pass an explicit map so results never depend on
 * the machine the suite runs on.
 *
 * @param options - Caller supplied options, if any.
 * @returns Options with every field settled.
 */
export function normalizeLoadOptions(options?: LoadYamlOptions): NormalizedLoadOptions {
  return {
    file: options?.file,
    env: options?.env ?? process.env,
    envAllowedKeyPaths: options?.envAllowedKeyPaths ?? DEFAULT_ENV_ALLOWED_KEY_PATHS,
  };
}

/**
 * Writes a key path from its segments in the style of the `Location`
 * key path in architecture section 4: dot separated keys with bracketed
 * list indexes, for example `cues[3].at.word`.
 *
 * @param segments - Object keys and list indexes from the root.
 * @returns The joined key path, empty for the document root.
 */
export function joinKeyPath(segments: readonly PropertyKey[]): string {
  let keyPath = '';
  for (const segment of segments) {
    if (typeof segment === 'number') {
      keyPath += `[${String(segment)}]`;
    } else {
      keyPath += keyPath === '' ? String(segment) : `.${String(segment)}`;
    }
  }
  return keyPath;
}

/**
 * Ends a message with a full stop when it does not already end with
 * sentence punctuation, so every finding message is one sentence.
 *
 * @param message - Message text, possibly without ending punctuation.
 * @returns The message as one complete sentence.
 */
export function ensureSentence(message: string): string {
  const trimmed = message.trim();
  if (trimmed.endsWith('.') || trimmed.endsWith('!') || trimmed.endsWith('?')) {
    return trimmed;
  }
  return `${trimmed}.`;
}

/**
 * Names a key path for use inside a sentence, quoting it, or naming the
 * document root when the path is empty.
 *
 * @param keyPath - Joined key path, possibly empty.
 * @returns The name to quote in a message or hint.
 */
export function displayPath(keyPath: string): string {
  return keyPath === '' ? 'this value' : `'${keyPath}'`;
}

/**
 * Builds one finding with its location object assembled so absent
 * optional fields stay absent (exact optional property types).
 *
 * @param parts - Code, texts, position and optional extras.
 * @param file - File name for the location, when known.
 * @returns The finding.
 */
export function makeFinding(
  parts: {
    code: string;
    message: string;
    hint: string;
    position: SourcePosition;
    keyPath?: string;
    data: Record<string, unknown>;
  },
  file: string | undefined,
): LoadFinding {
  const location: LoadFindingLocation = {
    line: parts.position.line,
    column: parts.position.column,
    ...(file === undefined ? {} : { file }),
    ...(parts.keyPath === undefined || parts.keyPath === '' ? {} : { keyPath: parts.keyPath }),
  };
  return {
    code: parts.code,
    severity: 'error',
    message: parts.message,
    hint: parts.hint,
    location,
    data: parts.data,
  };
}

/**
 * Compares two strings by plain code unit order, which is deterministic
 * on every machine (unlike locale aware comparison).
 *
 * @param first - First string.
 * @param second - Second string.
 * @returns -1, 0 or 1.
 */
function compareText(first: string, second: string): number {
  if (first < second) {
    return -1;
  }
  return first > second ? 1 : 0;
}

/**
 * Orders findings by line, then column, then key path, then code, as
 * the task requires (all issues, sorted by line).
 *
 * @param findings - Findings to order.
 * @returns A new sorted array; the input is left alone.
 */
export function sortFindings(findings: readonly LoadFinding[]): LoadFinding[] {
  return [...findings].sort((first, second) => {
    const byLine = first.location.line - second.location.line;
    if (byLine !== 0) {
      return byLine;
    }
    const byColumn = first.location.column - second.location.column;
    if (byColumn !== 0) {
      return byColumn;
    }
    const byKeyPath = compareText(first.location.keyPath ?? '', second.location.keyPath ?? '');
    if (byKeyPath !== 0) {
      return byKeyPath;
    }
    return compareText(first.code, second.code);
  });
}

/**
 * Whether a parsed value is a plain record created by the YAML parser,
 * as opposed to a list, a date or another library object.
 *
 * @param value - Parsed value to test.
 * @returns True for a plain string keyed record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype;
}

/**
 * Reads the value at a zod issue path in the parsed document and says
 * whether anything is there at all, which separates a missing required
 * key from an explicit `null`.
 *
 * @param data - Parsed (and expanded) document value.
 * @param path - Issue path segments from the document root.
 * @returns Whether the path exists, and the value when it does.
 */
export function valueAtPath(
  data: unknown,
  path: readonly PropertyKey[],
): { exists: boolean; value: unknown } {
  let current: unknown = data;
  for (const segment of path) {
    if (Array.isArray(current)) {
      if (typeof segment !== 'number' || segment >= current.length) {
        return { exists: false, value: undefined };
      }
      const item: unknown = current[segment];
      current = item;
    } else if (isPlainRecord(current)) {
      const key = String(segment);
      if (!Object.hasOwn(current, key)) {
        return { exists: false, value: undefined };
      }
      current = current[key];
    } else {
      return { exists: false, value: undefined };
    }
  }
  return { exists: true, value: current };
}

/**
 * Converts a character offset in the source to a line and column using
 * the counter the parser was given, so positions agree with the CST.
 *
 * @param lineCounter - Counter fed by the parser.
 * @param offset - Character offset into the source.
 * @returns The 1-based line and column at that offset.
 */
export function positionAtOffset(lineCounter: LineCounter, offset: number): SourcePosition {
  const linePosition = lineCounter.linePos(offset);
  return { line: linePosition.line, column: linePosition.col };
}

/**
 * Returns the start position of a CST node, falling back to the start
 * of the document for a node the parser built without a range.
 *
 * @param lineCounter - Counter fed by the parser.
 * @param node - CST node to locate.
 * @returns Its 1-based line and column.
 */
function positionOfNode(lineCounter: LineCounter, node: Node): SourcePosition {
  const rangeStart = node.range?.[0];
  if (rangeStart === undefined) {
    return { line: 1, column: 1 };
  }
  return positionAtOffset(lineCounter, rangeStart);
}

/**
 * Gets or creates the location entry for one key path.
 *
 * @param index - Locations collected so far.
 * @param keyPath - Joined key path to fetch.
 * @returns The entry, created empty on first use.
 */
function indexedLocation(index: Map<string, IndexedLocation>, keyPath: string): IndexedLocation {
  const existing = index.get(keyPath);
  if (existing !== undefined) {
    return existing;
  }
  const created: IndexedLocation = {};
  index.set(keyPath, created);
  return created;
}

/**
 * Walks one CST node, recording the value position for its key path and
 * descending into collections. Alias nodes record their use site and
 * are followed only when their target has not been walked yet, which
 * keeps self-referential anchors from looping. An alias with no target
 * becomes a syntax finding, because the parser would otherwise fail
 * later with no position attached. The walk stays one function so use
 * sites and targets share a single visited set.
 *
 * @param node - CST node to walk (anything else is ignored).
 * @param segments - Key path segments leading to this node.
 * @param context - Shared walk state.
 */
function indexNode(
  node: unknown,
  segments: readonly (string | number)[],
  context: LocationIndexContext,
): void {
  if (!isNode(node)) {
    return;
  }
  const keyPath = joinKeyPath(segments);
  const entry = indexedLocation(context.index, keyPath);
  entry.value ??= positionOfNode(context.lineCounter, node);
  if (isAlias(node)) {
    const resolved = node.resolve(context.document);
    if (resolved === undefined) {
      context.aliasFindings.push(
        makeFinding(
          {
            code: SYNTAX_ERROR_CODE,
            message: ensureSentence(`Unresolved alias '${node.source}' has no anchored value`),
            hint: 'Anchor the value before its first use, or replace the alias with the value itself.',
            position: positionOfNode(context.lineCounter, node),
            data: { alias: node.source },
          },
          context.file,
        ),
      );
      return;
    }
    indexNode(resolved, segments, context);
    return;
  }
  if (context.visited.has(node)) {
    return;
  }
  context.visited.add(node);
  if (isMap(node)) {
    for (const pair of node.items) {
      const keyNode: unknown = pair.key;
      if (!isNode(keyNode) || !isScalar(keyNode)) {
        continue;
      }
      const childSegments = [...segments, String(keyNode.value)];
      indexedLocation(context.index, joinKeyPath(childSegments)).key = positionOfNode(
        context.lineCounter,
        keyNode,
      );
      const pairValue: unknown = pair.value;
      if (isNode(pairValue)) {
        indexNode(pairValue, childSegments, context);
      }
    }
    return;
  }
  if (isSeq(node)) {
    node.items.forEach((item, itemIndex) => {
      indexNode(item, [...segments, itemIndex], context);
    });
  }
}

/**
 * Finds the best known position for a key path: the value position,
 * then the key position, then the parent object's position (where a
 * missing required key belongs), then the document start.
 *
 * @param locations - Indexed CST locations.
 * @param segments - Key path segments to locate.
 * @param preferKey - When true, the key position wins over the value.
 * @returns The position to report.
 */
export function positionAt(
  locations: ReadonlyMap<string, IndexedLocation>,
  segments: readonly PropertyKey[],
  preferKey = false,
): SourcePosition {
  const entry = locations.get(joinKeyPath(segments));
  if (preferKey && entry?.key !== undefined) {
    return entry.key;
  }
  if (entry?.value !== undefined) {
    return entry.value;
  }
  const parentEntry = locations.get(joinKeyPath(segments.slice(0, -1)));
  if (parentEntry?.value !== undefined) {
    return parentEntry.value;
  }
  return { line: 1, column: 1 };
}

/**
 * Whether expansion is allowed at a key path: equal to an allowed
 * prefix or nested below it, either as an object key or a list item.
 *
 * @param keyPath - Joined key path being checked.
 * @param allowedKeyPaths - Allowed prefixes from the options.
 * @returns True when expansion may happen here.
 */
function isEnvAllowedAt(keyPath: string, allowedKeyPaths: readonly string[]): boolean {
  return allowedKeyPaths.some(
    (prefix) =>
      keyPath === prefix || keyPath.startsWith(`${prefix}.`) || keyPath.startsWith(`${prefix}[`),
  );
}

/**
 * Expands one string under the environment rules and records a finding
 * for every reference that may not be expanded or cannot be resolved.
 * Allowed and disallowed handling stay together so both share the
 * same reference scan and location lookup.
 * Environment values are substituted by name and never copied into a
 * finding, so a secret cannot leak through lint output.
 *
 * @param value - Raw string from the document.
 * @param segments - Key path segments leading to the string.
 * @param context - Shared expansion state.
 * @returns The expanded string, or the raw string when not allowed.
 */
function expandEnvironmentString(
  value: string,
  segments: readonly (string | number)[],
  context: ExpansionContext,
): string {
  const references = [...value.matchAll(ENV_REFERENCE_PATTERN)];
  if (references.length === 0) {
    return value;
  }
  const keyPath = joinKeyPath(segments);
  const position = positionAt(context.locations, segments);
  const variableOf = (reference: RegExpMatchArray): string => reference[1] ?? '';
  if (!isEnvAllowedAt(keyPath, context.allowedKeyPaths)) {
    for (const reference of references) {
      const variable = variableOf(reference);
      context.findings.push(
        makeFinding(
          {
            code: ENV_EXPANSION_CODE,
            message: ensureSentence(
              `Environment variable '${variable}' is expanded at ${displayPath(keyPath)}, where expansion is not allowed`,
            ),
            hint: 'Replace the expansion with a literal value.',
            position,
            keyPath,
            data: { variable },
          },
          context.file,
        ),
      );
    }
    return value;
  }
  let expanded = value;
  for (const reference of references) {
    const variable = variableOf(reference);
    const environmentValue = context.env[variable];
    if (environmentValue === undefined) {
      context.findings.push(
        makeFinding(
          {
            code: ENV_EXPANSION_CODE,
            message: `Environment variable '${variable}' is not set.`,
            hint: `Set '${variable}' in the environment or replace the expansion with a literal value.`,
            position,
            keyPath,
            data: { variable },
          },
          context.file,
        ),
      );
      continue;
    }
    expanded = expanded.replaceAll(`\${${variable}}`, environmentValue);
  }
  return expanded;
}

/**
 * Recursively expands environment references in a parsed document,
 * rebuilding plain records and lists so the caller's value is never
 * mutated. Every site is expanded on its own, because whether
 * expansion is allowed depends on the key path: an anchored object
 * aliased under an allowed key must expand there even when its first
 * site was rejected, and vice versa. Only containers on the current
 * ancestor chain are reused (the copy still being built), which is
 * what breaks self-referential alias cycles instead of looping; a
 * container is removed from that chain as soon as its site finishes,
 * so sibling alias sites expand freshly.
 *
 * @param value - Parsed value to expand.
 * @param segments - Key path segments leading to the value.
 * @param context - Shared expansion state.
 * @returns The expanded value.
 */
function expandEnvironmentValue(
  value: unknown,
  segments: readonly (string | number)[],
  context: ExpansionContext,
): unknown {
  if (typeof value === 'string') {
    return expandEnvironmentString(value, segments, context);
  }
  if (Array.isArray(value)) {
    const inProgress = context.inProgress.get(value);
    if (inProgress !== undefined) {
      return inProgress;
    }
    const expanded: unknown[] = [];
    context.inProgress.set(value, expanded);
    value.forEach((item) => {
      expanded.push(expandEnvironmentValue(item, [...segments, expanded.length], context));
    });
    context.inProgress.delete(value);
    return expanded;
  }
  if (isPlainRecord(value)) {
    const inProgress = context.inProgress.get(value);
    if (inProgress !== undefined) {
      return inProgress;
    }
    const expanded: Record<string, unknown> = {};
    context.inProgress.set(value, expanded);
    for (const [key, entryValue] of Object.entries(value)) {
      expanded[key] = expandEnvironmentValue(entryValue, [...segments, key], context);
    }
    context.inProgress.delete(value);
    return expanded;
  }
  return value;
}

/**
 * Turns a thrown parser error into the first line of its message, for
 * the error finding used when the parser cannot produce a plain value
 * at all (for example when the alias count guard trips). The `yaml`
 * parser only throws `Error` instances.
 *
 * @param error - Error captured by the caller.
 * @returns One line of message text.
 */
function thrownMessage(error: Error): string {
  return error.message.split('\n')[0] ?? 'The YAML document could not be converted to a value';
}

/**
 * Parses one document with the `yaml` parser, indexes CST locations,
 * rejects syntax errors with the parser positions, then expands
 * environment references under the key path rules. The stages stay in
 * one function so a syntax failure short-circuits before expansion
 * and validation, sharing the one document and location index.
 *
 * @param text - YAML source text.
 * @param options - Settled load options.
 * @returns The expanded value (or `undefined` on a syntax error), the
 *   findings so far, the location index and whether syntax failed.
 */
export function parseYamlText(text: string, options: NormalizedLoadOptions): ParsedYaml {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { lineCounter, uniqueKeys: true });
  const index = new Map<string, IndexedLocation>();
  const aliasFindings: LoadFinding[] = [];
  indexNode(document.contents, [], {
    document,
    lineCounter,
    index,
    visited: new Set<object>(),
    aliasFindings,
    file: options.file,
  });
  const syntaxFindings: LoadFinding[] = document.errors.map((parseError) => {
    const firstLine = parseError.message.split('\n')[0] ?? '';
    const cleaned = firstLine.replace(/\s+at line \d+, column \d+:$/, '').trim();
    const offset = parseError.pos[0];
    return makeFinding(
      {
        code: SYNTAX_ERROR_CODE,
        message: ensureSentence(cleaned),
        hint: 'Fix the YAML syntax at the reported line and column.',
        position: positionAtOffset(lineCounter, offset),
        data: { parserCode: parseError.code },
      },
      options.file,
    );
  });
  syntaxFindings.push(...aliasFindings);
  if (syntaxFindings.length > 0) {
    return {
      data: undefined,
      findings: sortFindings(syntaxFindings),
      locations: index,
      hasSyntaxError: true,
    };
  }
  let rawData: unknown;
  try {
    rawData = document.toJS() as unknown;
  } catch (error) {
    const message = thrownMessage(error as Error);
    return {
      data: undefined,
      findings: [
        makeFinding(
          {
            code: SYNTAX_ERROR_CODE,
            message: ensureSentence(message),
            hint: 'Fix the YAML syntax at the reported line and column, or reduce the alias use in the document.',
            position: { line: 1, column: 1 },
            data: { reason: message },
          },
          options.file,
        ),
      ],
      locations: index,
      hasSyntaxError: true,
    };
  }
  const expansionFindings: LoadFinding[] = [];
  const data = expandEnvironmentValue(rawData, [], {
    env: options.env,
    allowedKeyPaths: options.envAllowedKeyPaths,
    locations: index,
    findings: expansionFindings,
    inProgress: new Map<object, unknown>(),
    file: options.file,
  });
  return {
    data,
    findings: sortFindings(expansionFindings),
    locations: index,
    hasSyntaxError: false,
  };
}

/**
 * Parses YAML text and expands allowed environment references, without
 * validating against a schema. Syntax errors come back as `CR-E1105`
 * findings with the parser position and `data` is then `undefined`.
 *
 * @param text - YAML source text.
 * @param options - File label, environment and allowed key paths.
 * @returns The expanded value and any findings, sorted by position.
 */
export function loadYaml(text: string, options?: LoadYamlOptions): LoadYamlParseResult {
  const parsed = parseYamlText(text, normalizeLoadOptions(options));
  return { data: parsed.data, findings: parsed.findings };
}

/**
 * Serializes one plain value to YAML text with the `yaml` library, so
 * strings that look like other scalars (a workspace named `123`)
 * stay quoted strings on disk instead of becoming numbers when the
 * file is read back (R5b P1 major 11). The result always ends with a
 * newline.
 *
 * @param value - Plain JSON-shaped value to serialize.
 * @returns The YAML document text.
 */
export function stringifyYamlValue(value: unknown): string {
  const serialized = stringify(value);
  return serialized.endsWith('\n') ? serialized : `${serialized}\n`;
}
