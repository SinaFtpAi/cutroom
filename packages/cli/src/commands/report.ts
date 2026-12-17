import { resolve } from 'node:path';

import { CutwrightError, finding, makeIssueEvent } from '@cutwright/core';
import { ISSUE_REPORT_KINDS, suggest } from '@cutwright/schema';
import type { IssueReportKind } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { resolveIssueStore } from './issues.js';

/** Finding code for an invalid report kind, empty text or bad `--at`. */
const USAGE_FINDING_CODE = 'CR-E8001';

/**
 * Reads a report kind as given, or undefined when it is not one of
 * the kit kinds plus `crash` (`ISSUE_REPORT_KINDS`).
 *
 * @param kindText - Kind text as given on the command line.
 * @returns The typed kind, or undefined.
 */
function parseReportKind(kindText: string): IssueReportKind | undefined {
  return (ISSUE_REPORT_KINDS as readonly string[]).includes(kindText)
    ? (kindText as IssueReportKind)
    : undefined;
}

/**
 * Parses one `--at` value: a whole number is a timeline frame, a
 * fractional number is seconds (recorded under `data.atSeconds`
 * because the event shape carries frames, not seconds).
 *
 * @param atText - `--at` value as given.
 * @returns The frame or the seconds, or undefined when malformed.
 */
function parseAtValue(atText: string): { frame: number } | { seconds: number } | undefined {
  const value = Number(atText);
  if (atText.trim() === '' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Number.isInteger(value) ? { frame: value } : { seconds: value };
}

/**
 * Runs `cutwright report <kind> "<text>" [--edit <path>] [--at <value>]`: appends one issue event (source `agent`) to the workspace issues file. Kinds are the kit kinds plus `crash`.
 *
 * @param args - Report kind, text, and optional edit and time pointers.
 * @param context - Run context.
 * @returns The outcome: the recorded event ids, or the findings.
 */
export async function reportCommand(
  args: { kind: string; text: string; edit?: string; at?: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'report';
  const kind = parseReportKind(args.kind);
  if (kind === undefined) {
    const [firstSuggestion] = suggest(args.kind, [...ISSUE_REPORT_KINDS]);
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Unknown report kind '${args.kind}'.`,
          hint:
            firstSuggestion !== undefined
              ? `Did you mean '${firstSuggestion}'? Use one of: ${ISSUE_REPORT_KINDS.join(', ')}.`
              : `Use one of: ${ISSUE_REPORT_KINDS.join(', ')}.`,
          data: { kind: args.kind, kinds: [...ISSUE_REPORT_KINDS] },
        }),
      ],
    };
  }
  const text = args.text.trim();
  if (text === '') {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: 'Report text must not be empty.',
          hint: 'Pass the report text in quotes, for example: cutwright report slowed "The render took long."',
          data: { kind: args.kind },
        }),
      ],
    };
  }
  const atValue = args.at === undefined ? undefined : parseAtValue(args.at);
  if (args.at !== undefined && atValue === undefined) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `--at must be a frame number or a time in seconds; got '${args.at}'.`,
          hint: 'Pass a whole frame number such as 90, or seconds such as 3.5.',
          data: { at: args.at },
        }),
      ],
    };
  }
  const resolution = resolveIssueStore(context);
  if (!resolution.ok) {
    return { command, findings: resolution.findings };
  }
  const event = makeIssueEvent({
    source: 'agent',
    kind,
    text,
    ...(args.edit === undefined ? {} : { edit: resolve(context.cwd, args.edit) }),
    ...(atValue !== undefined && 'frame' in atValue ? { frame: atValue.frame } : {}),
    data: atValue !== undefined && 'seconds' in atValue ? { atSeconds: atValue.seconds } : {},
  });
  try {
    await resolution.store.append(event);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  return {
    command,
    result: {
      id: event.id,
      fingerprint: event.fingerprint,
      kind: event.kind,
      file: resolution.store.filePath,
    },
    findings: [],
    humanLines: [`Reported ${event.kind}: ${event.text} (${event.fingerprint.slice(0, 12)})`],
  };
}
