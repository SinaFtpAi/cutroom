import { resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { importFormats } from '@cutwright/server';

import type { CommandContext, CommandOutcome } from '../render.js';
import { versionServiceForCli } from './export.js';

/** Finding code for a malformed command line (frozen exit-code table). */
const USAGE_FINDING_CODE = 'CR-E8001';

/** Arguments of {@link importCommand} as commander parsed them. */
export interface ImportArgs {
  /** `--formats <dir>`: workspace folder or formats folder to read. */
  formats?: string | undefined;
  /** `--dry-run`: report the plan and write nothing. */
  dryRun?: boolean | undefined;
}

/**
 * `cutwright import --formats <dir> [--dry-run]`: reads
 * `formats/<creator>/<kind>/{preset.yaml,playbook.md,rubric.md,
 * golden.yaml,examples/}` and writes creators and format versions
 * (author `import`) into the CLI datastore, through the shared server
 * importer (P11.14). Rerunning over unchanged files writes nothing;
 * a dry run reports the counts it would write. Findings carry the
 * import summary, so one run names every fix at once (C4).
 *
 * @param args - Formats folder and dry-run switch.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The outcome: import counts, or the findings that blocked it.
 */
export async function importCommand(
  args: ImportArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'import';
  const formatsArg = args.formats?.trim() ?? '';
  if (formatsArg === '') {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: 'cutwright import needs --formats <dir>.',
          hint: 'Pass --formats with a workspace folder holding formats/, or the formats folder itself, such as cutwright import --formats demo.',
          data: { option: '--formats' },
        }),
      ],
    };
  }
  const directory = resolve(context.cwd, formatsArg);
  try {
    const summary = await importFormats(versionServiceForCli(context), directory, {
      dryRun: args.dryRun ?? false,
    });
    const blocked = summary.findings.some((item) => item.severity === 'error');
    const warningCount = summary.findings.filter((item) => item.severity === 'warning').length;
    const verb = summary.dryRun ? 'Would import' : 'Imported';
    const humanLines = blocked
      ? []
      : [
          `${verb} ${String(summary.formats.length)} formats from ${directory}: ${String(summary.created)} created, ${String(summary.updated)} updated, ${String(summary.unchanged)} unchanged${warningCount > 0 ? ` (${String(warningCount)} warnings)` : ''}.`,
        ];
    return {
      command,
      result: {
        formatsDir: directory,
        dryRun: summary.dryRun,
        creators: summary.creators,
        created: summary.created,
        updated: summary.updated,
        unchanged: summary.unchanged,
        goldenEntries: summary.goldenEntries,
        exampleFiles: summary.exampleFiles,
        formats: summary.formats.map((format) => ({
          creator: format.creatorSlug,
          kind: format.kind,
          action: format.action,
          ...(format.formatId !== undefined ? { formatId: format.formatId } : {}),
        })),
      },
      findings: summary.findings,
      humanLines,
    };
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding], humanLines: [] };
    }
    throw error;
  }
}
