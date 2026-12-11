import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

import {
  alignNode,
  audioChainNode,
  captionsNode,
  cutPlanNode,
  cutReelNode,
  encodeFinalNode,
  exportQaNode,
  hashFileSha256,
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
import type { Preset } from '@cutroom/schema';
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
 * Warning code for a story node kind with no implementation yet that
 * this run passes through unchanged (fix round, finding 3): emitted by
 * the run command itself per skipped kind, so it survives node caching.
 */
const PASS_THROUGH_WARNING_CODE = 'CR-W4308';
/**
 * Warning code for a preset camera anchor the compiled punch cannot
 * honour yet (fix round, finding 7): the base story preset sets
 * `camera.anchor: head`, and compiled shots anchor on the centre.
 * Anchor only: layouts never warn, because both base presets always
 * ship their empty layout ids (round 4, finding 3).
 */
const CAMERA_ANCHOR_WARNING_CODE = 'CR-W4309';
/** Finding code for a pass-through kind the preset or edit requests. */
const PASS_THROUGH_REQUESTED_CODE = 'CR-E4401';
/** Finding code for an internal pass-through wiring failure. */
const INTERNAL_ERROR_CODE = 'CR-E0003';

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
    // Only CutroomError reaches users (quality section 1), even for this
    // internal wiring failure; CR-E0003 names it without a stack trace.
    throw new CutroomError(
      finding(INTERNAL_ERROR_CODE, {
        message: `Planned kind "${plannedKind.kind}" has no ports to pass through.`,
        hint: 'This is an internal Cutroom error; rerun with --debug and report what you ran.',
        data: { kind: plannedKind.kind },
      }),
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
        throw new CutroomError(
          finding(INTERNAL_ERROR_CODE, {
            message: `Pass-through kind "${plannedKind.kind}" has no input "${inputName}".`,
            hint: 'This is an internal Cutroom error; rerun with --debug and report what you ran.',
            data: { kind: plannedKind.kind, input: inputName },
          }),
        );
      }
      ctx.log.info(
        `Node kind "${plannedKind.kind}" is not implemented yet; passing its input through unchanged (story v0).`,
      );
      // IO failures surface as the CR-E8004 class used across this file,
      // never as a bare Error the executor would misreport (finding 13).
      let hashed: { sha256: string; bytes: number };
      const outputPath = join(ctx.tmpDir, `output${extname(input.path) || '.bin'}`);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await copyFile(input.path, outputPath);
        hashed = await hashFileSha256(outputPath);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CutroomError(
          finding(FILE_IO_CODE, {
            message: `Pass-through kind "${plannedKind.kind}" could not copy its input to ${outputPath}: ${detail}`,
            hint: 'Check the run folders are writable and have enough free space, then run again.',
            location: { file: outputPath },
            data: { path: outputPath, kind: plannedKind.kind },
          }),
          { cause: error },
        );
      }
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
 * The implemented node kinds a real run executes, shared by
 * {@link buildRunRegistry} and the pass-through detection below so the
 * two cannot drift apart on what counts as implemented.
 */
