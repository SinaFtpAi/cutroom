import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { loadYaml } from '@cutwright/schema';

import type { IssueEventInput } from '../adapter.js';

/**
 * Scenario fixtures for the fake adapter (P12.01): the fixture types and
 * the boundary parser that turns `tests/fixtures/agents/<scenario>.yaml`
 * text into a validated `FakeScenario`. The adapter in `fake.ts` replays
 * the parsed scenario; this module owns only reading and validating it,
 * keeping both files inside the size budget.
 */

/**
 * One scripted file change, kept as the exact discriminated union the
 * scenario format allows so a downstream test cannot build a change the
 * parser would reject.
 */
export type FakeScenarioChange =
  | { path: string; write: string }
  | { path: string; replace: { find: string; with: string } }
  | { path: string; append: string }
  | { path: string; delete: true };

/**
 * One parsed scenario fixture: the outcome and summary to report, the
 * token counts and report events to pass through, and the changes to
 * replay in order.
 */
export interface FakeScenario {
  /** Scenario name as written in the fixture, when it names itself. */
  scenario?: string;
  /** Outcome to report; unset derives `changed`/`no-change` from `changes`. */
  outcome?: 'changed' | 'no-change' | 'failed';
  /** Agent summary; a default is built when the fixture omits it. */
  summary?: string;
  /** Token counts the adapter reports, when the fixture scripts them. */
  tokensIn?: number;
  tokensOut?: number;
  /** Report events the adapter passes through, when scripted. */
  reportEvents?: IssueEventInput[];
  /** File changes to replay, in order. */
  changes: FakeScenarioChange[];
}

/**
 * Where the fake adapter reads its scenario from: exactly one source.
 * `scenarioPath` wins over `scenario` because a test that generated its
 * own fixture should never silently read the committed one instead.
 */
export interface FakeAdapterOptions {
  /** Scenario name; read as `<fixturesDir>/<scenario>.yaml`. */
  scenario?: string;
  /** Explicit scenario file path. */
  scenarioPath?: string;
  /**
   * Folder holding `<scenario>.yaml` files. Defaults to the repository's
   * `tests/fixtures/agents` folder, resolved from this module's path.
   */
  fixturesDir?: string;
}

/** Top-level keys a scenario fixture may use; anything else is a typo. */
const SCENARIO_KEYS = new Set([
  'scenario',
  'outcome',
  'summary',
  'tokensIn',
  'tokensOut',
  'reportEvents',
  'changes',
]);

/** Outcomes a scenario may script. */
const SCENARIO_OUTCOMES = new Set(['changed', 'no-change', 'failed']);

/** Keys one scripted change may use; anything else is a typo. */
const CHANGE_KEYS = new Set(['path', 'write', 'replace', 'append', 'delete']);

/** Keys the nested `replace` operation may use. */
const REPLACE_KEYS = new Set(['find', 'with']);

/** Keys one report event may use; `data` itself stays free-form. */
const REPORT_EVENT_KEYS = new Set(['kind', 'text', 'code', 'nodeKind', 'frame', 'data']);

/**
 * Builds the typed error a malformed scenario fixture throws. The codes
 * are the schema loader's (`CR-E1101` unknown key, `CR-E1102` wrong type,
 * `CR-E1103` missing value, `CR-E1104` invalid value), so a fixture
 * author sees the same codes `cutwright lint` uses for user files.
 *
 * @param code - Registered finding code.
 * @param message - One sentence on what is wrong with the fixture.
 * @param hint - One sentence on how to fix the fixture.
 * @param file - Fixture file label for the finding location.
 * @returns The error to throw.
 */
export function scenarioError(
  code: string,
  message: string,
  hint: string,
  file: string,
): CutwrightError {
  return new CutwrightError(
    finding(code, { message, hint, location: { file, line: 1, column: 1 } }),
  );
}

/**
 * Narrows an unknown parsed YAML value to a plain string-keyed record.
 *
 * @param value - Parsed YAML value.
 * @returns The record, or `undefined` when it is not one.
 */
function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype ? (value as Record<string, unknown>) : undefined;
}

/**
 * Reads one required string field of a scenario or change record.
 *
 * @param record - Record holding the field.
 * @param key - Field name.
 * @param file - Fixture file label for errors.
 * @param where - Sentence subject naming the record, for messages.
 * @returns The string value.
 * @throws {CutwrightError} `CR-E1103` when absent, `CR-E1102` when not a string.
 */
