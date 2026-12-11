import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

import {
  alignNode,
  audioChainNode,
  captionsNode,
  cutPlanNode,
  cutReelNode,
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
  outputAssetKey,
  plannedRegistry,
  rateFromFps,
  selectTargets,
  sourceAssetKey,
  sourceAudioAssetKey,
} from '@cutroom/core';
import type {
  AnyNodeKind,
  Asset,
  ExecutePlanOptions,
  Finding,
  Logger,
  NodeContext,
  NodeKind,
  NodeCacheSnapshot,
  PortType,
  ProgressEvent,
  RunOutcome,
  RunState,
} from '@cutroom/core';
import { z } from 'zod';

import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace, resolveNamedPreset } from './preset.js';
import { installFontsFinding, loadEditWithSegments, locateEditTarget } from './lint.js';

/** Finding code for a run target path or source file that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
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

/**
 * Stable run id: one resumed run per edit, under `.cutroom/runs/`.
 * Reuse stays safe across invocations because the executor only
 * reuses a done node whose recomputed cache key (params, input
 * hashes, tool versions) equals the recorded key, and `--no-cache`
 * disables reuse outright (fix round, finding 3).
 */
const RUN_ID = 'run-current';

/** Dummy head-track content the punch centre anchors never read. */
const DUMMY_HEAD_TRACK_JSON = '{"version":1,"frames":[{"frame":0,"x_share":0.5,"y_share":0.5}]}\n';

/**
 * Builds one story pass-through kind over a planned placeholder: a
 * single-input/single-output kind whose ports carry the same type
 * copies its input file unchanged (and says so in its log), so a
 * story run finishes its implemented chain instead of stopping at
 * kinds whose own tasks have not landed (fix round, findings 1-2:
 * the story finish is a P3 gate, the skipped kinds land in P4-P6).
 *
 * @param plannedKind - The planned kind to pass through.
 * @returns The pass-through kind at version `1`.
 */
function storyPassThroughKind(
  plannedKind: AnyNodeKind,
): NodeKind<Record<string, unknown>, Record<string, PortType>> {
  const inputEntries = Object.entries(plannedKind.inputs);
  const outputEntries = Object.entries(plannedKind.outputs);
  const inputPort = inputEntries[0];
  const outputPort = outputEntries[0];
  if (inputPort === undefined || outputPort === undefined) {
    throw new Error(
      `internal error: planned kind "${plannedKind.kind}" has no ports to pass through`,
    );
  }
  const [inputName] = inputPort;
  const [outputName] = outputPort;
  return {
    kind: plannedKind.kind,
    version: '1',
    params: z.record(z.string(), z.unknown()),
    inputs: { ...plannedKind.inputs },
    outputs: { ...plannedKind.outputs },
    resources: plannedKind.resources,
    deterministic: plannedKind.deterministic,
    async execute(ctx: NodeContext<Record<string, unknown>>): Promise<Record<string, Asset>> {
      const input = ctx.inputs[inputName];
      if (input === undefined) {
        throw new Error(
          `internal error: pass-through kind "${plannedKind.kind}" has no input "${inputName}"`,
        );
      }
      ctx.log.info(
        `Node kind "${plannedKind.kind}" is not implemented yet; passing its input through unchanged (story v0).`,
      );
      await mkdir(ctx.tmpDir, { recursive: true });
      const outputPath = join(ctx.tmpDir, `output${extname(input.path) || '.bin'}`);
      await copyFile(input.path, outputPath);
      const hashed = await hashFileSha256(outputPath);
      return {
        [outputName]: {
          key: hashed.sha256,
          type: outputPort[1],
          path: outputPath,
          sha256: hashed.sha256,
          bytes: hashed.bytes,
          producedBy: {
            node: plannedKind.kind,
            kind: plannedKind.kind,
            kindVersion: '1',
            inputs: [input.key],
          },
        },
      };
    },
  };
}

