import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import type { CommandContext, CommandOutcome } from '../render.js';
import { ServerIssueRowSchema } from './issues-schemas.js';
import { callIssueServer, issueServerAccess, serverIssueFinding } from './issues-server.js';
import { ISSUE_INVALID_VERDICT_CODE, ISSUE_VERDICTS } from './issues-vocabulary.js';

/**
 * `cutwright issues close` (P13.03): validates one verdict and its
 * required extras, then posts it to the server issue verdict route.
 */

/** Arguments of {@link issuesCloseCommand}. */
export interface IssuesCloseArgs {
  /** Issue id or fingerprint to decide. */
  id: string;
  /** Verdict: fix, wontfix, duplicate, needs-info or fixed. */
  verdict: string;
  /** Verdict reason; required for wontfix. */
  note?: string | undefined;
  /** Primary issue id for a duplicate verdict. */
  duplicateOf?: string | undefined;
  /** Fix commit SHA; required for the fixed decision. */
  fixCommit?: string | undefined;
  /** Regression test path; required for the fixed decision. */
  fixTest?: string | undefined;
  /** `--server <url>` value; close always needs a server. */
  server?: string | undefined;
}

/**
 * Builds one CR-E9808 finding refusing an incomplete close request.
 *
 * @param message - What is wrong with the request.
 * @param hint - Exact fix.
 * @param data - Optional machine-readable detail.
 * @returns The finding.
 */
function closeValidationFinding(
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): Finding {
  return finding(ISSUE_INVALID_VERDICT_CODE, {
    message,
    hint,
    ...(data === undefined ? {} : { data }),
  });
}

/**
 * Checks the verdict-specific required extras before any server call.
 *
 * @param id - Issue id for error context.
 * @param verdict - Trimmed verdict value.
 * @param args - Raw close arguments.
 * @returns The refusal finding, or undefined when the extras are valid.
 */
function validateCloseExtras(
  id: string,
  verdict: string,
  args: IssuesCloseArgs,
): Finding | undefined {
  const note = args.note?.trim() ?? '';
  const duplicateOf = args.duplicateOf?.trim() ?? '';
  const fixCommit = args.fixCommit?.trim() ?? '';
  const fixTest = args.fixTest?.trim() ?? '';
  if (verdict === 'wontfix' && note === '') {
    return closeValidationFinding(
      'A wontfix verdict needs a reason.',
      'Pass --note with why this issue will not be fixed.',
      { issueId: id },
    );
  }
  if (verdict === 'duplicate' && (duplicateOf === '' || duplicateOf === id)) {
    return closeValidationFinding(
      'A duplicate verdict needs a different primary issue.',
      'Pass --duplicate-of <primary issue id>.',
      { issueId: id },
    );
  }
  if (verdict === 'fixed' && (fixCommit === '' || fixTest === '')) {
    return closeValidationFinding(
      'A fixed verdict needs a commit and a regression test path.',
      'Pass --fix-commit <sha> and --fix-test <path>.',
      { issueId: id },
    );
  }
  return undefined;
}

/**
 * Builds the JSON body for one validated close request.
 *
 * @param verdict - Trimmed verdict value.
 * @param args - Raw close arguments.
 * @returns The request body with only the supplied extras.
 */
function closeRequestBody(verdict: string, args: IssuesCloseArgs): Record<string, unknown> {
  const body: Record<string, unknown> = { verdict };
  const note = args.note?.trim() ?? '';
  const duplicateOf = args.duplicateOf?.trim() ?? '';
  const fixCommit = args.fixCommit?.trim() ?? '';
  const fixTest = args.fixTest?.trim() ?? '';
  if (note !== '') {
    body.note = note;
  }
  if (duplicateOf !== '') {
    body.duplicateOf = duplicateOf;
  }
  if (fixCommit !== '') {
    body.fixCommit = fixCommit;
  }
  if (fixTest !== '') {
    body.fixTest = fixTest;
  }
  return body;
}

/**
 * Validates one `issues close` verdict and its required extras before
 * any server request, returning the normalized body or a finding.
 *
 * @param args - Close command arguments.
 * @returns The request body, or the finding refusing it.
 */
function closeVerdictBody(
  args: IssuesCloseArgs,
): { id: string; body: Record<string, unknown> } | { finding: Finding } {
  const id = args.id.trim();
  if (id === '') {
    return {
      finding: closeValidationFinding(
        'No issue id given for the verdict.',
        'Pass the issue id or fingerprint after cutwright issues close.',
      ),
    };
  }
  const verdict = args.verdict.trim();
  const allowed: readonly string[] = [...ISSUE_VERDICTS, 'fixed'];
  if (!allowed.includes(verdict)) {
    return {
      finding: closeValidationFinding(
        `Unknown issue verdict '${verdict}'.`,
        'Use one of fix, wontfix, duplicate, needs-info or fixed.',
      ),
    };
  }
  const invalid = validateCloseExtras(id, verdict, args);
  if (invalid !== undefined) {
    return { finding: invalid };
  }
  return { id, body: closeRequestBody(verdict, args) };
}

/**
 * Runs `cutwright issues close <id> --verdict <verdict>` against the
 * server: records fix, wontfix with reason, duplicate of a primary or
 * needs-info, and requires a commit and regression test for fixed.
 *
 * @param args - Issue id, verdict and required extras.
 * @param context - Run context with server URL and token.
 * @returns The outcome: the updated issue, or findings.
 */
export async function issuesCloseCommand(
  args: IssuesCloseArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'issues close';
  const accessResult = issueServerAccess(args.server, context, command);
  if (!accessResult.ok) {
    return { command, findings: accessResult.findings };
  }
  const validated = closeVerdictBody(args);
  if ('finding' in validated) {
    return { command, findings: [validated.finding] };
  }
  const path = `/api/issues/${encodeURIComponent(validated.id)}/verdict`;
  const answer = await callIssueServer(
    accessResult.access,
    context,
    command,
    path,
    'POST',
    validated.body,
  );
  if (answer.findings.length > 0) {
    return { command, findings: answer.findings };
  }
  const parsedIssue = ServerIssueRowSchema.safeParse(answer.result);
  if (!parsedIssue.success) {
    return {
      command,
      findings: [
        serverIssueFinding(
          'The server verdict answer carried no updated issue.',
          'Check the server version matches this CLI, then run the verdict again.',
        ),
      ],
    };
  }
  return {
    command,
    result: { issue: parsedIssue.data },
    findings: [],
    humanLines: [`${parsedIssue.data.id}  ${parsedIssue.data.state}  ${parsedIssue.data.title}`],
  };
}