const RUN_REAL_KINDS = [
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
  const realKinds = RUN_REAL_KINDS;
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
 * Tests whether one kind in a run registry is a story pass-through: a
 * planned kind (version `0` in {@link plannedRegistry}) that the story
 * registry lifts to a copying kind, excluding the implemented kinds.
 * Reels never pass through, so their planned kinds stay version `0`.
 *
 * @param kindName - Kind name to test.
 * @param registry - The run registry under test.
 * @returns True when executing the kind would only copy its input.
 */
function isPassThroughKind(kindName: string, registry: NodeKindRegistry): boolean {
  if (RUN_REAL_KINDS.some((kind) => kind.kind === kindName)) {
    return false;
  }
  const plannedKind = plannedRegistry.get(kindName);
  const effectiveKind = registry.get(kindName);
  return (
    plannedKind?.version === '0' && effectiveKind !== undefined && effectiveKind.version !== '0'
  );
}

/**
 * Tests whether one preset key path was set beyond the base preset: the
 * base layers are named `base` or `base/<kind>`, a creator layer carries
 * the preset name, and edit overrides carry `edit`. A base value is the
 * v0 expectation a warning covers; a beyond-base value is an explicit
 * request (fix round, finding 3, mirroring the compiler's camera rule).
 *
 * @param origin - Per-key-path layer origins of the resolved preset.
 * @param keyPath - Key path to test, such as `sound.voice.clean`.
 * @returns True when a non-base layer set the key path.
 */
function presetKeySetBeyondBase(
  origin: Readonly<Record<string, string>>,
  keyPath: string,
): boolean {
  const layer = origin[keyPath];
  return layer !== undefined && layer !== 'base' && !layer.startsWith('base/');
}

/**
 * Tests whether the preset or edit actually requests the processing of
 * one pass-through kind (fix round, finding 3): a creator or edit layer
 * naming the kind's engine or look, matte switched on, or an edit music
 * bed or sound effect the pass-through would silently drop. Base preset
 * defaults alone never request: they are what the warning covers until
 * each kind's own task lands its implementation.
 *
 * @param kindName - Pass-through kind name.
 * @param editPayload - The edit's sound and cue payloads, when declared.
 * @param presetValue - Effective preset values for the kind's keys.
 * @param origin - Per-key-path layer origins of the resolved preset.
 * @returns True when skipping the kind would drop requested work.
 */
function passThroughProcessingRequested(
  kindName: string,
  editPayload: {
    sound?: { bed?: unknown; sfx?: readonly unknown[] | undefined } | undefined;
    cues?: readonly unknown[] | undefined;
  },
  presetValue: Preset,
  origin: Readonly<Record<string, string>>,
): boolean {
  const editSound = editPayload.sound;
  switch (kindName) {
    case 'voice-clean': {
      const cleanEngine = presetValue.sound?.voice.clean;
      return (
        cleanEngine !== undefined &&
        cleanEngine !== '' &&
        cleanEngine !== 'none' &&
        presetKeySetBeyondBase(origin, 'sound.voice.clean')
      );
    }
    case 'grade': {
      const grade = presetValue.grade;
      const lookRequested =
        grade !== undefined &&
        (grade.lut !== null ||
          grade.look !== null ||
          (grade.input !== 'auto' && grade.input !== ''));
      return (
        lookRequested &&
        (presetKeySetBeyondBase(origin, 'grade.lut') ||
          presetKeySetBeyondBase(origin, 'grade.look') ||
          presetKeySetBeyondBase(origin, 'grade.input'))
      );
    }
    case 'camera':
      return (
        presetKeySetBeyondBase(origin, 'camera.drift.rate') ||
        presetKeySetBeyondBase(origin, 'camera.drift.cap')
      );
    case 'matte':
    case 'head-track':
      return presetValue.matte?.enabled === true;
    case 'music':
      return editSound?.bed !== undefined;
    case 'sfx':
      return (editSound?.sfx?.length ?? 0) > 0;
    case 'cues':
      // Declared cues would vanish with the pass-through (round 3,
      // finding 2): any cue in the edit requests the cues kind.
      return (editPayload.cues?.length ?? 0) > 0;
    case 'compose-layers':
    case 'render-layer':
    case 'composite':
      // The HyperFrames compose chain only runs when the caption
      // engine asks for it beyond the base preset (round 3, finding
      // 2); the base story engine alone warns instead of refusing.
      return (
        presetValue.captions?.engine === 'hyperframes' &&
        presetKeySetBeyondBase(origin, 'captions.engine')
      );
    case 'voice-enhance':
    case 'tighten':
    case 'base':
    case 'reframe':
    case 'overlay':
      // Decided (round 3, finding 2): no preset or edit schema key
      // requests these kinds. There is no voice-enhance engine key
      // (only `sound.voice.clean`), no tighten/base/reframe switch
      // (`cut.*` is honoured by the real cut-plan, the format by
      // punch/encode-final), and the compiler emits no overlay card
      // or timing (the real overlay node needs a card input the
      // planned ports do not carry). With no expressible request,
      // they warn-and-pass-through like the base defaults; when a
      // schema key or compiler wiring lands for one, it must join
      // the requested check above in the same change.
      return false;
    default:
      return false;
  }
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
 * Boundary schema for the plan sidecar file (fix round, finding 11):
 * file data is parsed with zod at the file edge before any entry is
 * trusted, so a malformed entry reads as no previous run instead of
 * throwing a bare TypeError out of the command.
 */
const RunPlanSidecarSchema = z.strictObject({
  nodes: z.array(
    z.strictObject({
      id: z.string().min(1),
      kind: z.string().min(1),
      params: z.unknown(),
      inputs: z.record(z.string(), z.string()),
    }),
  ),
  tools: z.record(z.string(), z.string()),
  externalHashes: z.record(z.string(), z.string()),
  kindVersions: z.record(z.string(), z.string()),
});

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
 * Removes a just-published final video as the rollback for a failed
 * timeline publish (round 3, finding 4): a new final beside the old
 * timeline is exactly the mismatch the together-only publish exists
 * to prevent. A removal failure is never swallowed (round 4,
 * finding 2): it returns a `CR-E8004` finding and the file stays in
 * place, so the caller keeps reporting the remaining final path
 * instead of clearing it and hiding the mismatch.
 *
 * @param finalPath - The published final video to remove.
 * @returns The removal failure finding, or undefined when the final is gone.
 */
export async function removePublishedFinal(finalPath: string): Promise<Finding | undefined> {
  try {
    await rm(finalPath, { force: true });
    return undefined;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return finding(FILE_IO_CODE, {
      message: `The just-published final video at ${finalPath} could not be removed after its timeline publish failed: ${detail}`,
      hint: `Remove ${finalPath} manually, then run again; until then the final beside the still-current timeline may not match it.`,
      location: { file: finalPath },
      data: { path: finalPath, reason: 'final-rollback-failed' },
    });
  }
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

  // Story pass-through kinds copy their input unchanged (fix round,
  // finding 3): warn once per skipped kind from the run command itself,
  // computed from the selected plan on every invocation, so the warning
  // survives node caching and reuse. When the preset or edit actually
  // requests a skipped kind's processing, refuse with CR-E4401 before
  // any work starts instead of delivering an unprocessed story as if
  // it were finished.
  const passThroughWarnings: Finding[] = [];
  const requestedPassThroughFindings: Finding[] = [];
  for (const node of selectedPlan.nodes) {
    if (!isPassThroughKind(node.kind, registry)) {
      continue;
    }
    if (
      passThroughProcessingRequested(
        node.kind,
        edit,
        resolution.resolved.value,
        resolution.resolved.origin,
      )
    ) {
      requestedPassThroughFindings.push(
        finding(PASS_THROUGH_REQUESTED_CODE, {
          message: `Node kind "${node.kind}" is planned but not implemented yet, and the preset or edit requests its processing.`,
          hint: `Implement node kind "${node.kind}" in its own task before running this plan, or remove the request for it from the preset or edit.`,
          location: { node: node.id },
          data: { kind: node.kind, node: node.id },
        }),
      );
    } else {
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
  if (planHasPunch && presetCamera !== undefined && presetCamera.anchor !== 'centre') {
    passThroughWarnings.push(
      finding(CAMERA_ANCHOR_WARNING_CODE, {
        message: `Preset camera anchor "${presetCamera.anchor}" is not honoured yet; compiled shots anchor on the centre.`,
        hint: 'Set camera.anchor to centre in the preset to silence this, or continue with centre framing.',
        location: { keyPath: 'camera.anchor' },
        data: { anchor: presetCamera.anchor },
      }),
    );
  }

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
    // Never overwrite an existing head-track file (fix round, finding
    // 7): a real track a user or a future node placed there must
    // survive every run; the centre dummy is only a first-run stand-in.
    if (!existsSync(headTrackPath)) {
      await writeFile(headTrackPath, DUMMY_HEAD_TRACK_JSON, 'utf8');
    }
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
    return {
      command,
      findings: [...passThroughWarnings, sidecarFinding],
      humanLines: [summaryHumanLine],
    };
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
        findings: [...passThroughWarnings, error.finding],
        humanLines: [summaryHumanLine, ...progressHumanLines(progressEvents)],
      };
    }
    throw error;
  }

  // Pass-through warnings ride along on every outcome path below, so a
  // skipped kind is visible even when every node came from the cache.
  const outcomeFindings: Finding[] = [...passThroughWarnings, ...outcome.findings];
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

  // Copy the encode node's finished video into renders/ as the final
  // the stills and render commands read: published atomically, so a
  // reader never sees a half-copied final. The encode asset publishes
  // whenever an encode node is in the selected plan and the outcome is
  // error-free (fix round, findings 1 and 2): the default story target
  // is export-qa, which sits behind encode-final in the plan, while a
  // partial `--until ingest` slice carries no encode node and still
  // publishes nothing. An outcome with error findings (a failed QA
  // gate included) publishes no final.
  let finalPath: string | undefined;
  const findings: Finding[] = [...outcomeFindings];
  const encodeNode = selectedPlanWithHashes.nodes.find(
    (node) => node.kind === 'encode-final' || node.kind === 'encode',
  );
  const encodeVideo =
    encodeNode !== undefined && outcomeErrorFree
      ? Object.values(outcome.assets).find(
          (asset) => asset.producedBy.node === encodeNode.id && asset.type === 'video',
        )
      : undefined;
  let finalPublished = false;
  if (encodeVideo !== undefined) {
    finalPath = join(editDir, 'renders', 'final.mp4');
    try {
      await mkdir(join(editDir, 'renders'), { recursive: true });
      const tempPath = join(editDir, 'renders', '.final.mp4.tmp');
      await copyFile(encodeVideo.path, tempPath);
      await rename(tempPath, finalPath);
      finalPublished = true;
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

  // Persist the measured timeline under edit/ (architecture section 8,
  // old finding 8) only together with the final publish above (fix
  // round, finding 5): stills and render resolve cuts on measured
  // edges, so a partial or failed run must never leave a new timeline
  // describing an old final.
  if (finalPublished) {
    const timelineAsset = Object.values(outcome.assets).find(
      (asset) => asset.producedBy.node === 'cut-plan' && asset.type === 'timeline',
    );
    if (timelineAsset !== undefined) {
      const timelineFinding = await publishFileAtomic(join(editDir, 'edit', 'timeline.json'), {
        copyFrom: timelineAsset.path,
      });
      if (timelineFinding !== undefined) {
        findings.push(timelineFinding);
        // Roll the just-published final back (round 3, finding 4): a
        // new final beside the old timeline is exactly the mismatch
        // the together-only publish exists to prevent, and a removed
        // final must not be reported. A failed removal surfaces as
        // CR-E8004 (round 4, finding 2) and keeps the remaining
        // finalPath reported, so the mismatch stays visible.
        if (finalPath !== undefined) {
          const rollbackFinding = await (context.removePublishedFinal ?? removePublishedFinal)(
            finalPath,
          );
          if (rollbackFinding !== undefined) {
            findings.push(rollbackFinding);
          } else {
            finalPath = undefined;
            finalPublished = false;
          }
        }
      }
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
