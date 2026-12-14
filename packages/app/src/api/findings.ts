import { z } from 'zod';

/**
 * Findings as they cross the network boundary into the app, and what
 * of them the user sees (task P10.01). The app may import only
 * `@cutroom/schema` among Cutroom packages (`plan/architecture.md`
 * section 2), so the wire shape of a finding is mirrored here with the
 * same fields and code pattern as `FindingSchema` in `@cutroom/core`;
 * the server still owns the registry.
 */

/**
 * Boundary schema for one finding location.
 */
export const ApiFindingLocationSchema = z.strictObject({
  file: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  keyPath: z.string().min(1).optional(),
  frame: z.number().int().nonnegative().optional(),
  seconds: z.number().nonnegative().optional(),
  node: z.string().min(1).optional(),
  selector: z.string().min(1).optional(),
});

/**
 * Boundary schema for one finding as the server sends it.
 */
export const ApiFindingSchema = z.strictObject({
  code: z.string().regex(/^CR-[EWI]\d{4}$/),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string().min(1),
  hint: z.string().min(1),
  location: ApiFindingLocationSchema.optional(),
  docs: z.string().min(1).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

/**
 * One finding as received from the server.
 */
export type ApiFinding = z.infer<typeof ApiFindingSchema>;

/**
 * What the app shows for a finding: its code, message and hint only.
 * Data, locations and any stack-like text never reach the screen
 * (constitution C4: no stack trace reaches a user).
 */
export interface DisplayFinding {
  code: string;
  message: string;
  hint: string;
}

/**
 * The display form of a finding. Picking the three fields explicitly
 * is what keeps server data out of the UI.
 *
 * @param finding - One received finding.
 * @returns Its code, message and hint.
 */
export function toDisplayFinding(finding: ApiFinding): DisplayFinding {
  return { code: finding.code, message: finding.message, hint: finding.hint };
}

/**
 * The display form of every finding, in server order.
 *
 * @param findings - Received findings.
 * @returns Display findings with the same order and length.
 */
export function displayFindings(findings: readonly ApiFinding[]): DisplayFinding[] {
  return findings.map((finding) => toDisplayFinding(finding));
}
