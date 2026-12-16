import { ApiError, CLIENT_FAILURE_CODE } from '../api/client.js';
import { displayFindings } from '../api/findings.js';
import type { DisplayFinding } from '../api/findings.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage, MessageKey } from '../i18n/messages.js';

/**
 * How findings are shown on every page (task P10.02, extracted from
 * the P10.01 shell so the inbox, project, edit and upload pages show
 * failures the same way): code, message and hint in an alert region,
 * never a stack trace.
 */

/**
 * Shows findings the way a user may see them: code, message and hint,
 * in an alert region. Nothing else about a finding is rendered.
 *
 * @param props - The findings to show.
 * @returns The alert list, or nothing when there are none.
 */
export function FindingList(props: {
  findings: readonly DisplayFinding[];
  id?: string | undefined;
}) {
  if (props.findings.length === 0) {
    return null;
  }
  return (
    <div role="alert" data-testid="findings" id={props.id}>
      {props.findings.map((finding) => (
        <p key={`${finding.code}-${finding.message}`}>
          <strong>{finding.code}:</strong> {finding.message} {finding.hint}
        </p>
      ))}
    </div>
  );
}

/**
 * The display findings for one caught failure. An {@link ApiError}
 * keeps its findings, re-localised into the current language; any
 * other throwable becomes one localised finding whose message and
 * hint are the distinct catalogue pair the caller names. No failure
 * is swallowed by this helper, and no stack text reaches the screen.
 *
 * @param caught - The caught value.
 * @param language - The language to show.
 * @param messageKey - Fallback message key for a non-API failure.
 * @param hintKey - Fallback hint key for a non-API failure.
 * @returns Display findings for the alert region.
 */
export function displayFindingsForError(
  caught: unknown,
  language: AppLanguage,
  messageKey: MessageKey,
  hintKey: MessageKey,
): DisplayFinding[] {
  if (caught instanceof ApiError) {
    return displayFindings(caught.findings, language);
  }
  return [
    {
      code: CLIENT_FAILURE_CODE,
      message: translate(language, messageKey),
      hint: translate(language, hintKey),
    },
  ];
}
