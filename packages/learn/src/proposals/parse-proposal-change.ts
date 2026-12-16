import { hasOwnProperty, isPlainRecord, nonBlankString } from './change-values.js';
import { PROPOSAL_DECISION_INVALID_CODE, decisionError } from './decision-errors.js';
import type { DecisionProposalRow } from './decision-types.js';

/** Keys that mutate format content and are valid only for their own proposal kind. */
const FORMAT_CHANGE_KEYS = [
  'preset',
  'playbook',
  'rubric',
  'path',
  'value',
  'station',
  'rule',
  'skill',
];

/** One validated proposal change, ready to apply to a format snapshot. */
export type ParsedProposalChange =
  | { kind: 'preset-replace'; preset: Record<string, unknown> }
  | { kind: 'preset-path'; path: string; value: unknown }
  | { kind: 'playbook-replace'; playbook: string }
  | { kind: 'rubric-replace'; rubric: string }
  | {
      kind: 'rule-append';
      target: 'playbook' | 'rubric';
      station: string | undefined;
      rule: string;
    }
  | { kind: 'no-format-change' };

/**
 * Refuses keys outside the allowed set for one proposal kind so a change
 * cannot smuggle another kind's field into the wrong review path.
 *
 * @param change - Proposal change record.
 * @param allowed - Keys this change shape may carry.
 * @param proposalId - Proposal named in the refusal.
 * @param kind - Proposal kind named in the message.
 * @param shape - Human description of the allowed shape.
 */
function assertAllowedKeys(
  change: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  proposalId: string,
  kind: string,
  shape: string,
): void {
  const disallowed = Object.keys(change).filter((key) => !allowed.includes(key));
  if (disallowed.length > 0) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" ${kind} change has disallowed key(s): ${disallowed.join(', ')}.`,
      `Use only ${shape} in change.`,
    );
  }
}

/**
 * Reads the optional station field of a rule change, refusing a present
 * but blank or non-string value.
 *
 * @param change - Proposal change record.
 * @param proposalId - Proposal named in the refusal.
 * @returns The trimmed station name, or undefined when the key is absent.
 */
function stationValue(
  change: Readonly<Record<string, unknown>>,
  proposalId: string,
): string | undefined {
  if (!hasOwnProperty(change, 'station')) {
    return undefined;
  }
  const station = nonBlankString(change.station);
  if (station === undefined) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" change.station must be a non-blank station name.`,
      'Remove change.station for a global rule, or name one station such as captions.',
    );
  }
  return station;
}

/**
 * Parses a preset proposal change: either a whole preset replacement or
 * a safe dotted path and value.
 *
 * @param change - Proposal change record.
 * @param proposalId - Proposal named in refusals.
 * @returns The parsed preset change.
 */
function parsePresetChange(
  change: Readonly<Record<string, unknown>>,
  proposalId: string,
): ParsedProposalChange {
  if (hasOwnProperty(change, 'preset')) {
    assertAllowedKeys(change, ['preset'], proposalId, 'preset', 'change.preset');
    if (!isPlainRecord(change.preset)) {
      throw decisionError(
        PROPOSAL_DECISION_INVALID_CODE,
        `Proposal "${proposalId}" preset change needs change.preset to be an object.`,
        'Set change.preset to a full preset object, or use change.path and change.value.',
      );
    }
    return { kind: 'preset-replace', preset: structuredClone(change.preset) };
  }
  assertAllowedKeys(
    change,
    ['path', 'value'],
    proposalId,
    'preset',
    'change.path and change.value',
  );
  const path = nonBlankString(change.path);
  if (path === undefined || !hasOwnProperty(change, 'value')) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" preset change needs a non-empty path and a value.`,
      'Set change.path to a dotted preset key and change.value to the new value.',
    );
  }
  return { kind: 'preset-path', path, value: change.value };
}

/**
 * Parses a playbook proposal change: either replacement text or a rule
 * appended under an optional exact station heading.
 *
 * @param change - Proposal change record.
 * @param proposalId - Proposal named in refusals.
 * @returns The parsed playbook change.
 */
