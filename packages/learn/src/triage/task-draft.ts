import { TRIAGE_TASK_SHAPE_FIELDS } from './types.js';
import type { TriageBundleIssue, TriageTaskDraft, TriageTaskDraftProposal } from './types.js';

/**
 * Task-draft renderer (P13.04, F-132): turns one validated agent task
 * proposal into the exact field shape of `plan/templates/task.md`, with
 * the failing edit and its event ids carried as the regression fixture.
 * The renderer owns the formatting so an agent cannot drop a required
 * field or invent a different fixture.
 */

/**
 * Formats a number of items as indented numbered lines, or `none.` when
 * the list is empty. Keeps the rendered task readable in plan files.
 *
 * @param items - Text items to number.
 * @returns The formatted block.
 */
function formatNumbered(items: readonly string[]): string {
  if (items.length === 0) {
    return 'none.';
  }
  return items.map((item, index) => `  ${String(index + 1)}. ${item}`).join('\n');
}

/**
 * Formats an optional note list as one sentence, or `none.`.
 *
 * @param items - Note items.
 * @returns The joined text.
 */
function formatInline(items: readonly string[] | undefined): string {
  if (items === undefined || items.length === 0) {
    return 'none.';
  }
  return items.join(' ');
}

/**
 * Renders a validated task draft proposal in Cutwright's task shape with
 * the failing edit as its regression fixture. The issue's own id and
 * fingerprint tie the draft back to the issue it came from.
 *
 * @param proposal - Validated task draft proposal.
 * @param bundleIssue - Bundle issue carrying the failing edit and events.
 * @returns The draft stored on the issue.
 */
export function renderTriageTaskDraft(
  proposal: TriageTaskDraftProposal,
  bundleIssue: TriageBundleIssue,
): TriageTaskDraft {
  const issue = bundleIssue.issue;
  // Validation guarantees a fix candidate has a failing edit before the
  // renderer runs; a direct caller without one still gets a clear text.
  const failingEdit = bundleIssue.failingEdit ?? 'unknown';
  const eventIds = bundleIssue.failingEventIds;
  const fixtureLine =
    `Regression fixture: failing edit \`${failingEdit}\` (issue \`${issue.id}\`, ` +
    `fingerprint \`${issue.fingerprint}\`, events \`${eventIds.join(', ') || 'none'}\`).`;
  const readLine =
    proposal.read === undefined || proposal.read.length === 0
      ? 'the issue events and the failing edit.'
      : proposal.read.join('; ');
  const taskText = [
    `### TBD-${issue.id} ${proposal.title}`,
    `- **Lane:** ${proposal.lane}   **Deps:** ${proposal.deps}   **Features:** ${proposal.features.join(', ')}   **Size:** ${proposal.size}`,
    `- **Read:** ${readLine}`,
    `- **Files:** ${proposal.files.join(', ')}`,
    `- **Do:**\n${formatNumbered(proposal.steps)}`,
    `- **Tests:** ${fixtureLine}\n${formatNumbered(proposal.tests)}`,
    `- **Commands:**\n${formatNumbered(proposal.commands)}`,
    `- **Done when:**\n${formatNumbered(proposal.doneWhen)}`,
    `- **Not:** ${formatInline(proposal.not)}`,
  ].join('\n');
  return {
    issueId: issue.id,
    title: proposal.title,
    failingEdit,
    failingEventIds: [...eventIds],
    taskText,
  };
}

/**
 * Checks rendered task text for the heading and every field of
 * `plan/templates/task.md`. Returns one message per missing field so a
 * skill or renderer drift is fixed in one pass.
 *
 * @param text - Rendered task text.
 * @returns Missing shape problems, empty when the shape is complete.
 */
export function validateTaskDraftShape(text: string): string[] {
  const problems: string[] = [];
  if (!/^### \S+ \S/u.test(text)) {
    problems.push('Missing task heading.');
  }
  for (const field of TRIAGE_TASK_SHAPE_FIELDS) {
    if (!text.includes(`**${field}:**`)) {
      problems.push(`Missing task shape field: ${field}.`);
    }
  }
  return problems;
}