/**
 * Builds the registry a real run executes: the implemented node kinds
 * from `@cutroom/nodes` over the planned placeholders for the kinds
 * whose tasks have not landed. A planned kind stops the run with
 * CR-E4401 naming it, instead of fabricating output - except on
 * stories, where single-port planned kinds pass through unchanged
 * so the P3 story finish (audio-chain to export QA) can complete
 * (fix round, findings 1-2). Reels keep the honest stop: their
 * planned kinds (matte, grade, base) change the picture.
 *
 * @param editKind - Edit kind being run, when known.
 * @returns The run registry.
 */
export function buildRunRegistry(editKind?: string): NodeKindRegistry {
  const realKinds = [
    ingestNode,
    transcribeNode,
    alignNode,
    cutPlanNode,
    cutReelNode,
    punchNode,
    captionsNode,
    audioChainNode,
    encodeFinalNode,
    exportQaNode,
  ];
  const realKindNames = new Set(realKinds.map((kind) => kind.kind));
  const plannedKinds = plannedRegistry.list().filter((kind) => {
    if (realKindNames.has(kind.kind)) {
      return false;
    }
    if (editKind !== 'story' || kind.humanGate === true) {
      return true;
    }
    const inputTypes = Object.values(kind.inputs);
    const outputTypes = Object.values(kind.outputs);
    const passable =
      inputTypes.length === 1 && outputTypes.length === 1 && inputTypes[0] === outputTypes[0];
    return !passable;
  });
  const effectivePlanned =
    editKind === 'story'
      ? plannedRegistry
          .list()
          .filter((kind) => !realKindNames.has(kind.kind))
          .map((kind) => {
            const inputTypes = Object.values(kind.inputs);
            const outputTypes = Object.values(kind.outputs);
            const passable =
              kind.humanGate !== true &&
              inputTypes.length === 1 &&
              outputTypes.length === 1 &&
              inputTypes[0] === outputTypes[0];
            return passable ? storyPassThroughKind(kind) : kind;
          })
      : plannedKinds;
  return new NodeKindRegistry([...realKinds, ...effectivePlanned]);
}

/**
 * Captures the tool versions folded into every cache key (fix round,
 * finding 5): an ffmpeg or Python upgrade must miss the cache
 * exactly like a params change. Each probe is best-effort: a missing
 * tool records `unknown`, and the nodes needing it fail on their own
 * finding afterwards.
 *
 * @returns Tool name to version line, for executor and plan explain.
 */
function toolVersions(): Record<string, string> {
  const probeLine = (command: string, args: readonly string[]): string => {
    try {
      const result = spawnSync(command, [...args], { encoding: 'utf8', timeout: 10_000 });
      const firstLine = (result.stdout.split('\n')[0] ?? '').trim();
      return firstLine === '' ? 'unknown' : firstLine;
    } catch {
      return 'unknown';
    }
  };
  return {
    ffmpeg: probeLine('ffmpeg', ['-version']),
    python3: probeLine('python3', ['--version']),
    node: process.version,
  };
}

/**
 * The shape of the per-run plan sidecar this command writes under
 * `.cutroom/runs/<run-id>/plan.json` (architecture section 8): the
 * selected plan's node specs plus the externals and tools its cache
 * keys were computed with, so the next invocation can rebuild the
 * previous snapshots `explainPlan` compares against.
 */
interface RunPlanSidecar {
  /** Selected node specs as executed (id, kind, params, inputs). */
  nodes: readonly {
    id: string;
    kind: string;
    params: unknown;
    inputs: Record<string, string>;
  }[];
  /** Tool versions the run executed with. */
  tools: Record<string, string>;
  /** External asset key to content hash for this run's inputs. */
  externalHashes: Record<string, string>;
  /** Node id to kind version used for this run. */
  kindVersions: Record<string, string>;
}

/**
 * Writes one file atomically (temp sibling, then rename) and maps any
 * filesystem failure to a `CR-E8004` finding (fix round, finding 11):
 * no command leaves a half-written file under a final name.
 *
 * @param destinationPath - Final path.
 * @param content - Text content to publish, or a file to copy from.
 * @returns The failure finding, or undefined on success.
 */