function parsePlaybookChange(
  change: Readonly<Record<string, unknown>>,
  proposalId: string,
): ParsedProposalChange {
  if (hasOwnProperty(change, 'playbook')) {
    assertAllowedKeys(change, ['playbook'], proposalId, 'playbook', 'change.playbook');
    if (typeof change.playbook !== 'string') {
      throw decisionError(
        PROPOSAL_DECISION_INVALID_CODE,
        `Proposal "${proposalId}" playbook change needs change.playbook to be text.`,
        'Set change.playbook to the full playbook text, or use change.rule and optional change.station.',
      );
    }
    return { kind: 'playbook-replace', playbook: change.playbook };
  }
  assertAllowedKeys(
    change,
    ['station', 'rule'],
    proposalId,
    'playbook',
    'change.rule and change.station',
  );
  const rule = nonBlankString(change.rule);
  if (rule === undefined) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" playbook change needs a non-empty rule.`,
      'Set change.rule to the rule text to add to the playbook.',
    );
  }
  return {
    kind: 'rule-append',
    target: 'playbook',
    station: stationValue(change, proposalId),
    rule,
  };
}

/**
 * Parses a judge-rubric proposal change: either replacement text or a
 * rule appended under an optional exact station heading.
 *
 * @param change - Proposal change record.
 * @param proposalId - Proposal named in refusals.
 * @returns The parsed rubric change.
 */
function parseRubricChange(
  change: Readonly<Record<string, unknown>>,
  proposalId: string,
): ParsedProposalChange {
  if (hasOwnProperty(change, 'rubric')) {
    assertAllowedKeys(change, ['rubric'], proposalId, 'judge-rubric', 'change.rubric');
    if (typeof change.rubric !== 'string') {
      throw decisionError(
        PROPOSAL_DECISION_INVALID_CODE,
        `Proposal "${proposalId}" judge-rubric change needs change.rubric to be text.`,
        'Set change.rubric to the full rubric text, or use change.rule and optional change.station.',
      );
    }
    return { kind: 'rubric-replace', rubric: change.rubric };
  }
  assertAllowedKeys(
    change,
    ['station', 'rule'],
    proposalId,
    'judge-rubric',
    'change.rule and change.station',
  );
  const rule = nonBlankString(change.rule);
  if (rule === undefined) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" judge-rubric change needs a non-empty rule.`,
      'Set change.rule to the rubric rule text to add.',
    );
  }
  return { kind: 'rule-append', target: 'rubric', station: stationValue(change, proposalId), rule };
}

/**
 * Refuses a station-skill proposal approval because `format_versions` has
 * no skill field; silently editing the playbook would apply the wrong change.
 *
 * @param proposalId - Proposal named in the refusal.
 * @throws {LearningError} CR-E9505 always, until a station skill store exists.
 */
function refuseSkillChange(proposalId: string): never {
  throw decisionError(
    PROPOSAL_DECISION_INVALID_CODE,
    `Proposal "${proposalId}" is a station skill change, which cannot be stored in a format version.`,
    'Keep this proposal undecided until station skill versions have their own store.',
  );
}

/**
 * Refuses format content keys on proposal kinds that do not change the
 * format snapshot (golden, block-request, engine-issue).
 *
 * @param change - Proposal change record.
 * @param proposalId - Proposal named in the refusal.
 * @param kind - Proposal kind.
 */
function assertNoFormatChange(
  change: Readonly<Record<string, unknown>>,
  proposalId: string,
  kind: string,
): void {
  const disallowed = Object.keys(change).filter((key) => FORMAT_CHANGE_KEYS.includes(key));
  if (disallowed.length > 0) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" ${kind} change must not carry format keys: ${disallowed.join(', ')}.`,
      'Remove preset, playbook, rubric, path, value, station, rule or skill from this proposal change.',
    );
  }
}

/**
 * Validates a proposal change against its kind and returns the closed
 * action to apply; mismatched or extra keys are refused with CR-E9505.
 *
 * @param proposal - Proposal whose change is validated.
 * @returns The parsed change action.
 * @throws {LearningError} CR-E9505 for malformed, skill or cross-kind changes.
 */
export function parseProposalChange(proposal: DecisionProposalRow): ParsedProposalChange {
  const change = proposal.change;
  switch (proposal.kind) {
    case 'preset':
      return parsePresetChange(change, proposal.id);
    case 'playbook':
      return parsePlaybookChange(change, proposal.id);
    case 'judge-rubric':
      return parseRubricChange(change, proposal.id);
    case 'skill':
      return refuseSkillChange(proposal.id);
    case 'golden':
    case 'block-request':
    case 'engine-issue':
      assertNoFormatChange(change, proposal.id, proposal.kind);
      return { kind: 'no-format-change' };
  }
}
