import { z } from 'zod';

import { translate } from '../i18n/messages.js';
import type { AppLanguage, MessageKey } from '../i18n/messages.js';

/**
 * Findings as they cross the network boundary into the app, and what
 * of them the user sees (task P10.01). The app may import only
 * `@cutwright/schema` among Cutwright packages (`plan/architecture.md`
 * section 2), so the wire shape of a finding is mirrored here with the
 * same fields and code pattern as `FindingSchema` in `@cutwright/core`;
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
 * Finding code for a failure the app client synthesises itself (the
 * network could not be reached, or the reply was not an envelope).
 * This is the one definition: the client, the shell and the tests all
 * use it. `CR-E97xx` is the range reserved for P10 app-side checks in
 * the finding registry (`packages/core/src/findings/registry.ts`);
 * the `CR-E95xx` range belongs to the P9 server API.
 */
export const CLIENT_FAILURE_CODE = 'CR-E9701' as const;

/**
 * The kinds of failure the client can synthesise locally. Each kind
 * names one message and one hint in the catalogues, so a Persian user
 * never sees the client's English fallback text.
 */
export type ClientFailureKind =
  'network' | 'unreadable' | 'malformed' | 'noResult' | 'invalidTheme' | 'requestFailed';

/**
 * The catalogue keys for each client-synthesised failure kind: a
 * distinct message and hint per kind, never the same string twice.
 */
export const CLIENT_FAILURE_KEYS: Record<
  ClientFailureKind,
  { message: MessageKey; hint: MessageKey }
> = {
  network: { message: 'error.network.message', hint: 'error.network.hint' },
  unreadable: { message: 'error.unreadable.message', hint: 'error.unreadable.hint' },
  malformed: { message: 'error.malformed.message', hint: 'error.malformed.hint' },
  noResult: { message: 'error.noResult.message', hint: 'error.noResult.hint' },
  invalidTheme: { message: 'error.invalidTheme.message', hint: 'error.invalidTheme.hint' },
  requestFailed: { message: 'error.requestFailed.message', hint: 'error.requestFailed.hint' },
};

/**
 * Whether a runtime value names a client failure kind. The value
 * arrives in finding `data`, so it is checked instead of trusted.
 *
 * @param value - The value to check.
 * @returns True when `value` is a {@link ClientFailureKind}.
 */
function isClientFailureKind(value: unknown): value is ClientFailureKind {
  return typeof value === 'string' && value in CLIENT_FAILURE_KEYS;
}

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
 * The display form of a finding in one language. Picking the three
 * fields explicitly is what keeps server data out of the UI. A
 * client-synthesised finding (code {@link CLIENT_FAILURE_CODE} with a
 * checked `failureKind` in its data) is re-localised from the
 * catalogues, so the language at display time wins over the language
 * the client had when it synthesised the text; every other finding
 * keeps the server's own message and hint.
 *
 * @param finding - One received finding.
 * @param language - The language to show, default English.
 * @returns Its code, message and hint.
 */
export function toDisplayFinding(
  finding: ApiFinding,
  language: AppLanguage = 'en',
): DisplayFinding {
  if (finding.code === CLIENT_FAILURE_CODE && isClientFailureKind(finding.data?.failureKind)) {
    const keys = CLIENT_FAILURE_KEYS[finding.data.failureKind];
    return {
      code: finding.code,
      message: translate(language, keys.message),
      hint: translate(language, keys.hint),
    };
  }
  return { code: finding.code, message: finding.message, hint: finding.hint };
}

/**
 * The display form of every finding, in server order.
 *
 * @param findings - Received findings.
 * @param language - The language to show, default English.
 * @returns Display findings with the same order and length.
 */
export function displayFindings(
  findings: readonly ApiFinding[],
  language: AppLanguage = 'en',
): DisplayFinding[] {
  return findings.map((finding) => toDisplayFinding(finding, language));
}
