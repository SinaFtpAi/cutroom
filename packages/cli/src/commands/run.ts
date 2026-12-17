import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  CutwrightError,
  FileLocks,
  IssueStore,
  compile,
  executePlan,
  explainPlan,
  finding,
  fontManifestForDir,
  loadRunState,
  outputAssetKey,
  rateFromFps,
  resolveFontsDir,
  selectTargets,
  summarizePlan,
} from '@cutwright/core';
import type {
  CompileOptions,
  ExecutePlanOptions,
  Finding,
  LockHandle,
  Logger,
  Locks,
  NodeCacheSnapshot,
  ProgressEvent,
  RunOutcome,
  RunState,
} from '@cutwright/core';

import type { CommandContext, CommandOutcome } from '../render.js';
import { installFontsFinding, loadEditWithSegments, locateEditTarget } from './lint.js';
import { resolveAssetTarget } from './plan.js';
import { findWorkspace, loadBlockManifestsForCompile, resolveNamedPreset } from './preset.js';
import { validateFromAncestors } from './run-ancestors.js';
import { prepareRunInputs } from './run-inputs.js';
import {
  buildRunRegistry,
  isPassThroughKind,
  passThroughProcessingRequested,
  toolVersions,
} from './run-registry.js';
import {
  CAMERA_ANCHOR_WARNING_CODE,
  FILE_IO_CODE,
  HUMAN_GATE_INFO_CODE,
  PASS_THROUGH_REQUESTED_CODE,
  PASS_THROUGH_WARNING_CODE,
  PATH_NOT_FOUND_CODE,
  PROGRESS_REPAINT_INTERVAL_MS,
  RUN_ARGUMENT_CODE,
  RUN_ID,
  USAGE_FINDING_CODE,
} from './run-shared.js';
import {
  RunPlanSidecarSchema,
  editedTimelineSeconds,
  estimateRunSeconds,
  formatProgressUpdate,
  progressHumanLines,
  publishFileAtomic,
} from './run-support.js';
import type { RunPlanSidecar } from './run-support.js';

export { RUN_IMPLEMENTED_KIND_NAMES, buildRunRegistry } from './run-registry.js';

