import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { CutwrightError, NodeKindRegistry, finding, plannedRegistry } from '@cutwright/core';
import type { AnyNodeKind, Asset, NodeContext, NodeKind, PortType } from '@cutwright/core';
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
  encodeFinalNode,
  encodeNode,
  exportQaNode,
  finishNode,
  gradeNode,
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
  hashFileSha256,
} from '@cutwright/nodes';
import { z } from 'zod';

import { FILE_IO_CODE, INTERNAL_ERROR_CODE } from './run-shared.js';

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
    // Only CutwrightError reaches users (quality section 1), even for this
    // internal wiring failure; CR-E0003 names it without a stack trace.
    throw new CutwrightError(
      finding(INTERNAL_ERROR_CODE, {
        message: `Planned kind "${plannedKind.kind}" has no ports to pass through.`,
        hint: 'This is an internal Cutwright error; rerun with --debug and report what you ran.',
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
        throw new CutwrightError(
          finding(INTERNAL_ERROR_CODE, {
            message: `Pass-through kind "${plannedKind.kind}" has no input "${inputName}".`,
            hint: 'This is an internal Cutwright error; rerun with --debug and report what you ran.',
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
        throw new CutwrightError(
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
  // P6.09 reel wiring: every implemented reel kind from @cutwright/nodes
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
 * from `@cutwright/nodes` over the planned placeholders for the kinds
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
export function isPassThroughKind(kindName: string, registry: NodeKindRegistry): boolean {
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
export function passThroughProcessingRequested(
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
 * @param repoRoot - Cutwright checkout root holding `py/`.
 * @returns Tool name to version line, for executor and plan explain.
 */
export function toolVersions(repoRoot: string): Record<string, string> {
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
