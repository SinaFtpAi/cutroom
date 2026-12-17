import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  CutwrightError,
  compile,
  explainPlan,
  finding,
  fontManifestForDir,
  plannedRegistry,
  resolveFontsDir,
  selectTargets,
  summarizePlan,
} from '@cutwright/core';
import type { CompileOptions, Finding, Plan } from '@cutwright/core';

import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace, loadBlockManifestsForCompile, resolveNamedPreset } from './preset.js';
import { installFontsFinding, loadEditWithSegments, locateEditTarget } from './lint.js';

/** Finding code for a plan target that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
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
 * Resolves one `--target`/`--until`/`--from`/`--force` token to the
 * node that produces it (fix round, finding 13): a plain node id
 * passes through, and an asset key such as `cut-plan:timeline`
 * resolves to its producing node (the longest node-id prefix whose
 * kind declares the named output port). Anything else passes
 * through unchanged so target selection reports it as unknown.
 *
 * @param plan - Compiled plan the token selects from.
 * @param target - Token as given by the user.
 * @returns The producing node id, or the token unchanged.
 */
export function resolveAssetTarget(plan: Plan, target: string): string {
  if (plan.nodes.some((node) => node.id === target)) {
    return target;
  }
  let producerNodeId: string | undefined;
  for (const node of plan.nodes) {
    if (!target.startsWith(`${node.id}:`)) {
      continue;
    }
    const outputPort = target.slice(node.id.length + 1);
    const kindOutputs = plannedRegistry.get(node.kind)?.outputs;
    if (
      kindOutputs?.[outputPort] === undefined ||
      (producerNodeId !== undefined && producerNodeId.length >= node.id.length)
    ) {
      continue;
    }
    producerNodeId = node.id;
  }
  return producerNodeId ?? target;
}

/**
 * Runs `cutwright plan [path] [--explain] [--target <node>]`: loads the edit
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
  const located = locateEditTarget(targetPath, 'plan');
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
  // finding 7). The folder is configuration (task P14.08):
  // CUTWRIGHT_FONTS_DIR wins over the install checkout's assets/fonts.
  const fontsDir = resolveFontsDir(context.repoRoot, context.env);
  if (resolution.resolved.value.captions?.engine === 'libass') {
    const fontsFinding = installFontsFinding(fontsDir);
    if (fontsFinding !== undefined) {
      return { command, findings: [fontsFinding] };
    }
  }

  let compiledPlan: Plan;
  try {
    const compileOptions: CompileOptions = {
      editDir,
      // The configured install fonts folder (task P3.08 review,
      // finding 4): a libass preset needs it to compile at all.
      fontsDir,
      fontsManifest: fontManifestForDir(fontsDir),
      builtinBlocksDir: join(context.repoRoot, 'blocks'),
      // Loaded block manifests for the cues node (finding 1), so a
      // plan shows the same cues params a run executes.
      blockManifests: loadBlockManifestsForCompile(
        {
          builtinBlocksDir: join(context.repoRoot, 'blocks'),
          ...(workspaceLoad.ok
            ? {
                workspaceBlocksDir: join(
                  workspaceLoad.workspace.dir,
                  workspaceLoad.workspace.data.paths.blocks,
                ),
              }
            : {}),
        },
        context.env,
      ),
    };
    if (workspaceLoad.ok) {
      compileOptions.workspace = { paths: workspaceLoad.workspace.data.paths };
      compileOptions.workspaceDir = workspaceLoad.workspace.dir;
    }
    compiledPlan = compile(edit, resolution.resolved, compileOptions);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }

  let shownPlan = compiledPlan;
  let selectedNodes: string[] | undefined;
  if (args.target !== undefined) {
    try {
      const selection = selectTargets(compiledPlan, {
        until: resolveAssetTarget(compiledPlan, args.target),
      });
      shownPlan = selection.plan;
      selectedNodes = selection.plan.nodes.map((node) => node.id);
    } catch (error) {
      if (error instanceof CutwrightError) {
        return { command, findings: [error.finding] };
      }
      throw error;
    }
  }

  const explanation =
    args.explain === true ? explainPlan(shownPlan, { registry: plannedRegistry }) : undefined;
  // Task P6.09: the plan summary names the heavy steps and the
  // estimated memory budget, so a dry plan shows the expensive nodes
  // before any work starts.
  const planSummary = summarizePlan(shownPlan, plannedRegistry);
  const heavyKinds = [...new Set(planSummary.heavySteps.map((step) => step.kind))];
  const heavySummary = `${String(planSummary.heavySteps.length)} heavy step(s): ${heavyKinds.join(', ') || 'none'}`;

  const humanLines: string[] = [
    `Plan for ${located.editFile}: ${String(shownPlan.nodes.length)} nodes.`,
    `Heavy steps: ${heavySummary}; peak memory ${String(planSummary.estimatedMemoryMb)} MB; estimated time unknown (no kind declares a time budget).`,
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
      summary: planSummary,
      ...(selectedNodes !== undefined ? { selectedNodes } : {}),
      ...(explanation !== undefined ? { explanation } : {}),
    },
    findings: [],
    humanLines,
  };
}