/**
 * Runs `cutwright run [path] [--until <node>] [--from <node>] [--force
 * <node>] [--jobs N] [--no-cache]`: loads and compiles the edit,
 * prints the plan summary (nodes to run, cached, estimated time and
 * estimated disk from the source footage size), executes the selected
 * plan with a progress sink, and copies the finished video into
 * `renders/`. At a human gate the outcome exits 3 with the exact next
 * command.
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
    /**
     * Render profile (task P8.08, audit #5b M4): `draft` compiles
     * the reel `encode` node at proxy scale, `final` at the preset
     * size. Defaults to `final`, the behaviour every caller had
     * before profiles were wired through the CLI.
     */
    profile?: string;
  },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'run';
  if (args.profile !== undefined && args.profile !== 'draft' && args.profile !== 'final') {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Unknown render profile '${args.profile}'.`,
          hint: 'Pass --profile with one of draft or final.',
          data: { profile: args.profile },
        }),
      ],
    };
  }
  // Programmatic job counts validate before anything is located or
  // loaded (finding 13); the `--jobs` token itself is validated as a
  // positive safe decimal integer in `main` before this is called.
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
  const loadedEdit = loadEditWithSegments(located.editFile, context.env);
  if (!loadedEdit.ok) {
    return { command, findings: loadedEdit.findings };
  }
  const { edit, editDir } = loadedEdit;

  // The edit run lock is held from resume-state validation through
  // final publication (findings 3 and 5): a second run on this edit
  // refuses CR-E4301 instead of racing state reads, ancestor
  // validation or the generation-pointer flip. The executor receives
  // a re-entrant view of this same lock, so its own run-lock
  // acquisition neither self-refuses nor releases it early.
  const editLocks: Locks = context.locks ?? new FileLocks();
  let editLockHandle: LockHandle;
  try {
    editLockHandle = await editLocks.acquireRunLock(
      editDir,
      context.signal ?? new AbortController().signal,
    );
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  try {
    return await (async (): Promise<CommandOutcome> => {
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
      // Configured install fonts folder (task P14.08):
      // CUTWRIGHT_FONTS_DIR wins over the checkout's assets/fonts.
      const fontsDir = resolveFontsDir(context.repoRoot, context.env);
      if (resolution.resolved.value.captions?.engine === 'libass') {
        const fontsFinding = installFontsFinding(fontsDir);
        if (fontsFinding !== undefined) {
          return { command, findings: [fontsFinding] };
        }
      }

      // Tool fingerprint, effective rate and font manifest are decided
      // once, before compilation (finding 11): the same values feed the
      // compiler (libass font manifest in the encode params), the plan
      // explanation, ancestor cache-key recomputation and the executor.
      const tools = toolVersions(context.repoRoot);
      const rate = rateFromFps(resolution.resolved.value.format?.fps ?? 30);
      const fontsManifest = fontManifestForDir(fontsDir);

      let compiledPlan;
      try {
        const compileOptions: CompileOptions = {
          editDir,
          fontsDir,
          fontsManifest,
          builtinBlocksDir: join(context.repoRoot, 'blocks'),
          // Loaded block manifests for the cues node (finding 1):
          // discovery lives in graphics, so the CLI boundary loads
          // them here and the compiler emits them into cues params.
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
          // Task P8.08 (audit #5b M4): the CLI profile reaches the
          // compiler, which resolves the `encode` node params from
          // it; unset keeps the compile default (`final`).
          ...(args.profile === undefined
            ? {}
            : { renderProfile: args.profile as 'draft' | 'final' }),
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
                  .filter(
                    ([nodeId, record]) => record.status === 'done' && plannedNodeIds.has(nodeId),
                  )
                  .map(([nodeId]) => nodeId);
        } catch (error) {
          if (error instanceof CutwrightError) {
            return { command, findings: [error.finding] };
          }
          throw error;
        }
      }

      // Story and YouTube runs finish at export QA because the review
      // tail kinds are planned placeholders. Explicit `--until`
      // always wins; reels keep the full-plan target.
      const effectiveUntil =
        args.until ??
        ((edit.kind === 'story' || edit.kind === 'youtube') &&
        compiledPlan.nodes.some((node) => node.id === 'export-qa')
          ? 'export-qa'
          : undefined);
      // Asset-key targets resolve to their producing node before
      // selection (finding 13), for --until, --from and --force alike.
      const resolvedUntil =
        effectiveUntil === undefined ? undefined : resolveAssetTarget(compiledPlan, effectiveUntil);
      const resolvedFrom =
        args.from === undefined ? undefined : resolveAssetTarget(compiledPlan, args.from);
      const resolvedForce =
        args.force === undefined ? undefined : resolveAssetTarget(compiledPlan, args.force);
      let selection;
      try {
        selection = selectTargets(compiledPlan, {
          ...(resolvedUntil === undefined ? {} : { until: resolvedUntil }),
          ...(resolvedFrom === undefined ? {} : { from: resolvedFrom }),
          ...(resolvedForce === undefined ? {} : { force: resolvedForce }),
          satisfiedNodeIds,
        });
      } catch (error) {
        if (error instanceof CutwrightError) {
          return { command, findings: [error.finding] };
        }
        throw error;
      }
      const selectedPlan = selection.plan;
      const registry = buildRunRegistry(edit.kind);

      // Pass-through kinds copy their input unchanged (fix round,
      // finding 3): warn once per skipped kind from the run command itself,
      // computed from the selected plan on every invocation, so the warning
      // survives node caching and reuse. When the preset or edit actually
      // requests a skipped kind's processing, refuse with CR-E4401 before
      // any work starts instead of delivering an unprocessed video as if
      // it were finished.
      const passThroughWarnings: Finding[] = [];
      const requestedPassThroughFindings: Finding[] = [];
      for (const node of selectedPlan.nodes) {
        const passThrough = isPassThroughKind(node.kind, registry);
        // A planned multi-port kind (the P6.09 story music build, for
        // example) cannot be passed through unchanged, but a request
        // for its processing still refuses before execution instead of
        // failing mid-run at the executor.
        const plannedOnly = node.kind === 'music' && registry.get(node.kind)?.version === '0';
        if (!passThrough && !plannedOnly) {
          continue;
        }
        const requested = passThroughProcessingRequested(node.kind, edit);
        if (requested) {
          requestedPassThroughFindings.push(
            finding(PASS_THROUGH_REQUESTED_CODE, {
              message: `Node kind "${node.kind}" is planned but not implemented yet, and the preset or edit requests its processing.`,
              hint: `Implement node kind "${node.kind}" in its own task before running this plan, or remove the request for it from the preset or edit.`,
              location: { node: node.id },
              data: { kind: node.kind, node: node.id },
            }),
          );
        } else if (passThrough) {
          passThroughWarnings.push(
            finding(PASS_THROUGH_WARNING_CODE, {
              message: `Node kind "${node.kind}" is not implemented yet; the run passes its input through unchanged.`,
              hint: `The finished video will not have the processing node kind "${node.kind}" would add; implement the kind in its own task to get the real result.`,
              location: { node: node.id },
              data: { kind: node.kind, node: node.id },
            }),
          );
        }
      }
      if (requestedPassThroughFindings.length > 0) {
        return { command, findings: [...passThroughWarnings, ...requestedPassThroughFindings] };
      }
      // The compiled punch anchors on the centre until the head-track work
      // lands (fix round, finding 7): warn whenever the effective preset
      // anchor is not the centre and a punch node is in the selected plan
      // (a partial `--until ingest` slice frames nothing, so it stays
      // silent). A beyond-base anchor request already refused at compile
      // time; this covers the base preset's own value. Layouts alone
      // never warn (round 3, finding 6): both base presets always ship
      // the empty F/S layout ids, so warning on layouts would fire on
      // every ordinary run; the warning data therefore names only the
      // anchor (round 4, finding 3).
      const presetCamera = resolution.resolved.value.camera;
      const planHasPunch = selectedPlan.nodes.some((node) => node.kind === 'punch');
      if (planHasPunch && presetCamera?.anchor !== undefined && presetCamera.anchor !== 'centre') {
        passThroughWarnings.push(
          finding(CAMERA_ANCHOR_WARNING_CODE, {
            message: `Preset camera anchor "${presetCamera.anchor}" is not honoured yet; compiled shots anchor on the centre.`,
            hint: 'Set camera.anchor to centre in the preset to silence this, or continue with centre framing.',
            location: { keyPath: 'camera.anchor' },
            data: { anchor: presetCamera.anchor },
          }),
        );
      }

      const preparedInputs = await prepareRunInputs({
        edit,
        editDir,
        editFile: located.editFile,
        selectedPlan,
      });
      if (!preparedInputs.ok) {
        return { command, findings: preparedInputs.findings };
      }
      const { inputAssets, externalHashes, sourceHashesById, estimatedDiskBytes } =
        preparedInputs.inputs;

      // `--from` ancestors are revalidated topologically under the edit
      // lock before execution; see validateFromAncestors.
      let ancestorFindings: Finding[] = [];
      if (resolvedFrom !== undefined && previousStateForRun !== null) {
        const ancestorValidation = await validateFromAncestors({
          editDir,
          resolvedFrom,
          previousStateForRun,
          compiledPlan,
          registry,
          inputAssets,
          sourceHashesById,
          tools,
          rate,
        });
        if (!ancestorValidation.ok) {
          return { command, findings: [...passThroughWarnings, ancestorValidation.finding] };
        }
        ancestorFindings = ancestorValidation.ancestorFindings;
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
      // input hashes, kind versions and tools. The tool fingerprint
      // probed before compilation folds into both keys.
      if (previousStateForRun === null) {
        try {
          previousStateForRun = await loadRunState(editDir, RUN_ID);
        } catch (error) {
          if (error instanceof CutwrightError) {
            return { command, findings: [error.finding] };
          }
          throw error;
        }
      }
      let sidecar: RunPlanSidecar | undefined;
      try {
        const sidecarText = await readFile(
          join(editDir, '.cutwright', 'runs', RUN_ID, 'plan.json'),
          'utf8',
        );
        const parsedSidecar: unknown = JSON.parse(sidecarText);
        const validatedSidecar = RunPlanSidecarSchema.safeParse(parsedSidecar);
        if (validatedSidecar.success) {
          sidecar = validatedSidecar.data;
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
        rate,
        forcedNodeIds: effectiveForcedNodeIds,
      });
      const nodesToRun = explanation
        .filter((entry) => entry.decision === 'will-run')
        .map((entry) => entry.nodeId);
      const cachedNodes = explanation
        .filter((entry) => entry.decision === 'cached')
        .map((entry) => entry.nodeId);
      // Task P6.09 + P7.07: the summary names the heavy steps, peak
      // per-process reservation with jobs-aware budget, and the lower-bound
      // time estimate before any work starts.
      const jobs = args.jobs ?? 1;
      const planSummary = summarizePlan(selectedPlanWithHashes, registry);
      const memoryBudgetMb = planSummary.estimatedMemoryMb * jobs;
      const heavyKinds = [...new Set(planSummary.heavySteps.map((step) => step.kind))];
      const heavySummary = `${String(planSummary.heavySteps.length)} heavy step(s): ${heavyKinds.join(', ') || 'none'}`;
      const estimatedSeconds = estimateRunSeconds(
        nodesToRun.length,
        editedTimelineSeconds(edit.segments),
      );
      const summaryHumanLine = `Plan summary: ${String(nodesToRun.length)} node(s) to run, ${String(cachedNodes.length)} cached; ${heavySummary}; peak memory ${String(planSummary.estimatedMemoryMb)} MB (budget ${String(memoryBudgetMb)} MB at ${String(jobs)} job(s)); estimated time at least ${String(estimatedSeconds)}s; estimated disk at least ${String(estimatedDiskBytes)} bytes (source footage).`;
      const summaryPayload = {
        nodesToRun,
        cached: cachedNodes,
        estimatedSeconds,
        estimatedDiskBytes,
        heavySteps: planSummary.heavySteps,
        estimatedMemoryMb: planSummary.estimatedMemoryMb,
        estimatedTimeSeconds: planSummary.estimatedTimeSeconds,
        memoryBudgetMb,
      };
      // The summary is emitted before any execution starts (finding
      // 14): human mode streams it to stderr ahead of progress lines,
      // JSON mode as one structured stderr event, while stdout stays
      // reserved for the single final envelope.
      if (context.writeErr !== undefined) {
        if (context.json === true) {
          context.writeErr(`${JSON.stringify({ type: 'plan-summary', ...summaryPayload })}\n`);
        } else {
          context.writeErr(`${summaryHumanLine}\n`);
        }
      }

      const sidecarPath = join(editDir, '.cutwright', 'runs', RUN_ID, 'plan.json');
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
        return {
          command,
          findings: [...passThroughWarnings, sidecarFinding],
        };
      }

      const progressEvents: ProgressEvent[] = [];
      const lastProgressLineAtByNode = new Map<string, number>();
      const progressStartedAtByNode = new Map<string, number>();
      // Human progress may leave one carriage-returned line open with no
      // trailing newline. Track which node owns that slot so another node's
      // event terminates it first instead of writing over its text, and so
      // failure, abort or normal completion always closes it before the
      // outcome renders.
      let openProgressNodeId: string | undefined;
      const terminateOpenProgressLine = (): void => {
        if (openProgressNodeId !== undefined && context.writeErr !== undefined) {
          context.writeErr('\n');
        }
        openProgressNodeId = undefined;
      };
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
          // Human mode repaints one updating line per node as work happens
          // (finding 16, quality section 2 rule 5): starts and ends always
          // print, progress repaints at most twice a second with a carriage
          // return so it stays on the same line, and node-end overwrites
          // that line with the done line. When concurrent nodes interleave,
          // switching nodes terminates the open line first so no node's
          // progress overwrites another node's slot.
          if (event.type === 'node-start') {
            terminateOpenProgressLine();
            progressStartedAtByNode.set(event.nodeId, Date.now());
            context.writeErr(`${event.nodeId} running\n`);
          } else if (event.type === 'node-progress') {
            const now = Date.now();
            const lastLineAt = lastProgressLineAtByNode.get(event.nodeId) ?? 0;
            if (now - lastLineAt >= PROGRESS_REPAINT_INTERVAL_MS) {
              if (openProgressNodeId !== event.nodeId) {
                terminateOpenProgressLine();
              }
              context.writeErr(
                `\r${formatProgressUpdate(event, progressStartedAtByNode.get(event.nodeId), now)}`,
              );
              openProgressNodeId = event.nodeId;
              lastProgressLineAtByNode.set(event.nodeId, now);
            }
          } else {
            progressStartedAtByNode.delete(event.nodeId);
            if (openProgressNodeId === event.nodeId) {
              context.writeErr(`\r${event.nodeId} done\n`);
            } else {
              terminateOpenProgressLine();
              context.writeErr(`\r${event.nodeId} done\n`);
            }
            openProgressNodeId = undefined;
          }
        },
      };
      const closeProgressLine = (): void => {
        terminateOpenProgressLine();
      };
      const silentLog: Logger = {
        debug: (): void => undefined,
        info: (): void => undefined,
        warn: (): void => undefined,
        error: (): void => undefined,
      };
      // The executor sees the full previous state plus record
      // preservation (finding 3): nodes outside this slice keep their
      // records in the persisted state instead of being erased, while
      // in-plan reuse still requires a matching recomputed cache key.
      const previousStateOption: RunState | undefined = previousStateForRun ?? undefined;
      // Re-entrant view of the edit lock this command already holds: the
      // executor's own run-lock acquisition returns a no-op handle, and
      // its release never frees the command's lock before publication.
      const executorLocks: Locks = {
        acquireHeavy: (signal) => editLocks.acquireHeavy(signal),
        acquireGpu: (signal) => editLocks.acquireGpu(signal),
        acquireRunLock: () =>
          Promise.resolve({ path: editLockHandle.path, release: () => Promise.resolve() }),
      };
      const executorOptions: ExecutePlanOptions = {
        registry,
        editDir,
        workDir: join(editDir, '.cutwright', 'runs', RUN_ID, 'work'),
        inputAssets,
        cacheRootDir: join(editDir, '.cutwright', 'cache'),
        jobs,
        memoryBudgetMb,
        rate,
        log: silentLog,
        progress,
        tools,
        locks: executorLocks,
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
        ...(args.noCache === true ? { noCache: true } : {}),
        // Issue capture (task P7.09 step 4): the executor records its
        // failure events into the workspace issues file through this
        // sink, fingerprinted with the edit's preset family. Without
        // a workspace the run records nothing (the edit-only folder
        // has no issues file to append to).
        ...(workspaceLoad.ok
          ? {
              issueSink: {
                record: (event: Parameters<IssueStore['append']>[0]): Promise<void> =>
                  new IssueStore(workspaceLoad.workspace.dir).append(event),
              },
              presetFamily: edit.preset,
            }
          : {}),
        ...(previousStateOption === undefined
          ? {}
          : { previousState: previousStateOption, preservePreviousRecords: true }),
        forcedNodeIds: selection.forcedNodeIds,
        runId: RUN_ID,
      };
      const executor = context.runExecutor ?? executePlan;
      let outcome: RunOutcome;
      try {
        outcome = await executor(selectedPlanWithHashes, executorOptions);
      } catch (error) {
        closeProgressLine();
        if (error instanceof CutwrightError) {
          return {
            command,
            findings: [...passThroughWarnings, error.finding],
            humanLines: [...progressHumanLines(progressEvents)],
          };
        }
        throw error;
      }
      // The executor emits no node-end on failure or abort; close any open
      // progress line before findings or the outcome are rendered.
      closeProgressLine();

      // Pass-through warnings ride along on every outcome path below, so a
      // skipped kind is visible even when every node came from the cache.
      const outcomeFindings: Finding[] = [
        ...passThroughWarnings,
        ...ancestorFindings,
        ...outcome.findings,
      ];
      const outcomeErrorFree = outcomeFindings.every((item) => item.severity !== 'error');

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
        summary: summaryPayload,
        selectedNodes: selectedPlanWithHashes.nodes.map((node) => node.id),
        state: statusByNode,
        assets,
      };
      const progressLines = progressHumanLines(progressEvents);

      if (outcome.exitCode === 3 && outcome.waitingNodeId !== undefined) {
        const nextCommandText = `cutwright run ${editDir}`;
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
            ...progressLines,
            `Waiting at node "${outcome.waitingNodeId}". Next: ${nextCommandText}`,
          ],
        };
      }

      // Stage the finished video and the measured timeline together in
      // one new generation folder, then publish them through the single
      // atomic pointer flip (finding 5): readers resolve
      // `renders/current.json` once and always pair one run's video with
      // that same run's timeline. A staging failure anywhere before the
      // flip removes the new generation folder and leaves the previous
      // pointer — the last good pair — untouched. Prefer the chaptered
      // video when the selected plan includes chapters. An explicit
      // `--until encode-final` still publishes that encode. A slice
      // without a final video node or with error findings publishes nothing.
      let finalPath: string | undefined;
      const findings: Finding[] = [...outcomeFindings];
      const finalVideoNode =
        selectedPlanWithHashes.nodes.find((node) => node.kind === 'chapters') ??
        selectedPlanWithHashes.nodes.find(
          (node) => node.kind === 'encode-final' || node.kind === 'encode',
        );
      const finalVideo =
        finalVideoNode !== undefined && outcomeErrorFree
          ? Object.values(outcome.assets).find(
              (asset) => asset.producedBy.node === finalVideoNode.id && asset.type === 'video',
            )
          : undefined;
      if (finalVideo !== undefined) {
        const generationId = randomUUID();
        const generationDir = join(editDir, 'renders', 'generations', generationId);
        const generationFinalPath = join(generationDir, 'final.mp4');
        const timelineAsset = Object.values(outcome.assets).find(
          (asset) => asset.producedBy.node === 'cut-plan' && asset.type === 'timeline',
        );
        try {
          await mkdir(generationDir, { recursive: true });
          const stagedFinalPath = join(generationDir, '.final.mp4.tmp');
          await copyFile(finalVideo.path, stagedFinalPath);
          await rename(stagedFinalPath, generationFinalPath);
          if (timelineAsset !== undefined) {
            const stagedTimelinePath = join(generationDir, '.timeline.json.tmp');
            await copyFile(timelineAsset.path, stagedTimelinePath);
            await rename(stagedTimelinePath, join(generationDir, 'timeline.json'));
          }
          const pointer = {
            generation: generationId,
            finalPath: `renders/generations/${generationId}/final.mp4`,
            ...(timelineAsset === undefined
              ? {}
              : { timelinePath: `renders/generations/${generationId}/timeline.json` }),
          };
          const pointerFinding = await publishFileAtomic(join(editDir, 'renders', 'current.json'), {
            text: `${JSON.stringify(pointer, null, 2)}\n`,
          });
          if (pointerFinding !== undefined) {
            findings.push(pointerFinding);
            await rm(generationDir, { recursive: true, force: true }).catch(() => undefined);
          } else {
            finalPath = generationFinalPath;
          }
        } catch (error) {
          await rm(generationDir, { recursive: true, force: true }).catch(() => undefined);
          const detail = error instanceof Error ? error.message : String(error);
          findings.push(
            finding(FILE_IO_CODE, {
              message: `The run finished but its final video could not be published to ${generationFinalPath}: ${detail}`,
              hint: 'Check the renders folder exists, is writable and has enough free space.',
              location: { file: generationFinalPath },
              data: { path: generationFinalPath },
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
          ...progressLines,
          ...(finalPath === undefined ? [] : [`Final video: ${finalPath}`]),
        ],
      };
    })();
  } finally {
    await editLockHandle.release().catch(() => undefined);
  }
}
