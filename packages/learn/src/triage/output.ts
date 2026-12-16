import { validateGroup } from './output-groups.js';
import { validateMergeSuggestions } from './output-merges.js';
import { addIssue, isPlainRecord, rejectUnknownKeys } from './output-shared.js';
import { validateTaskDraft } from './output-tasks.js';
import type {
  TriageAgentOutput,
  TriageBundle,
  TriageGroupProposal,
  TriageOutputIssue,
  TriageOutputValidation,
  TriageTaskDraftProposal,
} from './types.js';

/**
 * Triage output schema and final-message parser (P13.04, F-132): the
 * triage agent returns one JSON object with groups, merge suggestions and
 * task drafts. The validator collects every problem with its path so a
 * malformed reply is fixed in one pass, and enforces the draft contract:
 * every new issue grouped, one merge suggestion at most per issue, and
 * exactly one task draft per fix candidate with a failing-edit fixture.
 */

/** Keys the triage output object may use. */
const OUTPUT_KEYS = new Set(['groups', 'mergeSuggestions', 'taskDrafts']);

/**
 * Validates the groups array and requires every new issue to be grouped.
 *
 * @param raw - Candidate groups array.
 * @param bundle - Bundle supplying the new issues.
 * @param issues - Issue list being built.
 * @returns The clean groups when valid, otherwise the valid subset.
 */
function validateGroups(
  raw: unknown,
  bundle: TriageBundle,
  issues: TriageOutputIssue[],
): TriageGroupProposal[] {
  if (!Array.isArray(raw)) {
    addIssue(issues, 'groups', 'groups must be an array.');
    return [];
  }
  const knownIssueIds = new Set(bundle.issues.map((item) => item.issue.id));
  const groupedIssueIds = new Map<string, string>();
  const groups: TriageGroupProposal[] = [];
  for (const [index, groupValue] of raw.entries()) {
    const group = validateGroup(
      groupValue,
      `groups[${String(index)}]`,
      knownIssueIds,
      groupedIssueIds,
      issues,
    );
    if (group !== undefined) {
      groups.push(group);
    }
  }
  for (const bundleIssue of bundle.issues) {
    if (!groupedIssueIds.has(bundleIssue.issue.id)) {
      addIssue(issues, 'groups', `Issue '${bundleIssue.issue.id}' is not in any group.`);
    }
  }
  return groups;
}

/**
 * Validates the task drafts array and requires one draft per fix
 * candidate.
 *
 * @param raw - Candidate task drafts array.
 * @param bundle - Bundle supplying fix candidates and failing edits.
 * @param issues - Issue list being built.
 * @returns The clean task drafts when valid, otherwise the valid subset.
 */
function validateTaskDrafts(
  raw: unknown,
  bundle: TriageBundle,
  issues: TriageOutputIssue[],
): TriageTaskDraftProposal[] {
  if (!Array.isArray(raw)) {
    addIssue(issues, 'taskDrafts', 'taskDrafts must be an array.');
    return [];
  }
  const draftedIssueIds = new Map<string, string>();
  const taskDrafts: TriageTaskDraftProposal[] = [];
  for (const [index, draftValue] of raw.entries()) {
    const draft = validateTaskDraft(
      draftValue,
      `taskDrafts[${String(index)}]`,
      bundle,
      issues,
      draftedIssueIds,
    );
    if (draft !== undefined) {
      taskDrafts.push(draft);
    }
  }
  for (const issueId of bundle.fixCandidateIssueIds) {
    if (!draftedIssueIds.has(issueId)) {
      addIssue(issues, 'taskDrafts', `Fix candidate issue '${issueId}' needs one task draft.`);
    }
  }
  return taskDrafts;
}

/**
 * Validates one parsed triage output against the bundle: all new issues
 * grouped, merge suggestions canonical and unique, and exactly one task
 * draft per fix candidate with the failing edit fixture available.
 *
 * @param value - Parsed JSON value to validate.
 * @param bundle - Bundle the output answers.
 * @returns The validated output or every issue with its path.
 */
export function validateTriageOutput(value: unknown, bundle: TriageBundle): TriageOutputValidation {
  if (!isPlainRecord(value)) {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The triage output must be a JSON object.' }],
    };
  }
  const issues: TriageOutputIssue[] = [];
  rejectUnknownKeys(value, OUTPUT_KEYS, '$', issues);
  const knownIssueIds = new Set(bundle.issues.map((item) => item.issue.id));
  const groups = validateGroups(value.groups, bundle, issues);
  const mergeSuggestions = validateMergeSuggestions(value.mergeSuggestions, knownIssueIds, issues);
  const taskDrafts = validateTaskDrafts(value.taskDrafts, bundle, issues);
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  const output: TriageAgentOutput = { groups, mergeSuggestions, taskDrafts };
  return { ok: true, value: output };
}

/**
 * Extracts candidate JSON text from a triage final message: bare JSON,
 * else the first fenced JSON block, else the span from first `{` to last
 * `}`, so short prose around one object still parses.
 *
 * @param text - Agent final message.
 * @returns Candidate JSON text, or undefined when none is found.
 */
function extractJsonText(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === '') {
    return undefined;
  }
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // Fall through to fenced and braced forms.
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  if (fenced?.[1] !== undefined && fenced[1].trim() !== '') {
    return fenced[1].trim();
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return text.slice(start, end + 1);
  }
  return undefined;
}

/**
 * Parses and validates the triage agent's final message. Non-JSON,
 * malformed JSON and schema violations all return issues instead of
 * throwing, so the caller maps them to a typed finding.
 *
 * @param text - The triage agent's final message.
 * @param bundle - Bundle the output answers.
 * @returns The validated output or every parsing and schema issue.
 */
export function parseTriageOutputText(text: string, bundle: TriageBundle): TriageOutputValidation {
  const jsonText = extractJsonText(text);
  if (jsonText === undefined) {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The triage final message is not valid JSON.' }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The triage final message is not valid JSON.' }],
    };
  }
  return validateTriageOutput(parsed, bundle);
}