function requiredStringField(
  record: Record<string, unknown>,
  key: string,
  file: string,
  where: string,
): string {
  const value = record[key];
  if (value === undefined) {
    throw scenarioError(
      'CR-E1103',
      `${where} is missing '${key}'.`,
      `Add '${key}' to ${where}.`,
      file,
    );
  }
  if (typeof value !== 'string') {
    throw scenarioError(
      'CR-E1102',
      `${where} has a non-string '${key}'.`,
      `Set '${key}' in ${where} to a string.`,
      file,
    );
  }
  return value;
}

/**
 * Rejects keys outside the allowed set for one nested fixture record, so
 * a mistyped nested key cannot be silently ignored while the rest of the
 * record applies.
 *
 * @param record - Nested record to check.
 * @param allowedKeys - Keys the record may use.
 * @param where - Sentence subject naming the record, for messages.
 * @param file - Fixture file label for errors.
 * @throws {CutwrightError} `CR-E1101` on the first unknown key.
 */
function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  where: string,
  file: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw scenarioError(
        'CR-E1101',
        `${where} has unknown key '${key}'.`,
        `Remove '${key}' from ${where} or rename it to a known key.`,
        file,
      );
    }
  }
}

/**
 * Rejects a string field that is empty or only whitespace: such a value
 * carries no information, so the adapter would report a blank summary or
 * a blank report event instead of the fixture author seeing the mistake.
 *
 * @param value - String field value, already typed by the caller.
 * @param key - Field name.
 * @param where - Sentence subject naming the record, for messages.
 * @param file - Fixture file label for errors.
 * @returns The value unchanged.
 * @throws {CutwrightError} `CR-E1104` when the value is blank.
 */
function requireNonBlankField(value: string, key: string, where: string, file: string): string {
  if (value.trim() === '') {
    throw scenarioError(
      'CR-E1104',
      `${where} has an empty '${key}'.`,
      `Set '${key}' in ${where} to non-empty text.`,
      file,
    );
  }
  return value;
}

/**
 * Parses one report event of a scenario fixture.
 *
 * @param value - Parsed YAML value for the event.
 * @param index - Event position in the fixture list, for messages.
 * @param file - Fixture file label for errors.
 * @returns The validated report event input.
 * @throws {CutwrightError} When the event is not a `{kind, text}` record.
 */
function parseReportEvent(value: unknown, index: number, file: string): IssueEventInput {
  const record = asPlainRecord(value);
  const where = `reportEvents[${String(index)}]`;
  if (record === undefined) {
    throw scenarioError(
      'CR-E1102',
      `${where} is not an object.`,
      `Write ${where} as an object with kind and text.`,
      file,
    );
  }
  rejectUnknownKeys(record, REPORT_EVENT_KEYS, where, file);
  const kind = requireNonBlankField(
    requiredStringField(record, 'kind', file, where),
    'kind',
    where,
    file,
  );
  const text = requireNonBlankField(
    requiredStringField(record, 'text', file, where),
    'text',
    where,
    file,
  );
  const optionalString = (key: 'code' | 'nodeKind'): string | undefined => {
    const fieldValue = record[key];
    if (fieldValue === undefined) {
      return undefined;
    }
    if (typeof fieldValue !== 'string') {
      throw scenarioError(
        'CR-E1102',
        `${where} has a non-string '${key}'.`,
        `Set '${key}' in ${where} to a string.`,
        file,
      );
    }
    return fieldValue;
  };
  const frameValue = record.frame;
  if (
    frameValue !== undefined &&
    (typeof frameValue !== 'number' || !Number.isInteger(frameValue) || frameValue < 0)
  ) {
    throw scenarioError(
      'CR-E1102',
      `${where} has an invalid 'frame'.`,
      `Set 'frame' in ${where} to a nonnegative whole number.`,
      file,
    );
  }
  const dataValue = record.data;
  if (dataValue !== undefined && asPlainRecord(dataValue) === undefined) {
    throw scenarioError(
      'CR-E1102',
      `${where} has a non-object 'data'.`,
      `Set 'data' in ${where} to an object.`,
      file,
    );
  }
  const code = optionalString('code');
  const nodeKind = optionalString('nodeKind');
  return {
    kind,
    text,
    ...(code === undefined ? {} : { code }),
    ...(nodeKind === undefined ? {} : { nodeKind }),
    ...(typeof frameValue === 'number' ? { frame: frameValue } : {}),
    ...(dataValue === undefined ? {} : { data: dataValue as Record<string, unknown> }),
  };
}

/**
 * Parses one scripted change, enforcing exactly one operation per change
 * so a fixture cannot ask for two competing edits to the same step.
 *
 * @param value - Parsed YAML value for the change.
 * @param index - Change position in the fixture list, for messages.
 * @param file - Fixture file label for errors.
 * @returns The validated change.
 * @throws {CutwrightError} When the change shape is not one operation.
 */
