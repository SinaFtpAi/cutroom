import { randomUUID } from 'node:crypto';

import { buildLearningBundle } from './bundle.js';
import { filterProposedChanges } from './matching.js';
import { parseLearningOutputText } from './output.js';
import type {
  LearningBundle,
  LearningIssueEventInput,
  LearningOutputIssue,
  LearningProposalCandidate,
  ProposalRow,
  RunLearningOptions,
  LearningRunResult,
  SkippedLearningProposal,
} from './types.js';

/**
 * The learning pass (P13.05, F-133; `plan/factory.md` section 6): build
 * one format's deterministic bundle, ask the learning agent for
 * proposals, validate them, drop candidates matching rejected or
 * already accepted ideas, and write the rest. Engine-issue proposals
 * are stored as proposal rows so their evidence events close, and are
 * also handed to the engine issue loop as issue events (P13.03).
 */

/**
 * Whether a signal has aborted by now. Read through a helper because
 * the pass checks before and after awaiting the agent, so the second
 * read sees a late abort.
 *
 * @param signal - Signal to read, when given.
 * @returns Whether the signal has aborted.
 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Reads a non-blank string field from an open change record.
 *
 * @param value - Candidate field value.
 * @returns The string when non-blank, otherwise undefined.
 */
function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * Reads a nonnegative whole number field from an open change record.
 *
 * @param value - Candidate field value.
 * @returns The number when a nonnegative integer, otherwise undefined.
 */
function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Reads a finding code field from an open change record.
 *
 * @param value - Candidate field value.
 * @returns The code when it has the registered CR-E/W/I#### shape.
 */
function findingCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^CR-[EWI]\d{4}$/u.test(value) ? value : undefined;
}

/**
 * Converts one engine-issue proposal into an issue event input for the
 * engine issue loop (P13.03): the title becomes the event text, detail
 * fields in the change map to issue columns when well-formed, and the
 * format id and evidence ids ride in `data` for triage.
 *
 * @param proposal - Validated engine-issue candidate.
 * @param formatId - Format the learning pass runs for.
 * @returns The issue event input to record.
 */
function engineIssueEventInput(
  proposal: LearningProposalCandidate,
  formatId: string,
): LearningIssueEventInput {
  const change = proposal.change;
  const editId = nonBlankString(change.editId);
  const frame = nonNegativeInteger(change.frame);
  const code = findingCode(change.code);
  const nodeKind = nonBlankString(change.nodeKind);
  const presetFamily = nonBlankString(change.presetFamily);
  return {
    kind: 'wrong',
    text: proposal.title,
    ...(editId === undefined ? {} : { editId }),
    ...(frame === undefined ? {} : { frame }),
    ...(code === undefined ? {} : { code }),
    ...(nodeKind === undefined ? {} : { nodeKind }),
    ...(presetFamily === undefined ? {} : { presetFamily }),
    data: {
      formatId,
      proposalKind: 'engine-issue',
      title: proposal.title,
      evidenceEventIds: [...proposal.evidenceEventIds],
      change: structuredClone(proposal.change),
      source: 'learning',
    },
  };
}

/**
 * Builds the deterministic learning bundle for one pass.
 *
 * @param options - Format knowledge, feedback events and proposals.
 * @returns The bundle handed to the learning agent.
 */
function buildBundleForOptions(options: RunLearningOptions): LearningBundle {
  return buildLearningBundle({
    formatId: options.formatId,
    preset: options.preset,
    playbook: options.playbook,
    feedbackEvents: options.feedbackEvents,
    proposals: options.proposals,
  });
}

/**
 * Result of validating and filtering one agent reply: accepted and
 * skipped candidates, or every output validation issue.
 */
type AcceptedCandidatesResult =
  | { ok: true; accepted: LearningProposalCandidate[]; skipped: SkippedLearningProposal[] }
  | { ok: false; validationIssues: LearningOutputIssue[] };

/**
 * Parses the agent reply, validates it against the bundle contract and
 * drops candidates matching rejected or repeated ideas.
 *
 * @param replyText - Agent final message text.
 * @param bundle - Bundle the reply answers.
 * @returns Accepted and skipped candidates, or validation issues.
 */
