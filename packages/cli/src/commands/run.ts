import { createHash } from 'node:crypto';
import { copyFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
  alignNode,
  audioChainNode,
  captionsNode,
  cutPlanNode,
  encodeFinalNode,
  exportQaNode,
  ingestNode,
  punchNode,
  transcribeNode,
} from '@cutroom/nodes';
import {
  CutroomError,
  HEAD_TRACK_ASSET_KEY,
  NodeKindRegistry,
  compile,
  executePlan,
  explainPlan,
  finding,
  loadRunState,
  plannedRegistry,
  rateFromFps,
  selectTargets,
  sourceAssetKey,
  sourceAudioAssetKey,
} from '@cutroom/core';
import type {
  Asset,
  ExecutePlanOptions,
  Finding,
  Logger,
  ProgressEvent,
  RunOutcome,
} from '@cutroom/core';

import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace, resolveNamedPreset } from './preset.js';
import { installFontsFinding, loadEditWithSegments } from './lint.js';

/** Finding code for a run target path or source file that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a run target that is not an edit. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for an invalid run option, such as a job count below one. */
const RUN_ARGUMENT_CODE = 'CR-E4305';
/** Finding code for a file that cannot be written. */
const FILE_IO_CODE = 'CR-E8004';
/**
 * Info code for a run stopped at a human gate: exit code 3
 * (architecture section 7) carries no error, so the outcome reports
 * the waiting node with this registered finding instead.
 */
const HUMAN_GATE_INFO_CODE = 'CR-I4307';

/** Stable run id: one resumed run per edit, under `.cutroom/runs/`. */
const RUN_ID = 'run-current';

/** Dummy head-track content the punch centre anchors never read. */
const DUMMY_HEAD_TRACK_JSON = '{"version":1,"frames":[{"frame":0,"x_share":0.5,"y_share":0.5}]}\n';

/**
 * Builds the registry a real run executes: the implemented node kinds
 * from `@cutroom/nodes` over the planned placeholders for the kinds
 * whose tasks have not landed. A planned kind stops the run with
 * CR-E4401 naming it, instead of fabricating output.
 *
 * @returns The run registry.
 */
export function buildRunRegistry(): NodeKindRegistry {
  const realKinds = [
    ingestNode,
    transcribeNode,
    alignNode,
    cutPlanNode,
    punchNode,
    captionsNode,
    audioChainNode,
    encodeFinalNode,
    exportQaNode,
  ];
  const realKindNames = new Set(realKinds.map((kind) => kind.kind));
  const plannedKinds = plannedRegistry.list().filter((kind) => !realKindNames.has(kind.kind));
  return new NodeKindRegistry([...realKinds, ...plannedKinds]);
}

/**
 * Streams one file through SHA-256, counting bytes, so a source
 * footage file is never loaded whole to be named in the cache keys.
 *
 * @param path - File to hash.
 * @returns The content hash and byte count.
 */
