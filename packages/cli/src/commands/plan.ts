import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
  CutroomError,
  compile,
  explainPlan,
  finding,
  plannedRegistry,
  selectTargets,
} from '@cutroom/core';
import type { Finding, Plan } from '@cutroom/core';

import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace, resolveNamedPreset } from './preset.js';
import { installFontsFinding, loadEditWithSegments } from './lint.js';

/** Finding code for a plan target that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a plan target that is not an edit. */
const INVALID_VALUE_CODE = 'CR-E1104';

/**
 * Builds the finding for a missing plan target path.
 *
 * @param targetPath - Absolute path that does not exist.
 * @returns The error finding.
 */
function missingPlanPathFinding(targetPath: string): Finding {
  return finding(PATH_NOT_FOUND_CODE, {
    message: `Plan path ${targetPath} does not exist.`,
    hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
    location: { file: targetPath },
    data: { path: targetPath },
  });
}

/**
 * Locates the `edit.yaml` a plan target names: the file itself, or the
 * `edit.yaml` at the root of an edit folder.
 *
 * @param targetPath - Absolute target path.
 * @returns The absolute edit file, or the findings that stopped the lookup.
 */
function locateEditFile(
  targetPath: string,
): { ok: true; editFile: string } | { ok: false; findings: Finding[] } {
  if (statSync(targetPath).isFile()) {
    if (basename(targetPath) === 'edit.yaml') {
      return { ok: true, editFile: targetPath };
    }
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Cannot plan ${basename(targetPath)}: it is not an edit.yaml.`,
          hint: 'Pass an edit folder containing edit.yaml, or the edit.yaml file itself.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  const editFile = join(targetPath, 'edit.yaml');
  if (!existsSync(editFile)) {
    return {
      ok: false,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No edit.yaml found in ${targetPath}.`,
          hint: 'Pass an edit folder containing edit.yaml, or the edit.yaml file itself.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  return { ok: true, editFile };
}

/**
 * Runs `cutroom plan [path] [--explain] [--target <node>]`: loads the edit
 * (merging any external segments file and the edit's preset `overrides`),
 * compiles it with the spec compiler, and prints the node chain without
 * executing anything. `--explain` adds the planned registry's per-node
 * cache explanation; `--target` narrows the plan to a node and its
 * ancestors, through the graph target selection the executor will use.
 *
 * @param args - Target path and plan switches.
 * @param context - Run context.
 * @returns The outcome: the node chain, or the findings that stopped it.
 */
export function planCommand(
  args: { path?: string; explain?: boolean; target?: string },
  context: CommandContext,
): CommandOutcome {
  const command = 'plan';
  const targetPath = resolve(context.cwd, args.path ?? '.');
  if (!existsSync(targetPath)) {
    return { command, findings: [missingPlanPathFinding(targetPath)] };
  }
  const located = locateEditFile(targetPath);
  if (!located.ok) {
    return { command, findings: located.findings };
  }

  const loadedEdit = loadEditWithSegments(located.editFile, context.env);
  if (!loadedEdit.ok) {
    return { command, findings: loadedEdit.findings };
  }
  const { edit, editDir } = loadedEdit;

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

  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(editDir, explicitDir, context.env);

  // A libass preset burns with the install fonts; an unfetched
  // assets/fonts must refuse here instead of being passed blindly
  // into a silent system-font fallback (task P3.08 review round 2,
  // finding 7).
  const fontsDir = join(context.repoRoot, 'assets', 'fonts');
  if (resolution.resolved.value.captions?.engine === 'libass') {
    const fontsFinding = installFontsFinding(fontsDir);
    if (fontsFinding !== undefined) {
      return { command, findings: [fontsFinding] };
    }
  }

  let compiledPlan: Plan;
  try {
    compiledPlan = compile(edit, resolution.resolved, {
      editDir,
      // The install fonts folder (task P3.08 review, finding 4): a
      // libass preset needs it to compile at all, and plan runs from
      // the install checkout, so the folder is repoRoot/assets/fonts.
      fontsDir,
      ...(workspaceLoad.ok ? { workspace: { paths: workspaceLoad.workspace.data.paths } } : {}),
    });
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }

  let shownPlan = compiledPlan;
  let selectedNodes: string[] | undefined;
  if (args.target !== undefined) {
    try {
      const selection = selectTargets(compiledPlan, { until: args.target });
      shownPlan = selection.plan;
      selectedNodes = selection.plan.nodes.map((node) => node.id);
    } catch (error) {
      if (error instanceof CutroomError) {
        return { command, findings: [error.finding] };
      }
      throw error;
    }
  }

  const explanation =
    args.explain === true ? explainPlan(shownPlan, { registry: plannedRegistry }) : undefined;

  const humanLines: string[] = [
    `Plan for ${located.editFile}: ${String(shownPlan.nodes.length)} nodes.`,
    ...shownPlan.nodes.map((node, index) => `${String(index + 1)}. ${node.id} (${node.kind})`),
  ];
  if (explanation !== undefined) {
    // The cache is not consulted by this stub plan: every explanation
    // honestly says the node will run because it has no previous result.
    humanLines.push(...explanation.map((entry) => `${entry.nodeId}: ${entry.message}`));
  }

  return {
    command,
    result: {
      edit: located.editFile,
      preset: edit.preset,
      // Params ride along so `plan --json` can prove what the
      // compiler emitted (for example the libass fonts directory)
      // without a second code path (task P3.08 fix round, finding 7).
      nodes: shownPlan.nodes.map((node) => ({ id: node.id, kind: node.kind, params: node.params })),
      edges: shownPlan.edges,
      targets: shownPlan.targets,
      ...(selectedNodes !== undefined ? { selectedNodes } : {}),
      ...(explanation !== undefined ? { explanation } : {}),
    },
    findings: [],
    humanLines,
  };
}
