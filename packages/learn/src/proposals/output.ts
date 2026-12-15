import { canonicalJson } from '../../../core/src/canonical.js';

import { LEARNING_PROPOSAL_TITLE_MAX, PROPOSAL_KINDS } from './types.js';
import type {
  LearningAgentOutput,
  LearningBundle,
  LearningOutputIssue,
  LearningOutputValidation,
  LearningProposalCandidate,
} from './types.js';

/**
 * Learning agent output schema and final-message parser (P13.05, F-133):
 * the learning agent returns one JSON object with a `proposals` array.
 * The validator collects every issue with its path and enforces the
 * proposal contract: allowed kind, non-blank title, plain JSON change,
 * and non-empty unique evidence event ids that exist in the open bundle.
 */

/** Keys the learning output object may use. */
const OUTPUT_KEYS = new Set(['proposals']);

/** Keys one proposed change may use. */
const PROPOSAL_KEYS = new Set(['kind', 'title', 'change', 'evidenceEventIds']);

/**
 * Narrows an unknown value to a plain JSON object.
 *
 * @param value - Candidate value.
 * @returns True for a non-null non-array object.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Appends one validation issue.
 *
 * @param issues - Issue list being built.
 * @param path - Path of the offending value.
 * @param message - One sentence on what is wrong.
 */
function addIssue(issues: LearningOutputIssue[], path: string, message: string): void {
  issues.push({ path, message });
}

/**
 * Validates the evidence id array of one proposal: non-empty, unique
 * non-blank strings naming open events in the bundle.
 *
 * @param raw - Candidate evidence id array.
 * @param path - Path of the evidence array.
 * @param openEventIds - Ids of the open events in the bundle.
 * @param issues - Issue list being built.
 * @returns The validated ids, or undefined when any issue was added.
 */
function validateEvidenceEventIds(
  raw: unknown,
  path: string,
  openEventIds: ReadonlySet<string>,
  issues: LearningOutputIssue[],
): string[] | undefined {
  if (!Array.isArray(raw)) {
    addIssue(issues, path, 'evidenceEventIds must be an array of open feedback event ids.');
    return undefined;
  }
  if (raw.length === 0) {
    addIssue(issues, path, 'A proposal must cite at least one open feedback event id.');
    return undefined;
  }
  const before = issues.length;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const [index, value] of raw.entries()) {
    const itemPath = `${path}[${String(index)}]`;
    if (typeof value !== 'string' || value.trim() === '') {
      addIssue(issues, itemPath, 'Each evidence event id must be a non-blank string.');
      continue;
    }
    if (seen.has(value)) {
      addIssue(issues, itemPath, `Evidence event id '${value}' is repeated.`);
      continue;
    }
    seen.add(value);
    if (!openEventIds.has(value)) {
      addIssue(
        issues,
        itemPath,
        `Evidence event id '${value}' is not an open feedback event in this bundle.`,
      );
      continue;
    }
    ids.push(value);
  }
  return issues.length === before ? ids : undefined;
}

/**
 * Validates the structured change of one proposal: a non-empty plain
 * JSON object, either a structured change or `{diff}` for text.
 *
 * @param raw - Candidate change value.
 * @param path - Path of the change.
 * @param issues - Issue list being built.
 * @returns A copy of the change when valid, otherwise undefined.
 */
function validateChange(
  raw: unknown,
  path: string,
  issues: LearningOutputIssue[],
): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) {
    addIssue(issues, path, 'change must be a plain JSON object.');
    return undefined;
  }
  if (Object.keys(raw).length === 0) {
    addIssue(issues, path, 'change must not be empty; carry the proposed change.');
    return undefined;
  }
  try {
    canonicalJson(raw);
  } catch {
    addIssue(issues, path, 'change must be plain JSON data.');
    return undefined;
  }
  return structuredClone(raw);
}

/**
 * Validates one proposed change object, collecting every issue in
 * sorted-key order so a malformed reply is fixed in one pass.
 *
 * @param value - Candidate proposal value.
 * @param path - Path of the proposal.
 * @param openEventIds - Ids of the open events in the bundle.
 * @param issues - Issue list being built.
 * @returns The validated candidate, or undefined when any issue was added.
 */
