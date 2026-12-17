import type { Severity } from '../findings.js';

/**
 * One registry entry of {@link FINDINGS}: the severity, short title and
 * default hint every finding with that code starts from. The title
 * becomes the finding message unless the caller overrides it.
 */
export interface FindingRegistryEntry {
  severity: Severity;
  title: string;
  hint: string;
}

/**
 * One documented code range: the numeric part of a code and the work it
 * covers. The `E`, `W` and `I` prefixes share these ranges; the prefix
 * fixes the severity and the digits fix the category.
 */
export interface FindingCodeRange {
  range: string;
  category: string;
}

/**
 * The documented code ranges (architecture section 4 and task P1.03).
 * A range with no registered code yet stays listed here, so a code is
 * never invented outside a documented range.
 */
export const FINDING_CODE_RANGES: readonly FindingCodeRange[] = [
  { range: 'E0xxx', category: 'Internal' },
  { range: 'E1xxx', category: 'Schema and lint' },
  { range: 'E2xxx', category: 'Bridge and processes' },
  { range: 'E3xxx', category: 'Media' },
  { range: 'E4xxx', category: 'Graph, cache and run' },
  { range: 'E5xxx', category: 'Text and captions' },
  { range: 'E6xxx', category: 'Graphics and render' },
  { range: 'E7xxx', category: 'QA' },
  { range: 'E8xxx', category: 'CLI and usage' },
  { range: 'E9xxx', category: 'Machine and doctor' },
];
