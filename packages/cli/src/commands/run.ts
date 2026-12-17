import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';

import {
  alignNode,
  audioChainNode,
  baseNode,
  cameraNode,
  captionsNode,
  chaptersNode,
  composeLayersNode,
  compositeNode,
  cuesNode,
  cutPlanNode,
  cutReelNode,
  encodeNode,
  encodeFinalNode,
  exportQaNode,
  finishNode,
  gradeNode,
  hashFileSha256,
  headTrackNode,
  ingestNode,
  loudnessNode,
  matchTakesNode,
  matteNode,
  mixNode,
  musicNode,
  overlayNode,
  picksNode,
  punchNode,
  reframeNode,
  renderLayerNode,
  sfxNode,
  thumbnailNode,
  tightenNode,
  transcribeNode,
  voiceCleanNode,
  voiceEnhanceNode,
} from '@cutroom/nodes';
import {
  ContentStore,
  CutroomError,
  FileLocks,
  IssueStore,
  HEAD_TRACK_ASSET_KEY,
  MUSIC_BED_ASSET_KEY,
  OVERLAY_CARD_ASSET_KEY,
  NodeKindRegistry,
  cacheKey,
  compile,
  executePlan,
  explainPlan,
  finding,
  fontManifestForDir,
  summarizePlan,
  loadRunState,
  outputAssetKey,
  plannedRegistry,
  rateFromFps,
  resolveFontsDir,
  selectTargets,
  sourceAssetKey,
  sourceAudioAssetKey,
} from '@cutroom/core';
import type {
  AnyNodeKind,
  Asset,
  CompileOptions,
  ExecutePlanOptions,
  Finding,
  LockHandle,
  Logger,
  Locks,
  NodeContext,
  NodeKind,
  NodeCacheSnapshot,
  PortInputHash,
  PortType,
  ProgressEvent,
  RunOutcome,
  RunState,
} from '@cutroom/core';
import { z } from 'zod';

import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace, loadBlockManifestsForCompile, resolveNamedPreset } from './preset.js';
import { installFontsFinding, loadEditWithSegments, locateEditTarget } from './lint.js';
import { resolveAssetTarget } from './plan.js';

/** Finding code for a run target path or source file that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for an invalid run option, such as a job count below one. */
const RUN_ARGUMENT_CODE = 'CR-E4305';
/** Finding code for a malformed command line (the frozen usage code). */
const USAGE_FINDING_CODE = 'CR-E8001';
/**
 * Finding code for a `--from` ancestor whose recomputed cache key no
 * longer matches its recorded key (or whose output bytes no longer
 * verify): the same target-invalid code graph selection raises for
 * unsatisfied ancestors, so a stale slice reads as one refusal.
 */
const STALE_ANCESTOR_CODE = 'CR-E4204';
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
 * Minimum gap between two human progress repaints of one node, in
 * milliseconds, so frame callbacks cannot bury the terminal while the
 * line still updates at most twice a second (quality section 2 rule 5).
 */
const PROGRESS_REPAINT_INTERVAL_MS = 500;

/**
 * Coarse pre-run time allowances for the plan summary (quality section 2
 * rule 4): a fixed cost per node plus half the edited timeline length.
 * Bench-calibrated ETAs live in the server scheduler (P9.04); this floor
 * tells a user the order of magnitude before heavy work starts.
 */
const ESTIMATE_SECONDS_PER_NODE = 2;
/** Seconds of estimate added per second of edited timeline. */
const ESTIMATE_SECONDS_PER_TIMELINE_SECOND = 0.5;

/**
 * Sums the source seconds of every edit segment, for the coarse pre-run
 * estimate. Non-array segments (an unresolved external file path) count
 * as zero so the summary never invents a duration.
 *
 * @param segments - The edit's segment list, when loaded as an array.
 * @returns Total edited duration in seconds.
 */
function editedTimelineSeconds(segments: unknown): number {
  if (!Array.isArray(segments)) {
    return 0;
  }
  let total = 0;
  for (const segment of segments) {
    if (typeof segment === 'object' && segment !== null) {
      const record = segment as { in?: unknown; out?: unknown };
      if (typeof record.in === 'number' && typeof record.out === 'number') {
        total += Math.max(0, record.out - record.in);
      }
    }
  }
  return total;
}