function selectAcceptedCandidates(
  replyText: string,
  bundle: LearningBundle,
): AcceptedCandidatesResult {
  const validation = parseLearningOutputText(replyText, bundle);
  if (!validation.ok) {
    return { ok: false, validationIssues: validation.issues };
  }
  const { accepted, skipped } = filterProposedChanges(
    validation.value.proposals,
    bundle.rejectedProposals,
  );
  return { ok: true, accepted, skipped };
}

/**
 * Builds one draft proposal row from a validated candidate.
 *
 * @param formatId - Format the proposal changes.
 * @param candidate - Validated candidate to store.
 * @param proposalId - New proposal id.
 * @param createdAt - Proposal timestamp (ISO 8601).
 * @returns The row to insert.
 */
function buildProposalRow(
  formatId: string,
  candidate: LearningProposalCandidate,
  proposalId: string,
  createdAt: string,
): ProposalRow {
  return {
    id: proposalId,
    formatId,
    kind: candidate.kind,
    title: candidate.title,
    change: structuredClone(candidate.change),
    evidenceEventIds: [...candidate.evidenceEventIds],
    state: 'draft',
    decidedBy: null,
    decidedNote: null,
    formatVersionId: null,
    createdAt,
  };
}

/**
 * Writes every accepted candidate as a proposal row and records an issue
 * event for each engine-issue candidate. Storing the engine-issue row
 * cites its evidence events so they stop being open and a later pass does
 * not re-record the same issue event.
 *
 * @param options - Stores, clock, id factory and format id.
 * @param accepted - Accepted candidates in agent order.
 * @returns Stored proposal rows and recorded issue event inputs.
 */
async function writeAcceptedProposals(
  options: RunLearningOptions,
  accepted: readonly LearningProposalCandidate[],
): Promise<{ proposals: ProposalRow[]; issueEvents: LearningIssueEventInput[] }> {
  const createdAt = (options.now ?? ((): Date => new Date()))().toISOString();
  const idFactory = options.idFactory ?? randomUUID;
  const proposals: ProposalRow[] = [];
  const issueEvents: LearningIssueEventInput[] = [];
  for (const candidate of accepted) {
    const row = buildProposalRow(options.formatId, candidate, idFactory(), createdAt);
    const stored = await options.proposalStore.insert(row);
    proposals.push(stored);
    if (candidate.kind === 'engine-issue') {
      const issueInput = engineIssueEventInput(candidate, options.formatId);
      await options.issueEventRecorder.record(issueInput);
      issueEvents.push(structuredClone(issueInput));
    }
  }
  return { proposals, issueEvents };
}

/**
 * Runs one learning pass over a format's open feedback events: builds
 * the deterministic bundle, runs the learning agent, validates its JSON
 * reply and writes the accepted proposals (and engine issue events).
 * Invalid output, an aborted signal or no open events writes nothing;
 * a candidate matching a rejected proposal is skipped and reported.
 *
 * @param options - Format knowledge, feedback events, proposals, agent,
 *   stores, clock, id factory and cancellation.
 * @returns Done with what was written and skipped, invalid with every
 *   output issue, or aborted.
 */
export async function runLearningPass(options: RunLearningOptions): Promise<LearningRunResult> {
  if (signalAborted(options.signal)) {
    return { status: 'aborted' };
  }
  const bundle = buildBundleForOptions(options);
  if (bundle.openEvents.length === 0) {
    return {
      status: 'done',
      formatId: options.formatId,
      openEventIds: [],
      proposals: [],
      issueEvents: [],
      skipped: [],
    };
  }
  const signal = options.signal ?? new AbortController().signal;
  const replyText = await options.agent.run(bundle, signal);
  if (signalAborted(options.signal)) {
    return { status: 'aborted' };
  }
  const selected = selectAcceptedCandidates(replyText, bundle);
  if (!selected.ok) {
    return { status: 'invalid', validationIssues: selected.validationIssues };
  }
  if (signalAborted(options.signal)) {
    return { status: 'aborted' };
  }
  const { proposals, issueEvents } = await writeAcceptedProposals(options, selected.accepted);
  return {
    status: 'done',
    formatId: options.formatId,
    openEventIds: bundle.openEventIds,
    proposals,
    issueEvents,
    skipped: selected.skipped,
  };
}
