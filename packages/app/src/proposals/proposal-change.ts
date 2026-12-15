import { formatDiffValue } from '../formats/formats.js';

import type { ProposalChangeLine } from './types.js';

/**
 * Change display rules of the Proposals page (task P13.09): a unified
 * diff split into lines, or the structured change keys sorted with their
 * values rendered through the formats page's one value formatter.
 */

/**
 * The display lines of a proposal change: a unified diff string split by
 * line, or the structured keys sorted with their values rendered through
 * the formats page's one value formatter.
 *
 * @param change - The proposal change record.
 * @returns The lines to show.
 */
export function proposalChangeLines(change: Record<string, unknown>): ProposalChangeLine[] {
  const diff = change.diff;
  if (typeof diff === 'string') {
    return diff
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => ({ kind: 'diff', text: line }));
  }
  return Object.keys(change)
    .sort()
    .map((key) => ({ kind: 'value', key, text: formatDiffValue(change[key]) }));
}
