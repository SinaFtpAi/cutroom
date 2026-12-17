import { resolve } from 'node:path';

import { IssueStore } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import type { CommandContext } from '../render.js';
import { findWorkspace } from './preset.js';

/**
 * Locates the workspace issue store shared by `report` and the local
 * `issues list`, `issues show` and `issues audit` commands.
 */

/**
 * Result of locating the workspace issue store: the store, or every
 * finding that stopped the workspace search.
 */
export type IssueStoreResolution =
  { ok: true; store: IssueStore } | { ok: false; findings: Finding[] };

/**
 * Finds the workspace for issue commands and opens its store: the
 * `--workspace` folder when given, otherwise the first workspace at
 * or above the working directory. Shared by `report` and `issues` so
 * both read and write the same file.
 *
 * @param context - Run context (cwd, workspace, environment).
 * @returns The store, or the findings that stopped the search.
 */
export function resolveIssueStore(context: CommandContext): IssueStoreResolution {
  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(context.cwd, explicitDir, context.env);
  if (!workspaceLoad.ok) {
    return workspaceLoad;
  }
  return { ok: true, store: new IssueStore(workspaceLoad.workspace.dir) };
}
