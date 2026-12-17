import { canonicalJson } from './canonical-json.js';
import { PROPOSAL_KINDS } from './types.js';
import type {
  LearningBundle,
  LearningBundleInput,
  LearningFeedbackEvent,
  LearningRejectedProposal,
  ProposalRow,
} from './types.js';

/**
 * Deterministic learning bundle builder (P13.05, F-133; `plan/factory.md`
 * section 6): picks one format's open feedback events (events not cited
 * by any existing proposal), attaches its playbook, preset and rejected
 * proposals, and renders the prompt the learning agent reads.
 */

/**
 * Compares two strings by UTF-16 code unit, the locale-independent order
 * determinism (C3) needs.
 *
 * @param left - First text.
 * @param right - Second text.
 * @returns Negative, zero or positive like a sort comparator.
 */
function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/**
 * Selects one format's open feedback events: events that belong to the
 * format and whose id is not cited by any existing proposal yet. Sorted
 * oldest first, then by id, so the bundle stays byte-identical for the
 * same store contents.
 *
 * @param formatId - Format whose events are selected.
 * @param feedbackEvents - Feedback rows of the format and other formats.
 * @param proposals - Existing proposals whose evidence closes events.
 * @returns Copies of the open events in deterministic order.
 */
export function selectOpenFeedbackEvents(
  formatId: string,
  feedbackEvents: readonly LearningFeedbackEvent[],
  proposals: readonly ProposalRow[],
): LearningFeedbackEvent[] {
  const citedEventIds = new Set<string>();
  for (const proposal of proposals) {
    for (const eventId of proposal.evidenceEventIds) {
      citedEventIds.add(eventId);
    }
  }
  return feedbackEvents
    .filter((event) => event.formatId === formatId && !citedEventIds.has(event.id))
    .map((event) => structuredClone(event))
    .sort(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.id, right.id),
    );
}

/**
 * Selects one format's rejected proposals, oldest first then by id, so
 * the agent sees everything it must not propose again.
 *
 * @param formatId - Format whose rejected proposals are selected.
 * @param proposals - Existing proposal rows.
 * @returns Copies of the rejected proposals in deterministic order.
 */
export function selectRejectedProposals(
  formatId: string,
  proposals: readonly ProposalRow[],
): LearningRejectedProposal[] {
  return proposals
    .filter((proposal) => proposal.formatId === formatId && proposal.state === 'rejected')
    .map((proposal) => ({
      id: proposal.id,
      kind: proposal.kind,
      title: proposal.title,
      change: structuredClone(proposal.change),
      evidenceEventIds: [...proposal.evidenceEventIds],
      decidedNote: proposal.decidedNote,
      createdAt: proposal.createdAt,
    }))
    .sort(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.id, right.id),
    );
}

/**
 * Builds the deterministic prompt text the learning agent reads: the
 * output contract, proposal kinds and the format's open events,
 * playbook, preset and rejected proposals as canonical JSON.
 *
 * @param input - Bundle parts.
 * @param openEvents - Selected open feedback events.
 * @param rejectedProposals - Selected rejected proposals.
 * @returns The prompt text.
 */
function buildPromptText(
  input: LearningBundleInput,
  openEvents: readonly LearningFeedbackEvent[],
  rejectedProposals: readonly LearningRejectedProposal[],
): string {
  const payload = {
    formatId: input.formatId,
    preset: input.preset,
    playbook: input.playbook,
    openEvents,
    rejectedProposals,
  };
  return [
    'You are the Cutwright learning agent (factory.md section 6).',
    "Read this format's open feedback events, its playbook, its preset and its rejected proposals.",
    'Group repeated feedback and write one proposal per distinct repeated idea.',
    'Return only one JSON object with the key "proposals":',
    '{"proposals":[{"kind":"' +
      PROPOSAL_KINDS.join('|') +
      '","title":"<short title>","change":{...},"evidenceEventIds":["<open event id>",...]}]}',
    '- Every proposal cites one or more open feedback event ids from this bundle.',
    '- A proposal matching a rejected proposal must not be written again.',
    '- Write proposals only; never edit the preset, playbook, skill, format or code directly.',
    '- Engine-issue proposals are stored and handed to the issue loop as issue events.',
    'Input:',
    canonicalJson(payload),
  ].join('\n');
}

/**
 * Builds one deterministic learning bundle from feedback rows and
 * existing proposals: selects the format's open events and rejected
 * proposals and renders the prompt. The preset and playbook ride along
 * so the agent sees the current format knowledge it proposes changes to.
 *
 * @param input - Format id, preset, playbook, feedback events and proposals.
 * @returns The assembled bundle with its prompt text.
 */
export function buildLearningBundle(input: LearningBundleInput): LearningBundle {
  const openEvents = selectOpenFeedbackEvents(
    input.formatId,
    input.feedbackEvents,
    input.proposals,
  );
  const rejectedProposals = selectRejectedProposals(input.formatId, input.proposals);
  return {
    formatId: input.formatId,
    preset: structuredClone(input.preset),
    playbook: input.playbook,
    openEvents,
    rejectedProposals,
    openEventIds: openEvents.map((event) => event.id),
    promptText: buildPromptText(input, openEvents, rejectedProposals),
  };
}
