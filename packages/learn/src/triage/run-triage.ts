import { finding } from '../../../core/src/findings.js';
import { buildTriageBundle } from './bundle.js';
import { parseTriageOutputText } from './output.js';
import { renderTriageTaskDraft } from './task-draft.js';
import { TRIAGE_OUTPUT_INVALID_CODE } from './types.js';
import type {
  IssueTriageDraft,
  RunTriageOptions,
  TriageBundleIssue,
  TriageGroupProposal,
  TriageMergeSuggestion,
  TriageMergeSuggestionProposal,
  TriageOutputIssue,
  TriageRunResult,
  TriageTaskDraftProposal,
} from './types.js';

/**
 * Triage run (P13.04, F-132; `plan/factory.md` section 7): before the
 * weekly audit, runs the `triage` agent over the new issues, validates
 * its groups, merge suggestions and fix task drafts, and writes one
 * draft per triaged issue. It never changes an issue state, verdict or
 * code; the owner decides every verdict and a fix lands through the
 * normal development flow.
 */

/**
 * Whether a signal has aborted by now. Read through a helper because
 * the run reads the signal, awaits the agent, then reads it again; a
 * direct property read narrowed by the first check cannot see a late
 * abort.
 *
 * @param signal - Signal to read, when the caller supplied one.
 * @returns Whether the signal has aborted.
 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Builds a lookup map keyed by issue id.
 *
 * @param proposals - Proposals carrying an issue id.
 * @returns The proposal by issue id.
 */
function byIssueId<T extends { issueId: string }>(proposals: readonly T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const proposal of proposals) {
    map.set(proposal.issueId, proposal);
  }
  return map;
}

/**
 * Converts a validated merge suggestion proposal into the stored draft
 * shape, keeping the optional similarity field absent when not given.
 *
 * @param proposal - Validated merge suggestion.
 * @returns The stored suggestion.
 */
function mergeSuggestionOf(proposal: TriageMergeSuggestionProposal): TriageMergeSuggestion {
  return {
    issueId: proposal.issueId,
    targetIssueId: proposal.targetIssueId,
    reason: proposal.reason,
    ...(proposal.similarity === undefined ? {} : { similarity: proposal.similarity }),
  };
}

/**
 * Builds the invalid result for a triage run: every validation issue plus
 * the registered finding code and its default hint, so callers surface
 * an actionable finding instead of raw validation text.
 *
 * @param validationIssues - Problems found in the agent reply.
 * @returns The invalid run result carrying code and hint.
 */
function invalidResult(validationIssues: TriageOutputIssue[]): TriageRunResult {
  const invalidFinding = finding(TRIAGE_OUTPUT_INVALID_CODE);
  return {
    status: 'invalid',
    code: TRIAGE_OUTPUT_INVALID_CODE,
    hint: invalidFinding.hint,
    validationIssues,
  };
}

/**
 * Builds the draft for one bundle issue from the validated agent output.
 *
 * @param bundleIssue - Issue entering the run.
 * @param group - Group containing the issue.
 * @param merge - Merge suggestion for the issue, when any.
 * @param taskProposal - Task draft proposal for the issue, when any.
 * @param createdAt - Draft timestamp (ISO 8601).
 * @returns The draft to store on the issue.
 */
function draftForIssue(
  bundleIssue: TriageBundleIssue,
  group: TriageGroupProposal,
  merge: TriageMergeSuggestionProposal | undefined,
  taskProposal: TriageTaskDraftProposal | undefined,
  createdAt: string,
): IssueTriageDraft {
  return {
    issueId: bundleIssue.issue.id,
    groupTitle: group.title,
    mergeSuggestion: merge === undefined ? null : mergeSuggestionOf(merge),
    taskDraft: taskProposal === undefined ? null : renderTriageTaskDraft(taskProposal, bundleIssue),
    createdAt,
  };
}

/**
 * Runs the triage pass over the new issues: builds the deterministic
 * bundle, asks the triage agent for groups, merge suggestions and task
 * drafts, validates the reply against the bundle, and writes one draft
 * per issue only when the whole reply is valid and the run was not
 * aborted. Invalid output writes nothing, so no partial drafts land.
 *
 * @param options - Issues, events, agent, draft store, clock and signal.
 * @returns Done with the written drafts, invalid with every validation
 *   issue, or aborted.
 */
export async function runTriage(options: RunTriageOptions): Promise<TriageRunResult> {
  if (signalAborted(options.signal)) {
    return { status: 'aborted' };
  }
  const bundle = buildTriageBundle(options.issues, options.events);
  if (bundle.issues.length === 0) {
    return { status: 'done', consideredIssueIds: [], groups: [], drafts: [] };
  }
  const signal = options.signal ?? new AbortController().signal;
  const replyText = await options.agent.run(bundle, signal);
  if (signalAborted(options.signal)) {
    return { status: 'aborted' };
  }
  const validation = parseTriageOutputText(replyText, bundle);
  if (!validation.ok) {
    return invalidResult(validation.issues);
  }
  const output = validation.value;
  const groupsByIssue = new Map<string, TriageGroupProposal>();
  for (const group of output.groups) {
    for (const issueId of group.issueIds) {
      groupsByIssue.set(issueId, group);
    }
  }
  const mergesByIssue = byIssueId(output.mergeSuggestions);
  const tasksByIssue = byIssueId(output.taskDrafts);
  const createdAt = (options.now ?? ((): Date => new Date()))().toISOString();
  const drafts: IssueTriageDraft[] = [];
  for (const bundleIssue of bundle.issues) {
    const issueId = bundleIssue.issue.id;
    const group = groupsByIssue.get(issueId);
    if (group === undefined) {
      // Validation guarantees one group per issue; this guard keeps the
      // draft shape total if the validator ever drifts.
      return invalidResult([
        { path: 'groups', message: `Issue '${issueId}' is not in any group.` },
      ]);
    }
    drafts.push(
      draftForIssue(
        bundleIssue,
        group,
        mergesByIssue.get(issueId),
        tasksByIssue.get(issueId),
        createdAt,
      ),
    );
  }
  for (const draft of drafts) {
    await options.store.save(draft);
  }
  const groups: TriageGroupProposal[] = output.groups.map((group) => ({
    title: group.title,
    issueIds: [...group.issueIds],
    reason: group.reason,
  }));
  return {
    status: 'done',
    consideredIssueIds: bundle.issues.map((item) => item.issue.id),
    groups,
    drafts,
  };
}