async function hashFileSha256(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const fileStream: AsyncIterable<Uint8Array> = createReadStream(path);
  for await (const chunk of fileStream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Locates the `edit.yaml` a run target names: the file itself, or the
 * `edit.yaml` at the root of an edit folder (the same rule `plan`
 * applies, kept local so this command owns its target errors).
 *
 * @param targetPath - Absolute target path.
 * @returns The absolute edit file, or the findings that stopped the lookup.
 */
function locateEditFile(
  targetPath: string,
): { ok: true; editFile: string; editDir: string } | { ok: false; findings: Finding[] } {
  if (statSync(targetPath).isFile()) {
    if (basename(targetPath) === 'edit.yaml') {
      return { ok: true, editFile: targetPath, editDir: resolve(targetPath, '..') };
    }
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Cannot run ${basename(targetPath)}: it is not an edit.yaml.`,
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
  return { ok: true, editFile, editDir: targetPath };
}

/**
 * Runs `cutroom run [path] [--until <node>] [--from <node>] [--force
 * <node>] [--jobs N] [--no-cache]`: loads and compiles the edit,
 * prints the plan summary (nodes to run, cached, estimated disk from
 * the source footage size), executes the selected plan with a
 * progress sink, and copies the finished video into `renders/`. At a
 * human gate the outcome exits 3 with the exact next command.
 *
 * @param args - Target path and run switches.
 * @param context - Run context.
 * @returns The outcome: the run summary and assets, or the findings.
 */
export async function runCommand(
  args: {
    path?: string;
    until?: string;
    from?: string;
    force?: string;
    jobs?: number;
    noCache?: boolean;
  },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'run';
  const targetPath = resolve(context.cwd, args.path ?? '.');
  if (!existsSync(targetPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Run path ${targetPath} does not exist.`,
          hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  const located = locateEditFile(targetPath);
  if (!located.ok) {
    return { command, findings: located.findings };
  }
  if (args.jobs !== undefined && (!Number.isInteger(args.jobs) || args.jobs < 1)) {
    return {
      command,
      findings: [
        finding(RUN_ARGUMENT_CODE, {
          message: `Jobs must be a whole number of at least 1; got ${String(args.jobs)}.`,
          hint: 'Pass --jobs with a whole number such as 1 or 2.',
          data: { jobs: args.jobs },
        }),
      ],
    };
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
  const fontsDir = join(context.repoRoot, 'assets', 'fonts');
  if (resolution.resolved.value.captions?.engine === 'libass') {
    const fontsFinding = installFontsFinding(fontsDir);
    if (fontsFinding !== undefined) {
      return { command, findings: [fontsFinding] };
    }
  }

  let compiledPlan;
  try {
    compiledPlan = compile(edit, resolution.resolved, {
      editDir,
      fontsDir,
      ...(workspaceLoad.ok ? { workspace: { paths: workspaceLoad.workspace.data.paths } } : {}),
    });
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }

  // A `--from` slice needs its ancestors done or cached: the stable
  // run id's persisted state says which nodes a previous run finished,
  // so resuming after a gate or a partial run works without redoing
  // them. A corrupt state file stops here with its own finding.
  let satisfiedNodeIds: string[] = [];
  if (args.from !== undefined) {
    try {
      const previousState = await loadRunState(editDir, RUN_ID);
      const plannedNodeIds = new Set(compiledPlan.nodes.map((node) => node.id));
      satisfiedNodeIds =
        previousState === null
          ? []
          : Object.entries(previousState.nodes)
              .filter(([nodeId, record]) => record.status === 'done' && plannedNodeIds.has(nodeId))
              .map(([nodeId]) => nodeId);
    } catch (error) {
      if (error instanceof CutroomError) {
        return { command, findings: [error.finding] };
      }
      throw error;
    }
  }

  let selection;
  try {
    selection = selectTargets(compiledPlan, {
      ...(args.until === undefined ? {} : { until: args.until }),
      ...(args.from === undefined ? {} : { from: args.from }),
      ...(args.force === undefined ? {} : { force: args.force }),
      satisfiedNodeIds,
    });
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  const selectedPlan = selection.plan;

  // Preflight: every declared source file must exist before heavy work
  // starts (constitution C4), one finding per missing source.
  const sourcePaths = edit.sources.map((source) => ({
    id: source.id,
    writtenPath: source.path,
    resolvedPath: resolve(editDir, source.path),
  }));
  const missingFindings: Finding[] = [];
  for (const source of sourcePaths) {
    if (!existsSync(source.resolvedPath)) {
      missingFindings.push(
        finding(PATH_NOT_FOUND_CODE, {
          message: `Source "${source.id}" footage was not found: ${source.resolvedPath}.`,
          hint: `Place the footage file at ${source.resolvedPath}, or fix the source path in edit.yaml.`,
          location: { file: located.editFile, keyPath: 'sources' },
          data: { path: source.resolvedPath, source: source.id },
        }),
      );
    }
  }
  if (missingFindings.length > 0) {
    return { command, findings: missingFindings };
  }

  const registry = buildRunRegistry();
  const explanation = explainPlan(selectedPlan, { registry });
  const nodesToRun = explanation
    .filter((entry) => entry.decision === 'will-run')
    .map((entry) => entry.nodeId);
  const cachedNodes = explanation
    .filter((entry) => entry.decision === 'cached')
    .map((entry) => entry.nodeId);
  let estimatedDiskBytes = 0;
  for (const source of sourcePaths) {
    estimatedDiskBytes += statSync(source.resolvedPath).size;
  }
  const summaryHumanLine = `Plan summary: ${String(nodesToRun.length)} node(s) to run, ${String(cachedNodes.length)} cached; estimated disk at least ${String(estimatedDiskBytes)} bytes (source footage).`;

  // External assets: per-source footage and audio (the bridge tools
  // decode any container themselves), plus the punch dummy head
  // track the run writes once under `.cutroom/`.
  const inputAssets: Record<string, Asset> = {};
  for (const source of sourcePaths) {
    const hashed = await hashFileSha256(source.resolvedPath);
    const producedBy = {
      node: 'run-external',
      kind: 'external',
      kindVersion: '1',
      inputs: [] as string[],
    };
    inputAssets[sourceAssetKey(source.writtenPath)] = {
      key: sourceAssetKey(source.writtenPath),
      type: 'video',
      path: source.resolvedPath,
      sha256: hashed.sha256,
      bytes: hashed.bytes,
      producedBy,
    };
    const audioKey = sourceAudioAssetKey(source.id);
    inputAssets[audioKey] = {
      key: audioKey,
      type: 'audio',
      path: source.resolvedPath,
      sha256: hashed.sha256,
      bytes: hashed.bytes,
      producedBy,
    };
  }
  const headTrackPath = join(editDir, '.cutroom', 'head-track.json');
  await mkdir(join(editDir, '.cutroom'), { recursive: true });
  await writeFile(headTrackPath, DUMMY_HEAD_TRACK_JSON, 'utf8');
  const headTrackHash = await hashFileSha256(headTrackPath);
  inputAssets[HEAD_TRACK_ASSET_KEY] = {
    key: HEAD_TRACK_ASSET_KEY,
    type: 'json',
    path: headTrackPath,
    sha256: headTrackHash.sha256,
    bytes: headTrackHash.bytes,
    producedBy: { node: 'run-external', kind: 'external', kindVersion: '1', inputs: [] },
  };

  const jobs = args.jobs ?? 1;
  let memoryBudgetMb = 0;
  for (const node of selectedPlan.nodes) {
    const kind = registry.get(node.kind);
    memoryBudgetMb = Math.max(memoryBudgetMb, kind?.resources.memoryMb ?? 0);
  }
  memoryBudgetMb *= jobs;

  const progressEvents: ProgressEvent[] = [];
  const progress = {
    emit: (event: ProgressEvent): void => {
      progressEvents.push(event);
      if (context.json === true && context.writeErr !== undefined) {
        context.writeErr(`${JSON.stringify(event)}\n`);
      }
    },
  };
  const silentLog: Logger = {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
  const rate = rateFromFps(resolution.resolved.value.format?.fps ?? 30);
  const executorOptions: ExecutePlanOptions = {
    registry,
    editDir,
    workDir: join(editDir, '.cutroom', 'runs', RUN_ID, 'work'),
    inputAssets,
    cacheRootDir: join(editDir, '.cutroom', 'cache'),
    jobs,
    memoryBudgetMb,
    rate,
    log: silentLog,
    progress,
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
    ...(args.noCache === true ? { noCache: true } : {}),
    forcedNodeIds: selection.forcedNodeIds,
    runId: RUN_ID,
  };
  const executor = context.runExecutor ?? executePlan;
  let outcome: RunOutcome;
  try {
    outcome = await executor(selectedPlan, executorOptions);
  } catch (error) {
    if (error instanceof CutroomError) {
      return {
        command,
        findings: [error.finding],
        humanLines: [summaryHumanLine, ...progressHumanLines(progressEvents)],
      };
    }
    throw error;
  }

  const statusByNode: Record<string, string> = {};
  for (const [nodeId, record] of Object.entries(outcome.state.nodes)) {
    statusByNode[nodeId] = record.status;
  }
  const assets = Object.values(outcome.assets)
    .map((asset) => ({
      key: asset.key,
      type: asset.type,
      path: asset.path,
      sha256: asset.sha256,
      bytes: asset.bytes,
    }))
    .sort((left, right) => left.key.localeCompare(right.key));
  const baseResult = {
    edit: located.editFile,
    preset: edit.preset,
    runId: RUN_ID,
    summary: { nodesToRun, cached: cachedNodes, estimatedDiskBytes },
    selectedNodes: selectedPlan.nodes.map((node) => node.id),
    state: statusByNode,
    assets,
  };
  const progressLines = progressHumanLines(progressEvents);

  if (outcome.exitCode === 3 && outcome.waitingNodeId !== undefined) {
    const nextCommandText = `cutroom run ${editDir}`;
    const gateFinding = finding(HUMAN_GATE_INFO_CODE, {
      message: `Waiting for a human at node "${outcome.waitingNodeId}".`,
      hint: `Complete the gate, then run: ${nextCommandText}`,
      location: { node: outcome.waitingNodeId },
      data: { waitingNodeId: outcome.waitingNodeId, nextCommand: nextCommandText },
    });
    return {
      command,
      exitCode: 3,
      result: { ...baseResult, waitingNodeId: outcome.waitingNodeId },
      findings: [gateFinding, ...outcome.findings],
      humanLines: [
        summaryHumanLine,
        ...progressLines,
        `Waiting at node "${outcome.waitingNodeId}". Next: ${nextCommandText}`,
      ],
    };
  }

  // Copy the target node's finished video into renders/ as the final
  // the stills and render commands read: published atomically, so a
  // reader never sees a half-copied final.
  let finalPath: string | undefined;
  const findings: Finding[] = [...outcome.findings];
  const targetNodeId = selectedPlan.targets[0];
  const targetVideo = Object.values(outcome.assets).find(
    (asset) => asset.producedBy.node === targetNodeId && asset.type === 'video',
  );
  if (targetVideo !== undefined) {
    finalPath = join(editDir, 'renders', 'final.mp4');
    try {
      await mkdir(join(editDir, 'renders'), { recursive: true });
      const tempPath = join(editDir, 'renders', '.final.mp4.tmp');
      await copyFile(targetVideo.path, tempPath);
      await rename(tempPath, finalPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      findings.push(
        finding(FILE_IO_CODE, {
          message: `The run finished but its final video could not be copied to ${finalPath}: ${detail}`,
          hint: 'Check the renders folder exists, is writable and has enough free space.',
          location: { file: finalPath },
          data: { path: finalPath },
        }),
      );
      finalPath = undefined;
    }
  }

  return {
    command,
    result: { ...baseResult, ...(finalPath === undefined ? {} : { finalPath }) },
    findings,
    humanLines: [
      summaryHumanLine,
      ...progressLines,
      ...(finalPath === undefined ? [] : [`Final video: ${finalPath}`]),
    ],
  };
}

/**
 * Renders collected progress events as human lines: one `done` line
 * per finished node (with its last frame counts when reported).
 *
 * @param events - Progress events in emission order.
 * @returns One line per finished node, in finish order.
 */
function progressHumanLines(events: readonly ProgressEvent[]): string[] {
  const lines: string[] = [];
  for (const event of events) {
    if (event.type !== 'node-end') {
      continue;
    }
    const frames =
      event.framesDone !== undefined && event.framesTotal !== undefined
        ? ` (${String(event.framesDone)}/${String(event.framesTotal)} frames)`
        : '';
    lines.push(`${event.nodeId} done${frames}`);
  }
  return lines;
}