/**
 * Establishes a coarse pre-run time estimate in whole seconds from the
 * number of nodes that will run and the edited timeline length. A run
 * where every selected node is cached does no work, so its estimate is
 * exactly zero; otherwise node work and timeline work are counted
 * separately before summing.
 *
 * @param nodesToRunCount - Nodes the plan will actually run.
 * @param timelineSeconds - Total edited duration in seconds.
 * @returns The estimated run time in seconds, or 0 when no node will run.
 */
function estimateRunSeconds(nodesToRunCount: number, timelineSeconds: number): number {
  if (nodesToRunCount <= 0) {
    return 0;
  }
  const nodeWorkSeconds = nodesToRunCount * ESTIMATE_SECONDS_PER_NODE;
  const timelineWorkSeconds = timelineSeconds * ESTIMATE_SECONDS_PER_TIMELINE_SECOND;
  return Math.max(0, Math.round(nodeWorkSeconds + timelineWorkSeconds));
}

/**
 * Formats the ETA suffix of one human progress line from the elapsed
 * time and frames completed so far. With no elapsed time (including a
 * zero or negative reading) or completed frame yet the estimate is
 * unknown rather than a misleading zero.
 *
 * @param framesDone - Frames finished so far.
 * @param framesTotal - Total frames expected.
 * @param startedAtMs - When the node started, epoch milliseconds.
 * @param nowMs - Current epoch milliseconds.
 * @returns The `ETA <n>s` or `ETA unknown` text.
 */
function progressEtaText(
  framesDone: number,
  framesTotal: number,
  startedAtMs: number | undefined,
  nowMs: number,
): string {
  if (framesDone <= 0 || startedAtMs === undefined) {
    return 'ETA unknown';
  }
  const elapsedSeconds = (nowMs - startedAtMs) / 1000;
  if (elapsedSeconds <= 0) {
    return 'ETA unknown';
  }
  const remainingFrames = Math.max(0, framesTotal - framesDone);
  const etaSeconds = Math.max(0, Math.round(elapsedSeconds * (remainingFrames / framesDone)));
  return `ETA ${String(etaSeconds)}s`;
}

/**
 * Formats one human progress update as the single updating line of a
 * node: node id, frames done of total, and ETA (quality section 2 rule
 * 5). No trailing newline is included so a carriage return repaints it.
 *
 * @param event - Progress event carrying node id and frame counts.
 * @param startedAtMs - When the node started, epoch milliseconds.
 * @param nowMs - Current epoch milliseconds.
 * @returns The line text without a newline.
 */
function formatProgressUpdate(
  event: ProgressEvent,
  startedAtMs: number | undefined,
  nowMs: number,
): string {
  const framesDone = event.framesDone ?? 0;
  const framesTotal = event.framesTotal ?? 0;
  const etaText = progressEtaText(framesDone, framesTotal, startedAtMs, nowMs);
  return `${event.nodeId} ${String(framesDone)}/${String(framesTotal)} frames, ${etaText}`;
}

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
  // The real finish kind (task P6.11): compile plans it only when the
  // preset sets a look.finish key, so registering it here makes that
  // look reach the picture instead of stopping at a planned placeholder
  // or passing through untouched (audit #2 M2).
  finishNode,
  headTrackNode,
  captionsNode,
  audioChainNode,
  // The real profile encode (task P8.08, audit #5b M4): compiled
  // reel plans carry its params, so a reel tail encodes for real
  // instead of stopping at the planned placeholder.
  encodeNode,
  encodeFinalNode,
  chaptersNode,
  thumbnailNode,
  exportQaNode,
  // P6.09 reel wiring: every implemented reel kind from @cutroom/nodes
  // is registered so a compiled reel plan executes its real node
  // instead of stopping at a planned placeholder (fix round, finding
  // 1). Only the absent P6.07/P6.08 review-tail kinds stay planned.
  matchTakesNode,
  picksNode,
  voiceCleanNode,
  voiceEnhanceNode,
  tightenNode,
  gradeNode,
  baseNode,
  matteNode,
  cameraNode,
  reframeNode,
  cuesNode,
  composeLayersNode,
  renderLayerNode,
  overlayNode,
  sfxNode,
  mixNode,
  loudnessNode,
  compositeNode,
];

/**
 * Implemented kinds registered only for reel runs (task P6.09): the
 * music build feeds the reel mix tail, while a story still treats its
 * music kind as a planned pass-through placeholder until the story
 * sound path lands (the P4.02-style refusal test pins that contract).
 */
const RUN_REEL_ONLY_KINDS = [musicNode];