function validateProposal(
  value: unknown,
  path: string,
  openEventIds: ReadonlySet<string>,
  issues: LearningOutputIssue[],
): LearningProposalCandidate | undefined {
  if (!isPlainRecord(value)) {
    addIssue(issues, path, 'The proposal must be a JSON object.');
    return undefined;
  }
  const before = issues.length;
  for (const key of Object.keys(value).sort()) {
    if (!PROPOSAL_KEYS.has(key)) {
      addIssue(issues, `${path}.${key}`, `Unknown key '${key}' in the proposal.`);
    }
  }
  const kind = value.kind;
  if (typeof kind !== 'string' || !(PROPOSAL_KINDS as readonly string[]).includes(kind)) {
    addIssue(issues, `${path}.kind`, `kind must be one of: ${PROPOSAL_KINDS.join(', ')}.`);
  }
  const rawTitle = value.title;
  if (typeof rawTitle !== 'string' || rawTitle.trim() === '') {
    addIssue(issues, `${path}.title`, 'title must not be blank.');
  } else if (rawTitle.trim().length > LEARNING_PROPOSAL_TITLE_MAX) {
    addIssue(
      issues,
      `${path}.title`,
      `title must be at most ${String(LEARNING_PROPOSAL_TITLE_MAX)} characters.`,
    );
  }
  const change = validateChange(value.change, `${path}.change`, issues);
  const evidenceEventIds = validateEvidenceEventIds(
    value.evidenceEventIds,
    `${path}.evidenceEventIds`,
    openEventIds,
    issues,
  );
  if (
    issues.length !== before ||
    typeof kind !== 'string' ||
    typeof rawTitle !== 'string' ||
    change === undefined ||
    evidenceEventIds === undefined
  ) {
    return undefined;
  }
  return {
    kind: kind as LearningProposalCandidate['kind'],
    title: rawTitle.trim(),
    change,
    evidenceEventIds,
  };
}

/**
 * Validates one parsed learning output against the bundle contract:
 * one object with a `proposals` array, every proposal of an allowed
 * kind with a title, a plain JSON change and open evidence ids.
 *
 * @param value - Parsed JSON value to validate.
 * @param bundle - Bundle the output answers.
 * @returns The validated output or every issue with its path.
 */
export function validateLearningOutput(
  value: unknown,
  bundle: LearningBundle,
): LearningOutputValidation {
  if (!isPlainRecord(value)) {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The learning output must be a JSON object.' }],
    };
  }
  const issues: LearningOutputIssue[] = [];
  for (const key of Object.keys(value).sort()) {
    if (!OUTPUT_KEYS.has(key)) {
      addIssue(issues, key, `Unknown key '${key}' in the learning output.`);
    }
  }
  const rawProposals = value.proposals;
  if (!Array.isArray(rawProposals)) {
    addIssue(issues, 'proposals', 'proposals must be an array.');
    return { ok: false, issues };
  }
  const openEventIds = new Set(bundle.openEventIds);
  const proposals: LearningProposalCandidate[] = [];
  for (const [index, proposalValue] of rawProposals.entries()) {
    const proposal = validateProposal(
      proposalValue,
      `proposals[${String(index)}]`,
      openEventIds,
      issues,
    );
    if (proposal !== undefined) {
      proposals.push(proposal);
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  const output: LearningAgentOutput = { proposals };
  return { ok: true, value: output };
}

/**
 * Extracts candidate JSON text from a learning final message: bare
 * JSON, else the first fenced JSON block, else the span from first `{`
 * to last `}`.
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
 * Parses and validates the learning agent's final message. Non-JSON,
 * malformed JSON and schema violations return issues instead of
 * throwing, so the pass writes nothing and reports every problem.
 *
 * @param text - The learning agent's final message.
 * @param bundle - Bundle the output answers.
 * @returns The validated output or every parsing and schema issue.
 */
export function parseLearningOutputText(
  text: string,
  bundle: LearningBundle,
): LearningOutputValidation {
  const jsonText = extractJsonText(text);
  if (jsonText === undefined) {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The learning final message is not valid JSON.' }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    return {
      ok: false,
      issues: [{ path: '$', message: 'The learning final message is not valid JSON.' }],
    };
  }
  return validateLearningOutput(parsed, bundle);
}