function parseScenarioChange(value: unknown, index: number, file: string): FakeScenarioChange {
  const record = asPlainRecord(value);
  const where = `changes[${String(index)}]`;
  if (record === undefined) {
    throw scenarioError(
      'CR-E1102',
      `${where} is not an object.`,
      `Write ${where} as an object with a path and one operation.`,
      file,
    );
  }
  rejectUnknownKeys(record, CHANGE_KEYS, where, file);
  const path = requiredStringField(record, 'path', file, where);
  // Count the operations present as booleans, not names: with exactly one
  // present the branches below need no unchecked index or assertion.
  const hasWrite = record.write !== undefined;
  const hasReplace = record.replace !== undefined;
  const hasAppend = record.append !== undefined;
  const hasDelete = record.delete !== undefined;
  const operationCount = [hasWrite, hasReplace, hasAppend, hasDelete].filter(Boolean).length;
  if (operationCount !== 1) {
    throw scenarioError(
      'CR-E1104',
      `${where} must name exactly one operation (write, replace, append or delete).`,
      `Keep one operation in ${where} and remove the others.`,
      file,
    );
  }
  if (hasWrite || hasAppend) {
    const operation = hasWrite ? 'write' : 'append';
    const text = record[operation];
    if (typeof text !== 'string') {
      throw scenarioError(
        'CR-E1102',
        `${where} has a non-string '${operation}'.`,
        `Set '${operation}' in ${where} to a string.`,
        file,
      );
    }
    return operation === 'write' ? { path, write: text } : { path, append: text };
  }
  if (hasDelete) {
    if (record.delete !== true) {
      throw scenarioError(
        'CR-E1104',
        `${where} delete must be true.`,
        `Set 'delete: true' in ${where}, or use write to replace the file.`,
        file,
      );
    }
    return { path, delete: true };
  }
  const replaceRecord = asPlainRecord(record.replace);
  if (replaceRecord === undefined) {
    throw scenarioError(
      'CR-E1102',
      `${where} replace is not an object.`,
      `Write replace in ${where} as an object with find and with.`,
      file,
    );
  }
  rejectUnknownKeys(replaceRecord, REPLACE_KEYS, `${where}.replace`, file);
  return {
    path,
    replace: {
      find: requiredStringField(replaceRecord, 'find', file, `${where}.replace`),
      with: requiredStringField(replaceRecord, 'with', file, `${where}.replace`),
    },
  };
}

/**
 * Parses scenario YAML text into a validated {@link FakeScenario}. YAML
 * syntax errors surface as the loader's own `CR-E1105` finding; shape
 * errors throw the loader-range codes above.
 *
 * @param text - Scenario fixture YAML source.
 * @param file - Fixture file label recorded in finding locations.
 * @returns The validated scenario.
 * @throws {CutwrightError} With the first problem found in the fixture.
 */
