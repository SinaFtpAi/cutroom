import { TRIAGE_CANDIDATE_STATES, TRIAGE_TASK_SHAPE_FIELDS } from './types.js';
import type {
  TriageBundle,
  TriageBundleIssue,
  TriageIssueEventRow,
  TriageIssueRow,
} from './types.js';

/**
 * Deterministic triage bundle builder (P13.04, F-132; `plan/factory.md`
 * section 7): picks the new issues before the weekly audit, attaches
 * their events oldest first, marks fix candidates and the failing edit
 * each draft must use as its regression fixture, and renders the prompt
 * the `triage` agent reads.
 */

/**
 * Whether one issue is a fix candidate: owner-marked `fix`, reopened
 * `regressed`, or a new `open` issue whose events are not all `idea`.
 * Idea events always wait for the owner's verdict (factory section 7),
 * so an idea-only issue still gets a group but no task draft. The bundle
 * also requires a failing edit before marking the issue a fix candidate,
 * so an issue with no replayable edit is group-only too.
 *
 * @param issue - Issue row to classify.
 * @param events - Events of that issue.
 * @returns True when triage drafts a fix task for the issue.
 */
export function isFixCandidate(
  issue: TriageIssueRow,
  events: readonly TriageIssueEventRow[],
): boolean {
  if (issue.state === 'fix' || issue.state === 'regressed') {
    return true;
  }
  if (issue.state !== 'open') {
    return false;
  }
  return events.length === 0 || events.some((event) => event.kind !== 'idea');
}

/**
 * Selects the issues triage considers before the weekly audit: states
 * `open`, `fix` and `regressed`, sorted by `firstSeen` then id so the
 * bundle and prompt stay byte-identical for the same store contents.
 *
 * @param issues - Candidate issue rows.
 * @returns The selected issues in deterministic order.
 */
export function selectTriageIssues(issues: readonly TriageIssueRow[]): TriageIssueRow[] {
  const candidateStates: readonly string[] = TRIAGE_CANDIDATE_STATES;
  return issues
    .filter((issue) => candidateStates.includes(issue.state))
    .sort(
      (left, right) =>
        left.firstSeen.localeCompare(right.firstSeen) || left.id.localeCompare(right.id),
    );
}

/**
 * Converts a JSON-like value into a key-sorted clone, so object key
 * insertion order from a database row can never change the prompt bytes
 * for the same issue contents (constitution C3).
 *
 * @param value - Value to canonicalize.
 * @returns The key-sorted clone.
 */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = stableValue(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Builds the deterministic prompt text the triage agent reads: the
 * output contract, the task shape field list and the selected issues
 * with their events as canonical JSON.
 *
 * @param issues - Selected bundle issues.
 * @returns The prompt text.
 */
function buildPromptText(issues: readonly TriageBundleIssue[]): string {
  const payload = issues.map((item) => ({
    issue: item.issue,
    events: item.events,
    fixCandidate: item.fixCandidate,
    failingEdit: item.failingEdit,
    failingEventIds: item.failingEventIds,
  }));
  const lines = [
    'You are the Cutwright triage agent before the weekly issues audit (factory.md section 7).',
    'Group every new issue, suggest merges for near-duplicates, and draft one fix task for each fix candidate.',
    'Return only one JSON object with keys "groups", "mergeSuggestions" and "taskDrafts":',
    '- "groups": [{title, issueIds, reason}], every issue in exactly one group.',
    '- "mergeSuggestions": [{issueId, targetIssueId, reason, similarity?}], at most one per issue;',
    '  the target is another issue in this bundle and is not itself a suggestion source.',
    '- "taskDrafts": [{issueId, title, lane, deps, features, size, read?, files, steps, tests, commands,',
    '  doneWhen, not?}], exactly one per fix candidate and none for any other issue.',
    `Write every task in the Cutwright task shape with fields: ${TRIAGE_TASK_SHAPE_FIELDS.join(', ')}.`,
    'Use the issue failing edit as the regression fixture in Tests.',
    'Write only drafts. Never change code, issue state or a verdict; the owner decides.',
    'Issues and events:',
    JSON.stringify(stableValue(payload), null, 2),
  ];
  return lines.join('\n');
}

/**
 * Builds one triage bundle from the issue rows and event rows: selects
 * the new issues, sorts their events by time then id, finds the earliest
 * failing edit and its event ids, marks fix candidates and renders the
 * deterministic prompt.
 *
 * @param issues - Issue rows to select new issues from.
 * @param events - Event rows of those issues (others are ignored).
 * @returns The bundle handed to the triage agent.
 */
export function buildTriageBundle(
  issues: readonly TriageIssueRow[],
  events: readonly TriageIssueEventRow[],
): TriageBundle {
  const selectedIssues = selectTriageIssues(issues);
  const eventsByIssue = new Map<string, TriageIssueEventRow[]>();
  for (const event of events) {
    const issueEvents = eventsByIssue.get(event.issueId) ?? [];
    issueEvents.push(event);
    eventsByIssue.set(event.issueId, issueEvents);
  }
  const bundleIssues: TriageBundleIssue[] = selectedIssues.map((issue) => {
    const issueEvents = [...(eventsByIssue.get(issue.id) ?? [])].sort(
      (left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id),
    );
    // The earliest event that names an edit is the failure the draft's
    // regression test must reproduce; an event with no edit cannot be
    // replayed, so later events get their turn.
    const failingEvent = issueEvents.find(
      (event) => event.editId !== null && event.editId.trim() !== '',
    );
    const failingEdit = failingEvent?.editId ?? null;
    const failingEventIds =
      failingEdit === null
        ? []
        : issueEvents.filter((event) => event.editId === failingEdit).map((event) => event.id);
    // An issue with no replayable edit stays group-only: no task draft can
    // name the regression fixture, so treating it as a fix candidate would
    // make every agent reply invalid for the whole batch.
    const fixCandidate = failingEdit !== null && isFixCandidate(issue, issueEvents);
    return {
      issue,
      events: issueEvents,
      fixCandidate,
      failingEdit,
      failingEventIds,
    };
  });
  const fixCandidateIssueIds = bundleIssues
    .filter((item) => item.fixCandidate)
    .map((item) => item.issue.id);
  return {
    issues: bundleIssues,
    fixCandidateIssueIds,
    promptText: buildPromptText(bundleIssues),
  };
}
