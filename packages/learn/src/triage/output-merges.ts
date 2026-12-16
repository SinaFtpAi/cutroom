import { addIssue, isPlainRecord, rejectUnknownKeys, requiredString } from './output-shared.js';
import type { TriageMergeSuggestionProposal, TriageOutputIssue } from './types.js';

/**
 * Merge suggestion validation for triage output (P13.04, F-132): known
 * issue ids, no self merge, at most one suggestion per issue, and no
 * target that is itself a suggestion source (one-level canonical merges).
 */

/** Keys one merge suggestion may use. */
const MERGE_KEYS = new Set(['issueId', 'targetIssueId', 'reason', 'similarity']);

/**
 * The fields read from one validated merge suggestion entry.
 */
interface MergeFields {
  issueId?: string;
  targetIssueId?: string;
  reason?: string;
  similarity?: number;
}

/**
 * Merge relation maps while validating one suggestion list.
 */
interface MergeRelations {
  sourcePaths: Map<string, string>;
  targetPaths: Map<string, string>;
}

/**
 * Reads and validates the scalar fields of one merge suggestion entry.
 *
 * @param value - Plain object merge suggestion.
 * @param path - Path of the entry.
 * @param issues - Issue list being built.
 * @returns The validated fields present.
 */
function readMergeFields(
  value: Record<string, unknown>,
  path: string,
  issues: TriageOutputIssue[],
): MergeFields {
  const issueId = requiredString(value, 'issueId', path, issues);
  const targetIssueId = requiredString(value, 'targetIssueId', path, issues);
  const reason = requiredString(value, 'reason', path, issues);
  let similarity: number | undefined;
  if (value.similarity !== undefined) {
    if (
      typeof value.similarity !== 'number' ||
      !Number.isFinite(value.similarity) ||
      value.similarity < 0 ||
      value.similarity > 1
    ) {
      addIssue(issues, `${path}.similarity`, 'similarity must be a number between 0 and 1.');
    } else {
      similarity = value.similarity;
    }
  }
  return {
    ...(issueId === undefined ? {} : { issueId }),
    ...(targetIssueId === undefined ? {} : { targetIssueId }),
    ...(reason === undefined ? {} : { reason }),
    ...(similarity === undefined ? {} : { similarity }),
  };
}

/**
 * Checks the merge relation of one entry against the known issues and
 * the relations seen so far, reporting self, unknown, duplicate or
 * chained merges.
 *
 * @param fields - Validated scalar fields of the entry.
 * @param knownIssueIds - Issue ids present in the bundle.
 * @param relations - Relation maps seen so far.
 * @param path - Path of the entry.
 * @param issues - Issue list being built.
 */
function checkMergeRelations(
  fields: MergeFields,
  knownIssueIds: ReadonlySet<string>,
  relations: MergeRelations,
  path: string,
  issues: TriageOutputIssue[],
): void {
  const { issueId, targetIssueId } = fields;
  if (issueId !== undefined) {
    if (!knownIssueIds.has(issueId)) {
      addIssue(issues, `${path}.issueId`, `Unknown issue id '${issueId}'.`);
    }
    const priorSource = relations.sourcePaths.get(issueId);
    if (priorSource !== undefined) {
      addIssue(
        issues,
        `${path}.issueId`,
        `Issue '${issueId}' already has a merge suggestion at ${priorSource}.`,
      );
    }
    const priorTarget = relations.targetPaths.get(issueId);
    if (priorTarget !== undefined) {
      addIssue(
        issues,
        `${path}.issueId`,
        `Issue '${issueId}' is already a merge target at ${priorTarget}; chains are not allowed.`,
      );
    }
  }
  if (targetIssueId !== undefined) {
    if (!knownIssueIds.has(targetIssueId)) {
      addIssue(issues, `${path}.targetIssueId`, `Unknown issue id '${targetIssueId}'.`);
    } else if (targetIssueId === issueId) {
      addIssue(issues, `${path}.targetIssueId`, 'An issue cannot merge into itself.');
    }
    if (relations.sourcePaths.has(targetIssueId)) {
      addIssue(
        issues,
        `${path}.targetIssueId`,
        `Issue '${targetIssueId}' already has a merge suggestion; chains are not allowed.`,
      );
    }
  }
}

/**
 * Validates the merge suggestions array and returns its clean entries.
 *
 * @param raw - Candidate merge suggestions array.
 * @param knownIssueIds - Issue ids present in the bundle.
 * @param issues - Issue list being built.
 * @returns The clean suggestions when valid, otherwise the valid subset.
 */
export function validateMergeSuggestions(
  raw: unknown,
  knownIssueIds: ReadonlySet<string>,
  issues: TriageOutputIssue[],
): TriageMergeSuggestionProposal[] {
  if (!Array.isArray(raw)) {
    addIssue(issues, 'mergeSuggestions', 'mergeSuggestions must be an array.');
    return [];
  }
  const clean: TriageMergeSuggestionProposal[] = [];
  const relations: MergeRelations = { sourcePaths: new Map(), targetPaths: new Map() };
  for (const [index, value] of raw.entries()) {
    const path = `mergeSuggestions[${String(index)}]`;
    if (!isPlainRecord(value)) {
      addIssue(issues, path, 'The merge suggestion must be a JSON object.');
      continue;
    }
    const before = issues.length;
    rejectUnknownKeys(value, MERGE_KEYS, path, issues);
    const fields = readMergeFields(value, path, issues);
    checkMergeRelations(fields, knownIssueIds, relations, path, issues);
    if (
      issues.length !== before ||
      fields.issueId === undefined ||
      fields.targetIssueId === undefined ||
      fields.reason === undefined
    ) {
      continue;
    }
    if (!relations.sourcePaths.has(fields.issueId)) {
      relations.sourcePaths.set(fields.issueId, path);
    }
    if (!relations.targetPaths.has(fields.targetIssueId)) {
      relations.targetPaths.set(fields.targetIssueId, path);
    }
    clean.push({
      issueId: fields.issueId,
      targetIssueId: fields.targetIssueId,
      reason: fields.reason,
      ...(fields.similarity === undefined ? {} : { similarity: fields.similarity }),
    });
  }
  return clean;
}
