import { randomUUID } from 'node:crypto';

import { buildLearningBundle } from './bundle.js';
import { filterProposedChanges } from './matching.js';
import { parseLearningOutputText } from './output.js';
import type {
  LearningIssueEventInput,
  LearningProposalCandidate,
  ProposalRow,
  RunLearningOptions,
  LearningRunResult,
} from './types.js';

/**
 * The learning pass (P13.05, F-133; `plan/factory.md` section 6): build
 * one format's deterministic bundle, ask the learning agent for
 * proposals, validate them, drop candidates matching rejected or
 * already accepted ideas, and write the rest. Engine-issue proposals go
 * to the engine issue loop as issue events (P13.03) instead of proposal
 * rows.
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
 * Runs one learning pass over a format's open feedback events: builds
 * the deterministic bundle, runs the learning agent, validates its JSON
 * reply and writes the accepted proposals (or engine issue events).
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
  const bundle = buildLearningBundle({
    formatId: options.formatId,
    preset: options.preset,
    playbook: options.playbook,
    feedbackEvents: options.feedbackEvents,
    proposals: options.proposals,
  });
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
  const validation = parseLearningOutputText(replyText, bundle);
  if (!validation.ok) {
    return { status: 'invalid', validationIssues: validation.issues };
  }
  const { accepted, skipped } = filterProposedChanges(
    validation.value.proposals,
    bundle.rejectedProposals,
  );
  if (signalAborted(options.signal)) {
    return { status: 'aborted' };
  }
  const now = (options.now ?? ((): Date => new Date()))().toISOString();
  const idFactory = options.idFactory ?? randomUUID;
  const proposals: ProposalRow[] = [];
  const issueEvents: LearningIssueEventInput[] = [];
  for (const candidate of accepted) {
    if (candidate.kind === 'engine-issue') {
      const issueInput = engineIssueEventInput(candidate, options.formatId);
      await options.issueEventRecorder.record(issueInput);
      issueEvents.push(structuredClone(issueInput));
      continue;
    }
    const row: ProposalRow = {
      id: idFactory(),
      formatId: options.formatId,
      kind: candidate.kind,
      title: candidate.title,
      change: structuredClone(candidate.change),
      evidenceEventIds: [...candidate.evidenceEventIds],
      state: 'draft',
      decidedBy: null,
      decidedNote: null,
      formatVersionId: null,
      createdAt: now,
    };
    const stored = await options.proposalStore.insert(row);
    proposals.push(stored);
  }
  return {
    status: 'done',
    formatId: options.formatId,
    openEventIds: bundle.openEventIds,
    proposals,
    issueEvents,
    skipped,
  };
}
