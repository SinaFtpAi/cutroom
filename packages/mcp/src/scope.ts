import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { STATION_NAMES, StationNameSchema } from '@cutroom/schema';
import type { StationName } from '@cutroom/schema';

/** Finding code for a tool path outside the edit the server was scoped to. */
export const PATH_OUTSIDE_EDIT_CODE = 'CR-E8101';
/** Finding code for a spec write outside a station's allowed files. */
export const WRITE_OUTSIDE_STATION_CODE = 'CR-E8102';
/** Finding code for a mutating tool call without `confirm: true`. */
export const CONFIRM_REQUIRED_CODE = 'CR-E8103';

/**
 * The files a station may change (`plan/architecture.md` section 14):
 * the edit, its script, the picks and segments the agent edits, and the
 * caption overrides that live inside `edit.yaml`. Everything else an
 * agent writes (renders, cache, stills) is generated output, so it stays
 * outside this list on purpose.
 */
export const STATION_WRITABLE_FILES: readonly string[] = [
  'edit.yaml',
  'script.yaml',
  'edit/choices.json',
  'edit/segments.yaml',
];

/**
 * The edit boundary one MCP server works inside: the edit folder a
 * `--edit` flag named, plus the station whose files a mutating tool may
 * change. An empty scope accepts every path (the unscoped server the CLI
 * starts when neither flag is given).
 */
export interface EditScope {
  /** Absolute edit folder every tool path must stay inside, when scoped. */
  editDir?: string;
  /** Station whose allowed files bound every spec write, when scoped. */
  station?: StationName;
}

/**
 * Parses the `--scope` flag into a station name. The station vocabulary
 * is the frozen schema list, so an unknown value is a usage error at the
 * boundary rather than a server that silently accepts everything.
 *
 * @param value - Raw `--scope` value, when the user passed one.
 * @returns The station name, or undefined when no value was given.
 * @throws CutroomError with `CR-E8001` when the value is not a station.
 */
export function parseStationScope(value: string): StationName {
  const parsed = StationNameSchema.safeParse(value);
  if (!parsed.success) {
    throw new CutroomError(
      finding('CR-E8001', {
        message: `Unknown station '${value}' in --scope.`,
        hint: `Pass one of: ${STATION_NAMES.join(', ')}.`,
        data: { scope: value },
      }),
    );
  }
  return parsed.data;
}

/**
 * Resolves one tool path argument against the caller's folder and refuses
 * it when it escapes the scoped edit. The check compares resolved real
 * paths with a separator guard, so `../` and a sibling folder whose name
 * merely starts with the edit name both fail.
 *
 * @param scope - The server's edit boundary.
 * @param candidate - Path as the tool call gave it.
 * @param cwd - Folder relative paths resolve against.
 * @returns The absolute path, unchanged by the guard.
 * @throws CutroomError with `CR-E8101` when the path leaves the edit.
 */
export function resolveScopedPath(scope: EditScope, candidate: string, cwd: string): string {
  const resolvedCandidate = isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate);
  if (scope.editDir === undefined) {
    return resolvedCandidate;
  }
  const editDir = resolve(scope.editDir);
  if (resolvedCandidate === editDir || resolvedCandidate.startsWith(`${editDir}${sep}`)) {
    return resolvedCandidate;
  }
  throw new CutroomError(
    finding(PATH_OUTSIDE_EDIT_CODE, {
      message: `Path ${resolvedCandidate} is outside the scoped edit ${editDir}.`,
      hint: `Pass a path inside ${editDir}, or start the server without --edit.`,
      location: { file: resolvedCandidate },
      data: { path: resolvedCandidate, editDir },
    }),
  );
}

/**
 * Returns the finding that refuses a mutating call without `confirm: true`,
 * and undefined when the caller confirmed. Every mutating tool asks for the
 * flag so an agent cannot render, capture or file an event by accident.
 *
 * @param toolName - Tool the call named, for the message.
 * @param confirm - The call's confirm input, when it sent one.
 * @returns The refusal finding, or undefined when confirmed.
 */
export function confirmFinding(
  toolName: string,
  confirm: boolean | undefined,
): Finding | undefined {
  if (confirm === true) {
    return undefined;
  }
  return finding(CONFIRM_REQUIRED_CODE, {
    message: `Tool ${toolName} writes files and needs confirm: true.`,
    hint: `Call ${toolName} again with confirm: true after checking what it writes.`,
    data: { tool: toolName },
  });
}

/**
 * Refuses a spec write outside the station's allowed files. It applies
 * only when `--scope` named a station; generated output inside the edit
 * (renders, cache, stills) is not a spec write and never reaches here.
 *
 * @param scope - The server's edit boundary.
 * @param targetPath - Absolute path a mutating tool would write.
 * @returns The refusal finding, or undefined when the write is allowed.
 */
export function stationWriteFinding(scope: EditScope, targetPath: string): Finding | undefined {
  if (scope.station === undefined || scope.editDir === undefined) {
    return undefined;
  }
  const editDir = resolve(scope.editDir);
  const resolvedTarget = resolve(targetPath);
  const allowed = STATION_WRITABLE_FILES.some(
    (relativePath) => resolve(join(editDir, relativePath)) === resolvedTarget,
  );
  if (allowed) {
    return undefined;
  }
  return finding(WRITE_OUTSIDE_STATION_CODE, {
    message: `Station '${scope.station}' may not write ${resolvedTarget}.`,
    hint: `Write one of the station files instead: ${STATION_WRITABLE_FILES.join(', ')}.`,
    location: { file: resolvedTarget },
    data: { path: resolvedTarget, station: scope.station },
  });
}

/**
 * Checks that the edit folder a `--edit` flag named holds an `edit.yaml`,
 * so a mistyped folder fails at server start rather than on the first tool
 * call.
 *
 * @param editDir - Absolute edit folder to check.
 * @returns Undefined when the folder holds an edit, else the refusal finding.
 */
export function editFolderFinding(editDir: string): Finding | undefined {
  const editFile = join(editDir, 'edit.yaml');
  if (existsSync(editFile) && statSync(editFile).isFile()) {
    return undefined;
  }
  return finding('CR-E8002', {
    message: `No edit.yaml found in the scoped edit folder ${editDir}.`,
    hint: 'Pass the folder that holds edit.yaml to --edit, or start the server without --edit.',
    location: { file: editDir },
    data: { path: editDir },
  });
}