export function parseFakeScenario(text: string, file: string): FakeScenario {
  const loaded = loadYaml(text, { file, env: {}, envAllowedKeyPaths: [] });
  const syntaxFinding = loaded.findings[0];
  if (syntaxFinding !== undefined) {
    const loadFinding: Finding = {
      code: syntaxFinding.code,
      severity: syntaxFinding.severity,
      message: syntaxFinding.message,
      hint: syntaxFinding.hint,
      location: syntaxFinding.location,
      ...(syntaxFinding.data === undefined ? {} : { data: syntaxFinding.data }),
    };
    throw new CutwrightError(loadFinding);
  }
  const record = asPlainRecord(loaded.data);
  if (record === undefined) {
    throw scenarioError(
      'CR-E1102',
      'The scenario fixture is not an object.',
      'Write the scenario fixture as a YAML object with a changes list.',
      file,
    );
  }
  for (const key of Object.keys(record)) {
    if (!SCENARIO_KEYS.has(key)) {
      throw scenarioError(
        'CR-E1101',
        `Unknown key '${key}' in the scenario fixture.`,
        `Remove '${key}' or rename it to a scenario key.`,
        file,
      );
    }
  }
  const rawChanges = record.changes;
  if (rawChanges === undefined) {
    throw scenarioError(
      'CR-E1103',
      "The scenario fixture is missing 'changes'.",
      "Add a 'changes' list to the scenario fixture (empty for a no-change scenario).",
      file,
    );
  }
  if (!Array.isArray(rawChanges)) {
    throw scenarioError(
      'CR-E1102',
      "The scenario fixture 'changes' is not a list.",
      "Write 'changes' as a YAML list of file changes.",
      file,
    );
  }
  const changes = rawChanges.map((change, index) => parseScenarioChange(change, index, file));
  const outcomeValue = record.outcome;
  if (
    outcomeValue !== undefined &&
    (typeof outcomeValue !== 'string' || !SCENARIO_OUTCOMES.has(outcomeValue))
  ) {
    throw scenarioError(
      'CR-E1104',
      "The scenario fixture 'outcome' is not changed, no-change or failed.",
      "Set 'outcome' to changed, no-change or failed, or remove it.",
      file,
    );
  }
  const scenarioName = record.scenario;
  if (scenarioName !== undefined && typeof scenarioName !== 'string') {
    throw scenarioError(
      'CR-E1102',
      "The scenario fixture 'scenario' is not a string.",
      "Set 'scenario' to the scenario name as a string.",
      file,
    );
  }
  if (typeof scenarioName === 'string') {
    requireNonBlankField(scenarioName, 'scenario', 'The scenario fixture', file);
  }
  const summary = record.summary;
  if (summary !== undefined && typeof summary !== 'string') {
    throw scenarioError(
      'CR-E1102',
      "The scenario fixture 'summary' is not a string.",
      "Set 'summary' to one sentence as a string.",
      file,
    );
  }
  if (typeof summary === 'string') {
    requireNonBlankField(summary, 'summary', 'The scenario fixture', file);
  }
  const tokenCount = (key: 'tokensIn' | 'tokensOut'): number | undefined => {
    const tokenValue = record[key];
    if (tokenValue === undefined) {
      return undefined;
    }
    if (typeof tokenValue !== 'number' || !Number.isInteger(tokenValue) || tokenValue < 0) {
      throw scenarioError(
        'CR-E1102',
        `The scenario fixture '${key}' is not a nonnegative whole number.`,
        `Set '${key}' to a nonnegative whole number.`,
        file,
      );
    }
    return tokenValue;
  };
  const rawReportEvents = record.reportEvents;
  if (rawReportEvents !== undefined && !Array.isArray(rawReportEvents)) {
    throw scenarioError(
      'CR-E1102',
      "The scenario fixture 'reportEvents' is not a list.",
      "Write 'reportEvents' as a YAML list.",
      file,
    );
  }
  const outcome = outcomeValue as FakeScenario['outcome'];
  if (outcome === 'no-change' && changes.length > 0) {
    throw scenarioError(
      'CR-E1104',
      "The scenario fixture scripts changes but its outcome is 'no-change'.",
      'Remove the changes, or remove the outcome so it derives from them.',
      file,
    );
  }
  if (outcome === 'changed' && changes.length === 0) {
    throw scenarioError(
      'CR-E1104',
      "The scenario fixture scripts no changes but its outcome is 'changed'.",
      'Add a change, or remove the outcome so it derives from the changes.',
      file,
    );
  }
  // The name inside the fixture must match the file it was loaded from, so
  // a renamed or copied fixture cannot silently replay under the wrong
  // scenario name. Checked late so shape errors keep their own codes.
  if (typeof scenarioName === 'string') {
    const fileScenarioName = basename(file).replace(/\.(?:ya?ml)$/i, '');
    if (fileScenarioName !== '' && fileScenarioName !== scenarioName) {
      throw scenarioError(
        'CR-E1104',
        `The scenario fixture names scenario '${scenarioName}' but was loaded as '${fileScenarioName}'.`,
        'Rename the fixture file to match its scenario name, or fix the scenario name.',
        file,
      );
    }
  }
  const tokensIn = tokenCount('tokensIn');
  const tokensOut = tokenCount('tokensOut');
  return {
    ...(typeof scenarioName === 'string' ? { scenario: scenarioName } : {}),
    ...(outcome === undefined ? {} : { outcome }),
    ...(typeof summary === 'string' ? { summary } : {}),
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
    reportEvents: (rawReportEvents ?? []).map((event, index) =>
      parseReportEvent(event, index, file),
    ),
    changes,
  };
}

/**
 * Reads and parses one scenario fixture file.
 *
 * @param scenarioPath - Fixture file path.
 * @returns The validated scenario.
 * @throws {CutwrightError} `CR-E8004` when the file cannot be read, or the
 *   first parse problem as in {@link parseFakeScenario}.
 */
export async function loadFakeScenario(scenarioPath: string): Promise<FakeScenario> {
  let text: string;
  try {
    text = await readFile(scenarioPath, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown read error';
    throw new CutwrightError(
      finding('CR-E8004', {
        message: `The scenario fixture '${basename(scenarioPath)}' cannot be read.`,
        hint: 'Check the scenario fixture path and that the file exists.',
        location: { file: scenarioPath },
        data: { reason },
      }),
    );
  }
  return parseFakeScenario(text, basename(scenarioPath));
}
