import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { ContentStore, cacheKey, finding, outputAssetKey } from '@cutwright/core';
import type {
  Asset,
  Finding,
  NodeKindRegistry,
  Plan,
  PortInputHash,
  Rate,
  RunState,
} from '@cutwright/core';
import { hashFileSha256 } from '@cutwright/nodes';

import { RUN_ID, STALE_ANCESTOR_CODE } from './run-shared.js';

export interface ValidateAncestorsOptions {
  /** Edit folder holding the run state and content store. */
  editDir: string;
  /** Resolved `--from` node id. */
  resolvedFrom: string;
  /** Previous run state to validate against. */
  previousStateForRun: RunState;
  /** Compiled plan carrying node specs and edges. */
  compiledPlan: Plan;
  /** Run registry for kind lookup. */
  registry: NodeKindRegistry;
  /** Input assets to extend with verified ancestor outputs. */
  inputAssets: Record<string, Asset>;
  /** Source id to content hash. */
  sourceHashesById: Record<string, string>;
  /** Tool versions folded into cache keys. */
  tools: Record<string, string>;
  /** Effective timeline rate. */
  rate: Rate;
}

export type AncestorValidation =
  { ok: true; ancestorFindings: Finding[] } | { ok: false; finding: Finding };

export async function validateFromAncestors(
  options: ValidateAncestorsOptions,
): Promise<AncestorValidation> {
  const {
    editDir,
    resolvedFrom,
    previousStateForRun,
    compiledPlan,
    registry,
    inputAssets,
    sourceHashesById,
    tools,
    rate,
  } = options;
  const ancestorFindings: Finding[] = [];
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
  const runWorkDir = join(editDir, '.cutwright', 'runs', RUN_ID, 'work');
  const contentStore = new ContentStore(join(editDir, '.cutwright', 'cache'));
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
      const resolvedRecordedPath = recordedPath === undefined ? undefined : resolve(recordedPath);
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
      ok: false,
      finding: finding(STALE_ANCESTOR_CODE, {
        message: `Ancestor "${staleAncestorId}" of --from "${resolvedFrom}" is stale: ${staleReason}.`,
        hint: `Run the plan from "${staleAncestorId}" (or without --from) so the ancestor is rebuilt from current inputs.`,
        location: { node: staleAncestorId },
        data: { node: staleAncestorId, from: resolvedFrom, reason: staleReason },
      }),
    };
  }
  return { ok: true, ancestorFindings };
}
