import type { FindingRegistryEntry } from './types.js';

import { FINDINGS_PART_1 } from './registry-part1.js';
import { FINDINGS_PART_2 } from './registry-part2.js';
import { FINDINGS_PART_3 } from './registry-part3.js';

/**
 * The finding-code registry: every code Cutwright can raise, with its
 * severity, title and default hint. P1.03 registers the codes already
 * named in `plan/architecture.md` section 4 and `plan/tasks/P1.md`,
 * plus `CR-E0002` for the unknown-code error `finding()` itself raises.
 * Later tasks register their own codes here when they start raising
 * them; `scripts/gen-findings-docs.mjs` turns this table into the
 * pages under `docs/findings/`, and a core test fails if a code used in
 * package sources is missing here or from those pages.
 */
export const FINDINGS: Record<string, FindingRegistryEntry> = {
  ...FINDINGS_PART_1,
  ...FINDINGS_PART_2,
  ...FINDINGS_PART_3,
};

export type { FindingCodeRange, FindingRegistryEntry } from './types.js';
export { FINDING_CODE_RANGES } from './types.js';
