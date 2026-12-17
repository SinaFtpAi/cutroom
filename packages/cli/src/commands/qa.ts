import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { CutwrightError, FileLocks, finding } from '@cutwright/core';
import { EXPORT_QA_MEMORY_MB, checkExportQa } from '@cutwright/qa';
import type { ExportQaResult, ExportQaTarget } from '@cutwright/qa';

import type { CommandContext, CommandOutcome } from '../render.js';
import { resolveFinalGeneration } from '../render.js';
import { locateEditTarget, loadEditWithSegments } from './lint.js';
import { resolveNamedPreset } from './preset.js';

/** Finding code for a path or rendered final that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';

/**
 * Runs `cutwright qa [path]`: export QA over an edit's published final
 * (using the preset's size, rate and loudness target), or over a
 * rendered video file passed directly with the default delivery
 * profile. The machine-wide heavy lock is held for the decode scans
 * (constitution C9), and failed checks return their `CR-E7xxx`
 * findings while the measured report stays in the command result.
 *
 * @param args - Optional edit folder, edit.yaml or video file path.
 * @param context - Run context.
 * @returns The report, failures and human summary, or the finding
 *   that stopped the command.
 */
export async function qaCommand(
  args: { path?: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'qa';
  const targetPath = resolve(context.cwd, args.path ?? '.');
  if (!existsSync(targetPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `QA path ${targetPath} does not exist.`,
          hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  let isFile = false;
  try {
    isFile = statSync(targetPath).isFile();
  } catch {
    isFile = false;
  }
  let videoPath: string;
  let targetOverrides: Partial<ExportQaTarget> = {};
  if (isFile && basename(targetPath) !== 'edit.yaml') {
    videoPath = targetPath;
  } else {
    const located = locateEditTarget(targetPath, 'run QA on');
    if (!located.ok) {
      return { command, findings: located.findings };
    }
    const { editDir } = located;
    const loadedEdit = loadEditWithSegments(join(editDir, 'edit.yaml'), context.env);
    if (!loadedEdit.ok) {
      return { command, findings: loadedEdit.findings };
    }
    const { edit } = loadedEdit;
    const resolution = resolveNamedPreset(edit.preset, {
      startDir: editDir,
      cwd: context.cwd,
      repoRoot: context.repoRoot,
      env: context.env,
      ...(context.workspaceDir !== undefined ? { workspaceDir: context.workspaceDir } : {}),
      ...(edit.overrides !== undefined ? { overrides: edit.overrides } : {}),
    });
    if (!resolution.ok) {
      return { command, findings: resolution.findings };
    }
    const preset = resolution.resolved.value;
    targetOverrides = {
      width: preset.format?.width ?? 1080,
      height: preset.format?.height ?? 1920,
      fps: preset.format?.fps ?? 30,
      loudness: preset.sound?.master?.lufs ?? -14,
    };
    const generation = await resolveFinalGeneration(editDir);
    videoPath = generation.finalPath;
    if (!existsSync(videoPath)) {
      return {
        command,
        findings: [
          finding(PATH_NOT_FOUND_CODE, {
            message: `No rendered final found at ${videoPath}.`,
            hint: `Run cutwright run ${editDir} first so a rendered final exists.`,
            location: { file: videoPath },
            data: { path: videoPath },
          }),
        ],
      };
    }
  }

  // Export QA decodes the final for head/tail and loudness scans, so it
  // holds the machine-wide heavy lock even outside the executor (C9).
  let heavyHandle: Awaited<ReturnType<FileLocks['acquireHeavy']>> | undefined;
  try {
    heavyHandle = await new FileLocks().acquireHeavy(
      context.signal ?? new AbortController().signal,
    );
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  try {
    const result = await checkExportQa(videoPath, targetOverrides, {
      memoryMb: EXPORT_QA_MEMORY_MB,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    return reportOutcome(result);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  } finally {
    await heavyHandle.release().catch(() => undefined);
  }
}

/**
 * Builds the CLI outcome from one finished QA result: the report is
 * the envelope result, failed checks are the E7xxx findings, and
 * human mode shows the compact pass or fail summary.
 *
 * @param result - Finished export QA result.
 * @returns The command outcome.
 */
function reportOutcome(result: ExportQaResult): CommandOutcome {
  const { report, findings } = result;
  const failedLines = report.checks
    .filter((check) => !check.ok)
    .map((check) => `  ${check.name}: ${check.detail}`);
  const humanLines = [
    `${report.ok ? 'PASS' : 'FAIL'}: ${report.file}`,
    ...failedLines,
    ...(report.ok ? [`  ${String(report.checks.length)} checks passed`] : []),
  ];
  return {
    command: 'qa',
    result: report,
    findings,
    humanLines,
  };
}
