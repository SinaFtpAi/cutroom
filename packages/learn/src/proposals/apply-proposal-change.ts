import type { DecisionProposalRow, ProposalFormatSnapshot } from './decision-types.js';
import { parseProposalChange } from './parse-proposal-change.js';
import type { ParsedProposalChange } from './parse-proposal-change.js';
import { appendRule } from './playbook-edit.js';
import { setPresetPath } from './preset-path.js';

/**
 * Clones the current format snapshot so applying a change never mutates
 * the version the proposal was evaluated against.
 *
 * @param current - Current format snapshot.
 * @returns A deep copy with station names copied too.
 */
function cloneSnapshot(current: ProposalFormatSnapshot): ProposalFormatSnapshot {
  return {
    preset: structuredClone(current.preset),
    playbook: current.playbook,
    rubric: current.rubric,
    stations: [...current.stations],
  };
}

/**
 * Applies one parsed change to a fresh copy of the format snapshot.
 *
 * @param current - Current format snapshot.
 * @param proposalId - Proposal named in path refusals.
 * @param parsed - Parsed change action.
 * @returns The next format snapshot.
 */
export function applyParsedProposalChange(
  current: ProposalFormatSnapshot,
  proposalId: string,
  parsed: ParsedProposalChange,
): ProposalFormatSnapshot {
  const next = cloneSnapshot(current);
  switch (parsed.kind) {
    case 'preset-replace':
      next.preset = structuredClone(parsed.preset);
      break;
    case 'preset-path':
      setPresetPath(next.preset, parsed.path, parsed.value, proposalId);
      break;
    case 'playbook-replace':
      next.playbook = parsed.playbook;
      break;
    case 'rubric-replace':
      next.rubric = parsed.rubric;
      break;
    case 'rule-append':
      if (parsed.target === 'playbook') {
        next.playbook = appendRule(next.playbook, parsed.station, parsed.rule);
      } else {
        next.rubric = appendRule(next.rubric, parsed.station, parsed.rule);
      }
      break;
    case 'no-format-change':
      break;
  }
  return next;
}

/**
 * Validates and applies a proposal change to a cloned format version
 * without mutating the current one.
 *
 * @param current - Current format snapshot.
 * @param proposal - Proposal carrying the change.
 * @returns The next format snapshot.
 * @throws {LearningError} CR-E9505 for malformed, skill or cross-kind changes.
 */
export function applyProposalChange(
  current: ProposalFormatSnapshot,
  proposal: DecisionProposalRow,
): ProposalFormatSnapshot {
  return applyParsedProposalChange(current, proposal.id, parseProposalChange(proposal));
}