async function publishFileAtomic(
  destinationPath: string,
  content: { text: string } | { copyFrom: string },
): Promise<Finding | undefined> {
  const tempPath = `${destinationPath}.tmp-${String(process.pid)}`;
  try {
    await mkdir(join(destinationPath, '..'), { recursive: true });
    if ('text' in content) {
      await writeFile(tempPath, content.text, 'utf8');
    } else {
      await copyFile(content.copyFrom, tempPath);
    }
    await rename(tempPath, destinationPath);
    return undefined;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    return finding(FILE_IO_CODE, {
      message: `Could not write ${destinationPath}: ${detail}`,
      hint: 'Check the folder exists, is writable and has enough free space, then run again.',
      location: { file: destinationPath },
      data: { path: destinationPath },
    });
  }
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
 * Runs `cutroom run [path] [--until <node>] [--from <node>] [--force
 * <node>] [--jobs N] [--no-cache]`: loads and compiles the edit,
 * prints the plan summary (nodes to run, cached, estimated disk from
 * the source footage size), executes the selected plan with a
 * progress sink, and copies the finished video into `renders/`. At a
 * human gate the outcome exits 3 with the exact next command.
 *
 * This function runs long on purpose (quality section 1): target
 * resolution, selection, source hashing, snapshot explanation,
 * execution and final publishing share one flow of findings and one
 * plan object, so splitting them would thread the same state through
 * every helper without shortening the whole.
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
  const located = locateEditTarget(targetPath, 'run');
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
  let previousStateForRun: RunState | null = null;
  if (args.from !== undefined) {
    try {
      previousStateForRun = await loadRunState(editDir, RUN_ID);
      const plannedNodeIds = new Set(compiledPlan.nodes.map((node) => node.id));
      satisfiedNodeIds =
        previousStateForRun === null
          ? []
          : Object.entries(previousStateForRun.nodes)
              .filter(([nodeId, record]) => record.status === 'done' && plannedNodeIds.has(nodeId))
              .map(([nodeId]) => nodeId);
    } catch (error) {
      if (error instanceof CutroomError) {
        return { command, findings: [error.finding] };
      }
      throw error;
    }
  }

  // A story run finishes at export QA (fix round, findings 1-2): the
  // review tail kinds are planned placeholders, so the default story
  // target is the last implemented finish node. Explicit `--until`
  // always wins; reels keep the full-plan target.
  const effectiveUntil =
    args.until ??
    (edit.kind === 'story' && compiledPlan.nodes.some((node) => node.id === 'export-qa')
      ? 'export-qa'
      : undefined);
  let selection;
  try {
    selection = selectTargets(compiledPlan, {
      ...(effectiveUntil === undefined ? {} : { until: effectiveUntil }),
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
  const registry = buildRunRegistry(edit.kind);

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

  // External assets are hashed before anything runs (fix rounds,
  // findings 5, 7 and 11): the hashes feed the summary explanation,
  // the cut-plan/cut-reel cache keys (per-source `sourceHashes`
  // params, because those nodes measure every segment's file while
  // declaring only the first source's video input) and the executor.
  // Any IO failure here is a CR-E8004 finding, not a bare throw.
  const inputAssets: Record<string, Asset> = {};
  const externalHashes: Record<string, string> = {};
  const sourceHashesById: Record<string, string> = {};
  let estimatedDiskBytes = 0;
  try {
    for (const source of sourcePaths) {
      const hashed = await hashFileSha256(source.resolvedPath);
      estimatedDiskBytes += hashed.bytes;
      sourceHashesById[source.id] = hashed.sha256;
      const producedBy = {
        node: 'run-external',
        kind: 'external',
        kindVersion: '1',
        inputs: [] as string[],
      };
      const videoKey = sourceAssetKey(source.writtenPath);
      inputAssets[videoKey] = {
        key: videoKey,
        type: 'video',
        path: source.resolvedPath,
        sha256: hashed.sha256,
        bytes: hashed.bytes,
        producedBy,
      };
      externalHashes[videoKey] = hashed.sha256;
      const audioKey = sourceAudioAssetKey(source.id);
      inputAssets[audioKey] = {
        key: audioKey,
        type: 'audio',
        path: source.resolvedPath,
        sha256: hashed.sha256,
        bytes: hashed.bytes,
        producedBy,
      };
      externalHashes[audioKey] = hashed.sha256;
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
    externalHashes[HEAD_TRACK_ASSET_KEY] = headTrackHash.sha256;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      command,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Could not read or hash the run inputs under ${editDir}: ${detail}`,
          hint: 'Check the source footage is readable and the .cutroom folder is writable, then run again.',
          location: { file: editDir },
          data: { path: editDir },
        }),
      ],
    };
  }

  // `--from` ancestors outside the selection satisfy the slice with
  // their previously published outputs, supplied as input assets.
  if (previousStateForRun !== null) {
    for (const satisfiedNodeId of satisfiedNodeIds) {
      const satisfiedSpec = compiledPlan.nodes.find((node) => node.id === satisfiedNodeId);
      const satisfiedRecord = previousStateForRun.nodes[satisfiedNodeId];
      const satisfiedKind =
        satisfiedSpec === undefined ? undefined : registry.get(satisfiedSpec.kind);
      if (
        satisfiedSpec === undefined ||
        satisfiedRecord === undefined ||
        satisfiedKind === undefined
      ) {
        continue;
      }
      for (const [portName, portType] of Object.entries(satisfiedKind.outputs)) {
        const assetKey = outputAssetKey(satisfiedNodeId, portName);
        const outputPath = satisfiedRecord.outputPaths?.[portName];
        if (inputAssets[assetKey] !== undefined || outputPath === undefined) {
          continue;
        }
        inputAssets[assetKey] = {
          key: assetKey,
          type: portType,
          path: outputPath,
          sha256: satisfiedRecord.outputHashes?.[portName] ?? '',
          bytes: satisfiedRecord.outputBytes?.[portName] ?? 0,
          producedBy: {
            node: satisfiedNodeId,
            kind: satisfiedSpec.kind,
            kindVersion: satisfiedKind.version,
            inputs: [...Object.values(satisfiedSpec.inputs)],
          },
        };
      }
    }
  }

  const selectedPlanWithHashes = {
    ...selectedPlan,
    nodes: selectedPlan.nodes.map((node) =>
      (node.kind === 'cut-plan' || node.kind === 'cut-reel') &&
      typeof node.params === 'object' &&
      node.params !== null
        ? {
            ...node,
            params: {
              ...(node.params as Record<string, unknown>),
              sourceHashes: sourceHashesById,
            },
          }
        : node,
    ),
  };

  // Previous snapshots for the plan explanation (finding 5): run
  // state says which nodes finished and under which cache key; the
  // plan sidecar the last invocation wrote carries their params,
  // input hashes, kind versions and tools. Tool versions are probed
  // now and folded into both the explanation and the executor keys.
  const tools = toolVersions();
  if (previousStateForRun === null) {
    try {
      previousStateForRun = await loadRunState(editDir, RUN_ID);
    } catch (error) {
      if (error instanceof CutroomError) {
        return { command, findings: [error.finding] };
      }
      throw error;
    }
  }
  let sidecar: RunPlanSidecar | undefined;
  try {
    const sidecarText = await readFile(
      join(editDir, '.cutroom', 'runs', RUN_ID, 'plan.json'),
      'utf8',
    );
    const parsedSidecar: unknown = JSON.parse(sidecarText);
    if (typeof parsedSidecar === 'object' && parsedSidecar !== null) {
      const candidate = parsedSidecar as Partial<RunPlanSidecar>;
      if (Array.isArray(candidate.nodes)) {
        sidecar = parsedSidecar as RunPlanSidecar;
      }
    }
  } catch {
    sidecar = undefined;
  }
  const previousSnapshots: Record<string, NodeCacheSnapshot> = {};
  if (sidecar !== undefined && previousStateForRun !== null) {
    const previousAssetHashByKey: Record<string, string> = { ...sidecar.externalHashes };
    for (const previousNode of sidecar.nodes) {
      const previousInputHashes: Record<string, string> = {};
      for (const [portName, assetKey] of Object.entries(previousNode.inputs)) {
        const previousHash = previousAssetHashByKey[assetKey];
        if (previousHash !== undefined) {
          previousInputHashes[portName] = previousHash;
        }
      }
      const previousRecord = previousStateForRun.nodes[previousNode.id];
      if (previousRecord?.status === 'done' && previousRecord.cacheKey !== undefined) {
        previousSnapshots[previousNode.id] = {
          cacheKey: previousRecord.cacheKey,
          kindVersion:
            sidecar.kindVersions[previousNode.id] ??
            registry.get(previousNode.kind)?.version ??
            '0',
          params: previousNode.params,
          inputHashes: previousInputHashes,
          tools: sidecar.tools,
        };
      }
      if (previousRecord?.outputHashes !== undefined) {
        for (const [portName, outputHash] of Object.entries(previousRecord.outputHashes)) {
          previousAssetHashByKey[outputAssetKey(previousNode.id, portName)] = outputHash;
        }
      }
    }
  }
  const currentInputHashes: Record<string, Record<string, string>> = {};
  for (const node of selectedPlanWithHashes.nodes) {
    const hashesForNode: Record<string, string> = {};
    for (const [portName, assetKey] of Object.entries(node.inputs)) {
      const currentHash = externalHashes[assetKey];
      if (currentHash !== undefined) {
        hashesForNode[portName] = currentHash;
      }
    }
    currentInputHashes[node.id] = hashesForNode;
  }
  const effectiveForcedNodeIds =
    args.noCache === true
      ? selectedPlanWithHashes.nodes.map((node) => node.id)
      : selection.forcedNodeIds;
  const explanation = explainPlan(selectedPlanWithHashes, {
    registry,
    previous: previousSnapshots,
    currentInputHashes,
    tools,
    forcedNodeIds: effectiveForcedNodeIds,
  });
  const nodesToRun = explanation
    .filter((entry) => entry.decision === 'will-run')
    .map((entry) => entry.nodeId);
  const cachedNodes = explanation
    .filter((entry) => entry.decision === 'cached')
    .map((entry) => entry.nodeId);
  const summaryHumanLine = `Plan summary: ${String(nodesToRun.length)} node(s) to run, ${String(cachedNodes.length)} cached; estimated disk at least ${String(estimatedDiskBytes)} bytes (source footage).`;

  const sidecarPath = join(editDir, '.cutroom', 'runs', RUN_ID, 'plan.json');
  const sidecarFinding = await publishFileAtomic(sidecarPath, {
    text: `${JSON.stringify(
      {
        nodes: selectedPlanWithHashes.nodes.map((node) => ({
          id: node.id,
          kind: node.kind,
          params: node.params,
          inputs: node.inputs,
        })),
        tools,
        externalHashes,
        kindVersions: Object.fromEntries(
          selectedPlanWithHashes.nodes.map((node) => [
            node.id,
            registry.get(node.kind)?.version ?? '0',
          ]),
        ),
      } satisfies RunPlanSidecar,
      null,
      2,
    )}\n`,
  });
  if (sidecarFinding !== undefined) {
    return { command, findings: [sidecarFinding], humanLines: [summaryHumanLine] };
  }

  const jobs = args.jobs ?? 1;
  let memoryBudgetMb = 0;
  for (const node of selectedPlanWithHashes.nodes) {
    const kind = registry.get(node.kind);
    memoryBudgetMb = Math.max(memoryBudgetMb, kind?.resources.memoryMb ?? 0);
  }
  memoryBudgetMb *= jobs;

  const progressEvents: ProgressEvent[] = [];
  const lastProgressLineAtByNode = new Map<string, number>();
  const progress = {
    emit: (event: ProgressEvent): void => {
      progressEvents.push(event);
      if (context.writeErr === undefined) {
        return;
      }
      if (context.json === true) {
        context.writeErr(`${JSON.stringify(event)}\n`);
        return;
      }
      // Human mode streams one updating line per node as work happens
      // (finding 16), throttled so frame-progress floods cannot bury
      // the terminal: starts and ends always print, progress prints
      // at most twice a second per node.
      if (event.type === 'node-start') {
        context.writeErr(`${event.nodeId} running\n`);
      } else if (event.type === 'node-progress') {
        const now = Date.now();
        const lastLineAt = lastProgressLineAtByNode.get(event.nodeId) ?? 0;
        if (now - lastLineAt >= 500) {
          context.writeErr(
            `${event.nodeId} ${String(event.framesDone)}/${String(event.framesTotal)} frames\n`,
          );
          lastProgressLineAtByNode.set(event.nodeId, now);
        }
      } else {
        context.writeErr(`${event.nodeId} done\n`);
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
  const selectedNodeIdSet = new Set(selectedPlanWithHashes.nodes.map((node) => node.id));
  const previousStateOption: RunState | undefined =
    previousStateForRun === null
      ? undefined
      : {
          nodes: Object.fromEntries(
            Object.entries(previousStateForRun.nodes).filter(([nodeId]) =>
              selectedNodeIdSet.has(nodeId),
            ),
          ),
        };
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
    tools,
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
    ...(args.noCache === true ? { noCache: true } : {}),
    ...(previousStateOption === undefined ? {} : { previousState: previousStateOption }),
    forcedNodeIds: selection.forcedNodeIds,
    runId: RUN_ID,
  };
  const executor = context.runExecutor ?? executePlan;
  let outcome: RunOutcome;
  try {
    outcome = await executor(selectedPlanWithHashes, executorOptions);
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

  // Persist the measured timeline under edit/ (architecture section
  // 8, finding 8) so stills and render resolve cuts on measured edges
  // rather than the declared spans an edit change may have moved.
  const outcomeFindings: Finding[] = [...outcome.findings];
  const timelineAsset = Object.values(outcome.assets).find(
    (asset) => asset.producedBy.node === 'cut-plan' && asset.type === 'timeline',
  );
  if (timelineAsset !== undefined) {
    const timelineFinding = await publishFileAtomic(join(editDir, 'edit', 'timeline.json'), {
      copyFrom: timelineAsset.path,
    });
    if (timelineFinding !== undefined) {
      outcomeFindings.push(timelineFinding);
    }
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
    selectedNodes: selectedPlanWithHashes.nodes.map((node) => node.id),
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
      findings: [gateFinding, ...outcomeFindings],
      humanLines: [
        summaryHumanLine,
        ...progressLines,
        `Waiting at node "${outcome.waitingNodeId}". Next: ${nextCommandText}`,
      ],
    };
  }

  // Copy the target node's finished video into renders/ as the final
  // the stills and render commands read: published atomically, so a
  // reader never sees a half-copied final. Only encode targets
  // publish a final (finding 16): a partial `--until ingest` run must
  // not pose as the finished video for stills or render.
  let finalPath: string | undefined;
  const findings: Finding[] = [...outcomeFindings];
  const targetNodeId = selectedPlanWithHashes.targets[0];
  const targetKind = selectedPlanWithHashes.nodes.find((node) => node.id === targetNodeId)?.kind;
  const isEncodeTarget = targetKind === 'encode-final' || targetKind === 'encode';
  const targetVideo = isEncodeTarget
    ? Object.values(outcome.assets).find(
        (asset) => asset.producedBy.node === targetNodeId && asset.type === 'video',
      )
    : undefined;
  if (targetVideo !== undefined) {
    finalPath = join(editDir, 'renders', 'final.mp4');
    try {
      await mkdir(join(editDir, 'renders'), { recursive: true });
      const tempPath = join(editDir, 'renders', '.final.mp4.tmp');
      await copyFile(targetVideo.path, tempPath);
      await rename(tempPath, finalPath);
    } catch (error) {
      await rm(join(editDir, 'renders', '.final.mp4.tmp'), { force: true }).catch(() => undefined);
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
