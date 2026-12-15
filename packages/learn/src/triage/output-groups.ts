import {
  addIssue,
  isPlainRecord,
  rejectUnknownKeys,
  requiredString,
  stringArray,
} from './output-shared.js';
import type { TriageGroupProposal, TriageOutputIssue } from './types.js';

/**
 * Group validation for triage output (P13.04, F-132): every new issue
 * belongs to exactly one group, every group names known issue ids and
 * carries a title and reason.
 */

/** Keys one group may use. */
const GROUP_KEYS = new Set(['title', 'issueIds', 'reason']);

/**
 * Checks one group's issue ids against the known issues and records its
 * membership, reporting unknown, repeated or already-grouped ids.
 *
 * @param issueIds - Validated non-empty issue id list.
 * @param path - Path of the group.
 * @param knownIssueIds - Issue ids present in the bundle.
 * @param groupedIssueIds - Issue id to first group path seen so far.
 * @param issues - Issue list being built.
 */
function recordMembership(
  issueIds: readonly string[],
  path: string,
  knownIssueIds: ReadonlySet<string>,
  groupedIssueIds: Map<string, string>,
  issues: TriageOutputIssue[],
): void {
  const insideGroup = new Set<string>();
  for (const [index, issueId] of issueIds.entries()) {
    const itemPath = `${path}.issueIds[${String(index)}]`;
    if (!knownIssueIds.has(issueId)) {
      addIssue(issues, itemPath, `Unknown issue id '${issueId}'.`);
      continue;
    }
    if (insideGroup.has(issueId)) {
      addIssue(issues, itemPath, `Issue '${issueId}' appears twice in one group.`);
      continue;
    }
    insideGroup.add(issueId);
    const priorGroup = groupedIssueIds.get(issueId);
    if (priorGroup !== undefined) {
      addIssue(
        issues,
        itemPath,
        `Issue '${issueId}' is already in ${priorGroup}; each issue belongs to one group.`,
      );
      continue;
    }
    groupedIssueIds.set(issueId, path);
  }
}

/**
 * Validates one group proposal and records its issue membership.
 *
 * @param value - Candidate group value.
 * @param path - Path of the group.
 * @param knownIssueIds - Issue ids present in the bundle.
 * @param groupedIssueIds - Issue id to first group path seen so far.
 * @param issues - Issue list being built.
 * @returns The group when valid, otherwise undefined.
 */
export function validateGroup(
  value: unknown,
  path: string,
  knownIssueIds: ReadonlySet<string>,
  groupedIssueIds: Map<string, string>,
  issues: TriageOutputIssue[],
): TriageGroupProposal | undefined {
  if (!isPlainRecord(value)) {
    addIssue(issues, path, 'The group must be a JSON object.');
    return undefined;
  }
  const before = issues.length;
  rejectUnknownKeys(value, GROUP_KEYS, path, issues);
  const title = requiredString(value, 'title', path, issues);
  const reason = requiredString(value, 'reason', path, issues);
  const issueIds = stringArray(value.issueIds, `${path}.issueIds`, issues, 1);
  if (issueIds !== undefined) {
    recordMembership(issueIds, path, knownIssueIds, groupedIssueIds, issues);
  }
  if (
    issues.length !== before ||
    title === undefined ||
    reason === undefined ||
    issueIds === undefined
  ) {
    return undefined;
  }
  return { title, issueIds, reason };
}
