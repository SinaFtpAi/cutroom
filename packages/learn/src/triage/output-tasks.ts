import { TRIAGE_TASK_SIZES } from './types.js';
import {
  addIssue,
  isPlainRecord,
  rejectUnknownKeys,
  requiredString,
  stringArray,
} from './output-shared.js';
import type {
  TriageBundle,
  TriageOutputIssue,
  TriageTaskDraftProposal,
  TriageTaskSize,
} from './types.js';

/**
 * Task draft validation for triage output (P13.04, F-132): every field
 * of Cutwright's task shape, one draft per fix candidate, none for any
 * other issue, and a failing edit available for the regression fixture.
 */

/** Keys one task draft may use. */
const TASK_KEYS = new Set([
  'issueId',
  'title',
  'lane',
  'deps',
  'features',
  'size',
  'read',
  'files',
  'steps',
  'tests',
  'commands',
  'doneWhen',
  'not',
]);

/**
 * Validates a task size field.
 *
 * @param value - Candidate size value.
 * @param path - Path of the draft.
 * @param issues - Issue list being built.
 * @returns The size when valid, otherwise undefined.
 */
function readTaskSize(
  value: unknown,
  path: string,
  issues: TriageOutputIssue[],
): TriageTaskSize | undefined {
  if (typeof value !== 'string' || !(TRIAGE_TASK_SIZES as readonly string[]).includes(value)) {
    addIssue(issues, `${path}.size`, 'size must be S, M or L.');
    return undefined;
  }
  return value as TriageTaskSize;
}

/**
 * Reads an optional string array field, returning undefined when the
 * field is absent or invalid. Invalid values add their own issues.
 *
 * @param record - Object holding the field.
 * @param key - Field name.
 * @param path - Path of the object.
 * @param issues - Issue list being built.
 * @returns The clean array when present and valid, otherwise undefined.
 */
function optionalStringArray(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: TriageOutputIssue[],
): string[] | undefined {
  const value = record[key];
  return value === undefined ? undefined : stringArray(value, `${path}.${key}`, issues);
}

/**
 * Reads and validates every task-shape field of one draft object.
 *
 * @param value - Plain object task draft.
 * @param path - Path of the draft.
 * @param issues - Issue list being built.
 * @returns The clean fields when valid, otherwise undefined.
 */
function readTaskFields(
  value: Record<string, unknown>,
  path: string,
  issues: TriageOutputIssue[],
): TriageTaskDraftProposal | undefined {
  const before = issues.length;
  const issueId = requiredString(value, 'issueId', path, issues);
  const title = requiredString(value, 'title', path, issues);
  const lane = requiredString(value, 'lane', path, issues);
  const deps = requiredString(value, 'deps', path, issues);
  const features = stringArray(value.features, `${path}.features`, issues, 1);
  const size = readTaskSize(value.size, path, issues);
  const read = optionalStringArray(value, 'read', path, issues);
  const files = stringArray(value.files, `${path}.files`, issues, 1);
  const steps = stringArray(value.steps, `${path}.steps`, issues, 1);
  const tests = stringArray(value.tests, `${path}.tests`, issues, 1);
  const commands = stringArray(value.commands, `${path}.commands`, issues, 1);
  const doneWhen = stringArray(value.doneWhen, `${path}.doneWhen`, issues, 1);
  const not = optionalStringArray(value, 'not', path, issues);
  if (
    issues.length !== before ||
    issueId === undefined ||
    title === undefined ||
    lane === undefined ||
    deps === undefined ||
    features === undefined ||
    size === undefined ||
    files === undefined ||
    steps === undefined ||
    tests === undefined ||
    commands === undefined ||
    doneWhen === undefined
  ) {
    return undefined;
  }
  return {
    issueId,
    title,
    lane,
    deps,
    features,
    size,
    ...(read === undefined ? {} : { read }),
    files,
    steps,
    tests,
    commands,
    doneWhen,
    ...(not === undefined ? {} : { not }),
  };
}

/**
 * Checks one task draft's issue context: known issue, fix candidate,
 * failing edit available, and no earlier draft for the same issue.
 *
 * @param issueId - Draft issue id.
 * @param path - Path of the draft.
 * @param bundle - Bundle supplying known issues and failing edits.
 * @param issues - Issue list being built.
 * @param draftedIssueIds - Issue id to first draft path seen so far.
 */
function checkTaskContext(
  issueId: string,
  path: string,
  bundle: TriageBundle,
  issues: TriageOutputIssue[],
  draftedIssueIds: Map<string, string>,
): void {
  const bundleIssue = bundle.issues.find((item) => item.issue.id === issueId);
  if (bundleIssue === undefined) {
    addIssue(issues, `${path}.issueId`, `Unknown issue id '${issueId}'.`);
  } else if (!bundleIssue.fixCandidate) {
    addIssue(
      issues,
      `${path}.issueId`,
      `Issue '${issueId}' is not a fix candidate and cannot have a task draft.`,
    );
  } else if (bundleIssue.failingEdit === null) {
    addIssue(
      issues,
      `${path}.issueId`,
      `Issue '${issueId}' has no failing edit to use as the regression fixture.`,
    );
  }
  const priorDraft = draftedIssueIds.get(issueId);
  if (priorDraft !== undefined) {
    addIssue(
      issues,
      `${path}.issueId`,
      `Issue '${issueId}' already has a task draft at ${priorDraft}.`,
    );
  } else {
    draftedIssueIds.set(issueId, path);
  }
}

/**
 * Validates one task draft proposal against the task shape fields and
 * the issue's fix-candidate status.
 *
 * @param value - Candidate task draft.
 * @param path - Path of the draft.
 * @param bundle - Bundle supplying known issues and failing edits.
 * @param issues - Issue list being built.
 * @param draftedIssueIds - Issue id to first draft path seen so far.
 * @returns The task draft when valid, otherwise undefined.
 */
export function validateTaskDraft(
  value: unknown,
  path: string,
  bundle: TriageBundle,
  issues: TriageOutputIssue[],
  draftedIssueIds: Map<string, string>,
): TriageTaskDraftProposal | undefined {
  if (!isPlainRecord(value)) {
    addIssue(issues, path, 'The task draft must be a JSON object.');
    return undefined;
  }
  const before = issues.length;
  rejectUnknownKeys(value, TASK_KEYS, path, issues);
  const fields = readTaskFields(value, path, issues);
  if (fields !== undefined) {
    checkTaskContext(fields.issueId, path, bundle, issues, draftedIssueIds);
  }
  if (issues.length !== before || fields === undefined) {
    return undefined;
  }
  return fields;
}
