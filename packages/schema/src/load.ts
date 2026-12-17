import { z } from 'zod';

import { normalizeLoadOptions, parseYamlText, sortFindings } from './load-yaml.js';
import { findingsForIssue, sourceLocations } from './load-validation.js';
import type { LoadYamlOptions, LoadYamlResult } from './load-types.js';

export { loadYaml, stringifyYamlValue } from './load-yaml.js';
export type {
  LoadFinding,
  LoadFindingLocation,
  LoadFindingSeverity,
  LoadYamlOptions,
  LoadYamlParseResult,
  LoadYamlResult,
  YamlSourceLocation,
} from './load-types.js';

/**
 * Loads a YAML document, expands allowed environment references,
 * validates the result with the given schema and reports every problem
 * as a finding with its file, line, column and key path. User mistakes
 * never throw; they come back in the findings, sorted by line, then
 * column, then key path, then code. Environment values are never
 * copied into a finding.
 *
 * @param text - YAML source text.
 * @param schema - Zod schema the document must satisfy.
 * @param options - File label, environment and allowed key paths.
 * @returns The validated data, or every finding that stopped the load.
 */
export function loadYamlWithSchema<T>(
  text: string,
  schema: z.ZodType<T>,
  options?: LoadYamlOptions,
): LoadYamlResult<T> {
  const normalized = normalizeLoadOptions(options);
  const parsed = parseYamlText(text, normalized);
  if (parsed.hasSyntaxError) {
    return { ok: false, findings: parsed.findings };
  }
  const validation = schema.safeParse(parsed.data);
  const issueFindings = validation.success
    ? []
    : validation.error.issues.flatMap((issue) =>
        findingsForIssue(issue, {
          data: parsed.data,
          schema,
          locations: parsed.locations,
          file: normalized.file,
        }),
      );
  const findings = sortFindings([...parsed.findings, ...issueFindings]);
  if (!validation.success || findings.length > 0) {
    return { ok: false, findings };
  }
  return {
    ok: true,
    data: validation.data,
    findings: [],
    locations: sourceLocations(parsed.locations),
  };
}