/** Names of the implemented kinds in {@link RUN_REAL_KINDS} and the reel-only kinds. */
export const RUN_IMPLEMENTED_KIND_NAMES: ReadonlySet<string> = new Set(
  [...RUN_REAL_KINDS, ...RUN_REEL_ONLY_KINDS].map((kind) => kind.kind),
);

/**
 * Builds the registry a real run executes: the implemented node kinds
 * from `@cutroom/nodes` over the planned placeholders for the kinds
 * whose tasks have not landed. A planned kind stops the run with
 * CR-E4401 naming it, instead of fabricating output - except on
 * stories and YouTube edits, where single-port planned kinds pass through
 * unchanged so the finish (audio-chain to export QA) can complete
 * (fix round, findings 1-2). Reels keep the honest stop: their
 * planned kinds (matte, grade, base) change the picture.
 *
 * @param editKind - Edit kind being run, when known.
 * @returns The run registry.
 */
export function buildRunRegistry(editKind?: string): NodeKindRegistry {
  const realKinds =
    editKind === 'story' || editKind === 'youtube'
      ? RUN_REAL_KINDS
      : [...RUN_REAL_KINDS, ...RUN_REEL_ONLY_KINDS];
  const realKindNames = new Set(realKinds.map((kind) => kind.kind));
  const plannedKinds = plannedRegistry.list().filter((kind) => !realKindNames.has(kind.kind));
  const effectivePlanned =
    editKind === 'story' || editKind === 'youtube'
      ? plannedKinds.map((kind) => {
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
 * Tests whether one kind in a run registry is a pass-through: a
 * planned kind (version `0` in {@link plannedRegistry}) that the run
 * registry lifts to a copying kind, excluding the implemented kinds.
 * Reels never pass through, so their planned kinds stay version `0`.
 *
 * @param kindName - Kind name to test.
 * @param registry - The run registry under test.
 * @returns True when executing the kind would only copy its input.
 */
function isPassThroughKind(kindName: string, registry: NodeKindRegistry): boolean {
  // A real kind executes, so it never passes through, including the
  // reel-only music build registered beside the shared kinds (P6.09).
  if (RUN_IMPLEMENTED_KIND_NAMES.has(kindName)) {
    return false;
  }
  const plannedKind = plannedRegistry.get(kindName);
  const effectiveKind = registry.get(kindName);
  return (
    plannedKind?.version === '0' && effectiveKind !== undefined && effectiveKind.version !== '0'
  );
}

/**
 * Tests whether the edit requests processing of one planned pass-through
 * kind (fix round, finding 3). Every implemented reel kind is real now
 * (P6.09 fix round, finding 1), so only the story music build remains
 * planned and its bed request is the one request the pass-through would
 * silently drop.
 *
 * @param kindName - Planned pass-through kind name.
 * @param editPayload - The edit's sound payload, when declared.
 * @returns True when skipping the kind would drop requested work.
 */
function passThroughProcessingRequested(
  kindName: string,
  editPayload: {
    sound?: { bed?: unknown; sfx?: readonly unknown[] | undefined } | undefined;
  },
): boolean {
  if (kindName === 'music') {
    return editPayload.sound?.bed !== undefined;
  }
  return false;
}

/**
 * Captures the tool versions folded into every cache key (fix round,
 * findings 5 and 11): an ffmpeg or bridge-environment upgrade must
 * miss the cache exactly like a params change. The bridge fingerprint
 * names the environment the Python tools actually resolve through —
 * `uv run --frozen --project py/tools/<tool> python` — never the
 * system `python3`: the `uv` version line, the version of the
 * interpreter `uv python find` resolves for the workspace, and the
 * SHA-256 of `py/uv.lock` (the resolved dependency set). Each probe
 * is best-effort: a missing tool records `unknown`, and the nodes
 * needing it fail on their own finding afterwards.
 *
 * @param repoRoot - Cutroom checkout root holding `py/`.
 * @returns Tool name to version line, for executor and plan explain.
 */
function toolVersions(repoRoot: string): Record<string, string> {
  const probeLine = (command: string, args: readonly string[], cwd?: string): string => {
    try {
      const result = spawnSync(command, [...args], {
        encoding: 'utf8',
        timeout: 10_000,
        ...(cwd === undefined ? {} : { cwd }),
      });
      const firstLine = (result.stdout.split('\n')[0] ?? '').trim();
      return firstLine === '' ? 'unknown' : firstLine;
    } catch {
      return 'unknown';
    }
  };
  const resolvedPythonPath = probeLine('uv', ['python', 'find'], join(repoRoot, 'py'));
  const bridgePython =
    resolvedPythonPath === 'unknown' ? 'unknown' : probeLine(resolvedPythonPath, ['--version']);
  let bridgeLockSha256 = 'unknown';
  try {
    bridgeLockSha256 = createHash('sha256')
      .update(readFileSync(join(repoRoot, 'py', 'uv.lock')))
      .digest('hex');
  } catch {
    bridgeLockSha256 = 'unknown';
  }
  return {
    ffmpeg: probeLine('ffmpeg', ['-version']),
    uv: probeLine('uv', ['--version']),
    bridgePython,
    bridgeLockSha256,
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
 * Runs `cutroom run [path] [--until <node>] [--from <node>] [--force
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
    if (error instanceof CutroomError) {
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
      // CUTROOM_FONTS_DIR wins over the checkout's assets/fonts.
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
                  .filter(
                    ([nodeId, record]) => record.status === 'done' && plannedNodeIds.has(nodeId),
                  )
                  .map(([nodeId]) => nodeId);
        } catch (error) {
          if (error instanceof CutroomError) {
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
        if (error instanceof CutroomError) {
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
        // The music-source external the music build's audio port reads
        // (task P6.09): resolve the edit's bed path and hash its bytes
        // so the prepared bed and mix cache keys follow the file. Only
        // a slice that keeps the music build or the mix needs the file:
        // a partial run before the sound tail must not fail on a bed it
        // never reads.
        const bedPath = edit.sound?.bed?.path;
        const selectedPlanNeedsMusicBed = selectedPlan.nodes.some(
          (node) => node.kind === 'music' || node.kind === 'mix',
        );
        if (bedPath !== undefined && selectedPlanNeedsMusicBed) {
          const resolvedBedPath = isAbsolute(bedPath) ? bedPath : join(editDir, bedPath);
          if (!existsSync(resolvedBedPath)) {
            return {
              command,
              findings: [
                finding(PATH_NOT_FOUND_CODE, {
                  message: `Music bed was not found: ${resolvedBedPath}.`,
                  hint: 'Place the music bed file at that path, or fix sound.bed.path in edit.yaml.',
                  location: { file: resolvedBedPath, keyPath: 'sound.bed.path' },
                  data: { path: resolvedBedPath },
                }),
              ],
            };
          }
          const bedHash = await hashFileSha256(resolvedBedPath);
          inputAssets[MUSIC_BED_ASSET_KEY] = {
            key: MUSIC_BED_ASSET_KEY,
            type: 'audio',
            path: resolvedBedPath,
            sha256: bedHash.sha256,
            bytes: bedHash.bytes,
            producedBy: { node: 'run-external', kind: 'external', kindVersion: '1', inputs: [] },
          };
          externalHashes[MUSIC_BED_ASSET_KEY] = bedHash.sha256;
        }
        // The overlay card external the overlay node's `card` port
        // reads (finding 3): resolve the edit's `overlay.card` path
        // and hash its bytes so the overlay cache key follows the
        // image. Only a slice keeping the overlay node needs it.
        const overlayCardPath = edit.overlay?.card;
        const selectedPlanNeedsOverlayCard = selectedPlan.nodes.some(
          (node) => node.kind === 'overlay',
        );
        if (overlayCardPath !== undefined && selectedPlanNeedsOverlayCard) {
          const resolvedCardPath = isAbsolute(overlayCardPath)
            ? overlayCardPath
            : join(editDir, overlayCardPath);
          if (!existsSync(resolvedCardPath)) {
            return {
              command,
              findings: [
                finding(PATH_NOT_FOUND_CODE, {
                  message: `Overlay card was not found: ${resolvedCardPath}.`,
                  hint: 'Place the card image at that path, or fix overlay.card in edit.yaml.',
                  location: { file: resolvedCardPath, keyPath: 'overlay.card' },
                  data: { path: resolvedCardPath },
                }),
              ],
            };
          }
          const cardHash = await hashFileSha256(resolvedCardPath);
          inputAssets[OVERLAY_CARD_ASSET_KEY] = {
            key: OVERLAY_CARD_ASSET_KEY,
            type: 'image',
            path: resolvedCardPath,
            sha256: cardHash.sha256,
            bytes: cardHash.bytes,
            producedBy: { node: 'run-external', kind: 'external', kindVersion: '1', inputs: [] },
          };
          externalHashes[OVERLAY_CARD_ASSET_KEY] = cardHash.sha256;
        }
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

      // `--from` ancestors are revalidated topologically under the edit
      // lock (finding 3): every ancestor of the resolved `--from` node
      // must be recorded done, its recomputed cache key (current params
      // with source hashes, current inputs, tools, effective rate) must
      // equal the recorded key, and every recorded output must still
      // hash to its recorded SHA-256 inside the work folder — a tampered
      // or missing file is rematerialized from the content-store blob
      // when one verifies. The first stale ancestor refuses the slice
      // before the executor runs; validated ancestors replay the
      // findings they raised when they first ran.
      const ancestorFindings: Finding[] = [];
      if (resolvedFrom !== undefined && previousStateForRun !== null) {
        const predecessorsByNodeId = new Map<string, string[]>();
        for (const node of compiledPlan.nodes) {
          predecessorsByNodeId.set(node.id, []);
        }
        for (const [fromNodeId, toNodeId] of compiledPlan.edges) {
          predecessorsByNodeId.get(toNodeId)?.push(fromNodeId);
        }
        const ancestorNodeIds = new Set<string>();
        const pendingAncestorIds = [...(predecessorsByNodeId.get(resolvedFrom) ?? [])];
        for (const pendingNodeId of pendingAncestorIds) {
          if (ancestorNodeIds.has(pendingNodeId)) {
            continue;
          }
          ancestorNodeIds.add(pendingNodeId);
          pendingAncestorIds.push(...(predecessorsByNodeId.get(pendingNodeId) ?? []));
        }
        const runWorkDir = join(editDir, '.cutroom', 'runs', RUN_ID, 'work');
        const contentStore = new ContentStore(join(editDir, '.cutroom', 'cache'));
        const validatedAssetsByKey: Record<string, Asset> = { ...inputAssets };
        let staleAncestorId: string | undefined;
        let staleReason = '';
        for (const ancestorSpec of compiledPlan.nodes) {
          if (!ancestorNodeIds.has(ancestorSpec.id)) {
            continue;
          }
          const ancestorRecord = previousStateForRun.nodes[ancestorSpec.id];
          const ancestorKind = registry.get(ancestorSpec.kind);
          if (
            ancestorRecord?.status !== 'done' ||
            ancestorRecord.cacheKey === undefined ||
            ancestorKind === undefined
          ) {
            staleAncestorId = ancestorSpec.id;
            staleReason = 'it has no verified done record from a previous run';
            break;
          }
          const ancestorParams =
            (ancestorSpec.kind === 'cut-plan' || ancestorSpec.kind === 'cut-reel') &&
            typeof ancestorSpec.params === 'object' &&
            ancestorSpec.params !== null
              ? {
                  ...(ancestorSpec.params as Record<string, unknown>),
                  sourceHashes: sourceHashesById,
                }
              : ancestorSpec.params;
          // Mirrors the executor's key: (port, hash) pairs for the
          // required ports plus the optional ports the plan wires, in
          // alphabetical port order, then the gate file hash as an
          // extra input.
          const ancestorInputHashes: PortInputHash[] = [];
          const ancestorExtraHashes: string[] = [];
          let inputsKnown = true;
          const ancestorPortNames = [
            ...Object.keys(ancestorKind.inputs),
            ...Object.keys(ancestorKind.optionalInputs ?? {}).filter(
              (portName) => portName in ancestorSpec.inputs,
            ),
          ].sort();
          for (const portName of ancestorPortNames) {
            const assetKey = ancestorSpec.inputs[portName];
            const inputAsset = assetKey === undefined ? undefined : validatedAssetsByKey[assetKey];
            if (inputAsset === undefined || inputAsset.sha256 === '') {
              inputsKnown = false;
              break;
            }
            ancestorInputHashes.push({ portName, sha256: inputAsset.sha256 });
          }
          if (inputsKnown && ancestorKind.humanGate === true) {
            const choicesPathValue =
              typeof ancestorParams === 'object' && ancestorParams !== null
                ? (ancestorParams as { choicesPath?: unknown }).choicesPath
                : undefined;
            if (typeof choicesPathValue !== 'string' || choicesPathValue === '') {
              inputsKnown = false;
            } else {
              try {
                const choicesBytes = await readFile(choicesPathValue);
                ancestorExtraHashes.push(createHash('sha256').update(choicesBytes).digest('hex'));
              } catch {
                inputsKnown = false;
              }
            }
          }
          if (!inputsKnown) {
            staleAncestorId = ancestorSpec.id;
            staleReason = 'its inputs are not available from current files or validated ancestors';
            break;
          }
          const recomputedKey = cacheKey({
            kind: ancestorSpec.kind,
            kindVersion: ancestorKind.version,
            params: ancestorParams,
            inputs: ancestorInputHashes,
            ...(ancestorExtraHashes.length === 0 ? {} : { extraInputs: ancestorExtraHashes }),
            tools,
            rate,
          });
          if (recomputedKey !== ancestorRecord.cacheKey) {
            staleAncestorId = ancestorSpec.id;
            staleReason = 'its inputs, params, tools or rate changed since it ran';
            break;
          }
          let outputsVerified = true;
          const ancestorOutputAssets: Record<string, Asset> = {};
          for (const [portName, portType] of Object.entries(ancestorKind.outputs)) {
            const recordedHash = ancestorRecord.outputHashes?.[portName] ?? '';
            const recordedPath = ancestorRecord.outputPaths?.[portName];
            const resolvedRecordedPath =
              recordedPath === undefined ? undefined : resolve(recordedPath);
            const resolvedWorkDir = resolve(runWorkDir);
            const contained =
              resolvedRecordedPath !== undefined &&
              (resolvedRecordedPath === resolvedWorkDir ||
                resolvedRecordedPath.startsWith(`${resolvedWorkDir}${sep}`));
            if (recordedHash === '' || recordedPath === undefined || !contained) {
              outputsVerified = false;
              break;
            }
            let verifiedBytes: number | undefined;
            if (existsSync(recordedPath)) {
              try {
                const hashedOutput = await hashFileSha256(recordedPath);
                if (hashedOutput.sha256 === recordedHash) {
                  verifiedBytes = hashedOutput.bytes;
                }
              } catch {
                verifiedBytes = undefined;
              }
            }
            if (verifiedBytes === undefined) {
              const blob = await contentStore.getBlob(recordedHash).catch(() => null);
              if (blob !== null) {
                try {
                  await mkdir(join(recordedPath, '..'), { recursive: true });
                  const tempPath = `${recordedPath}.tmp-${String(process.pid)}`;
                  await copyFile(blob.path, tempPath);
                  await rename(tempPath, resolve(recordedPath));
                  const hashedOutput = await hashFileSha256(recordedPath);
                  if (hashedOutput.sha256 === recordedHash) {
                    verifiedBytes = hashedOutput.bytes;
                  }
                } catch {
                  verifiedBytes = undefined;
                }
              }
            }
            if (verifiedBytes === undefined) {
              outputsVerified = false;
              break;
            }
            ancestorOutputAssets[outputAssetKey(ancestorSpec.id, portName)] = {
              key: outputAssetKey(ancestorSpec.id, portName),
              type: portType,
              path: recordedPath,
              sha256: recordedHash,
              bytes: verifiedBytes,
              producedBy: {
                node: ancestorSpec.id,
                kind: ancestorSpec.kind,
                kindVersion: ancestorKind.version,
                inputs: [...Object.values(ancestorSpec.inputs)],
              },
            };
          }
          if (!outputsVerified) {
            staleAncestorId = ancestorSpec.id;
            staleReason = 'its recorded outputs are missing or no longer verify';
            break;
          }
          Object.assign(validatedAssetsByKey, ancestorOutputAssets);
          Object.assign(inputAssets, ancestorOutputAssets);
          for (const replayedFinding of ancestorRecord.findings ?? []) {
            ancestorFindings.push({ ...replayedFinding });
          }
        }
        if (staleAncestorId !== undefined) {
          return {
            command,
            findings: [
              ...passThroughWarnings,
              finding(STALE_ANCESTOR_CODE, {
                message: `Ancestor "${staleAncestorId}" of --from "${resolvedFrom}" is stale: ${staleReason}.`,
                hint: `Run the plan from "${staleAncestorId}" (or without --from) so the ancestor is rebuilt from current inputs.`,
                location: { node: staleAncestorId },
                data: { node: staleAncestorId, from: resolvedFrom, reason: staleReason },
              }),
            ],
          };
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
      // input hashes, kind versions and tools. The tool fingerprint
      // probed before compilation folds into both keys.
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
        workDir: join(editDir, '.cutroom', 'runs', RUN_ID, 'work'),
        inputAssets,
        cacheRootDir: join(editDir, '.cutroom', 'cache'),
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
        if (error instanceof CutroomError) {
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
