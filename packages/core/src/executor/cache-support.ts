import { resolve } from 'node:path';

import { cacheKey } from '../cache.js';
import type { ContentStore } from '../cache.js';
import type { Finding } from '../findings.js';
import { outputAssetKey } from '../graph.js';
import type { AnyNodeKind, Asset, NodeSpec, PortInputHash } from '../graph.js';
import type { NodeRunRecord } from '../runstate.js';
import type { Rate } from '../time.js';

import {
  gateFilePathFor,
  hashFile,
  isContainedIn,
  materializeBlob,
  pathExists,
  pathIsFile,
  publishedCachePath,
} from './helpers.js';

/**
 * Computes one node's current cache key from its parsed params, resolved
 * input hashes in alphabetical port order, any extra hashes its kind
 * supplies, its human-gate file hash when it is a gate, content hashes of
 * any param-referenced files, and the normalized execution rate.
 */
export interface CacheKeyContext {
  tools: Readonly<Record<string, string>>;
  normalizedRate: Rate;
  signal: AbortSignal;
}

export async function computeNodeCacheKey(
  spec: NodeSpec<unknown>,
  kindDefinition: AnyNodeKind,
  inputs: Record<string, Asset>,
  parsedParams: unknown,
  context: CacheKeyContext,
): Promise<string> {
  // Wired optional ports (the grade node's matte) are in the
  // resolved inputs, so they hash too; unwired ones are absent
  // from both sides, matching explainPlan.
  const sortedPortNames = Object.keys(inputs).sort();
  const inputHashes: PortInputHash[] = [];
  for (const portName of sortedPortNames) {
    const inputAsset = inputs[portName];
    if (inputAsset === undefined) {
      throw new Error(`internal error: no resolved input "${portName}" for node "${spec.id}"`);
    }
    // The port name hashes with the content hash: bare ordered
    // lists coincide when a different optional socket carries
    // the same content, which must never share a cache identity.
    inputHashes.push({ portName, sha256: inputAsset.sha256 });
  }
  const extraInputHashes: string[] = [];
  if (kindDefinition.cacheInputHashes !== undefined) {
    extraInputHashes.push(...(await kindDefinition.cacheInputHashes(parsedParams, inputs)));
  }
  if (kindDefinition.humanGate === true) {
    const gateFilePath = gateFilePathFor(kindDefinition, parsedParams);
    if (gateFilePath !== undefined) {
      extraInputHashes.push((await hashFile(gateFilePath, context.signal)).sha256);
    }
  }
  // Param-referenced files (findings 1 and 9): a kind may name
  // files only inside its params (cut-plan `sourcePath`s, a
  // libass `fontsDir`). Hash each distinct path by content so
  // replacing the file at the same path misses the cache; a
  // missing file fails here instead of silently reusing a stale
  // result measured from the old bytes. Extractor order matches
  // explainPlan.
  const paramFilePaths = [
    ...new Set(
      (kindDefinition.paramFilePaths?.(spec.params) ?? []).filter((entry) => entry !== ''),
    ),
  ];
  const paramFiles: { path: string; sha256: string }[] = [];
  for (const paramFilePath of paramFilePaths) {
    const hashed = await hashFile(paramFilePath, context.signal);
    paramFiles.push({ path: paramFilePath, sha256: hashed.sha256 });
  }
  return cacheKey({
    kind: spec.kind,
    kindVersion: kindDefinition.version,
    params: parsedParams,
    inputs: inputHashes,
    ...(extraInputHashes.length === 0 ? {} : { extraInputs: extraInputHashes }),
    tools: context.tools,
    rate: context.normalizedRate,
    ...(paramFiles.length === 0 ? {} : { paramFiles }),
  });
}

/** Dependencies of one node cache lookup. */
export interface LookupCacheContext {
  contentStore: ContentStore | undefined;
  noCache: boolean;
  forcedNodeIds: ReadonlySet<string>;
  workDir: string;
  signal: AbortSignal;
}

/**
 * Serves one node from the content store when its cache key has a stored
 * action, materializing each blob onto the node's published path so
 * consumers read the same file an executed run would leave.
 */
export async function lookupCacheForNode(
  spec: NodeSpec<unknown>,
  kindDefinition: AnyNodeKind,
  nodeCacheKey: string,
  context: LookupCacheContext,
): Promise<{ assets: Record<string, Asset>; findings: Finding[] } | null> {
  const { contentStore } = context;
  if (
    contentStore === undefined ||
    context.noCache ||
    !kindDefinition.deterministic ||
    kindDefinition.humanGate === true ||
    context.forcedNodeIds.has(spec.id)
  ) {
    return null;
  }
  return contentStore.withExclusiveLock(
    async () => {
      const entry = await contentStore.getAction(nodeCacheKey);
      if (entry === null) {
        return null;
      }
      const cachedAssets: Record<string, Asset> = {};
      for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
        const blobHash = entry.outputs[portName];
        if (blobHash === undefined) {
          return null;
        }
        const blob = await contentStore.getBlob(blobHash);
        if (blob === null) {
          return null;
        }
        const finalPath = await publishedCachePath(spec.id, portName, context.workDir);
        let publishedContentMatches = false;
        if (await pathExists(finalPath)) {
          const publishedHash = await hashFile(finalPath, context.signal);
          publishedContentMatches = publishedHash.sha256 === blobHash;
        }
        if (!publishedContentMatches) {
          await materializeBlob(blob.path, finalPath);
        }
        cachedAssets[portName] = {
          key: outputAssetKey(spec.id, portName),
          type: portType,
          path: finalPath,
          sha256: blobHash,
          bytes: blob.bytes,
          producedBy: {
            node: spec.id,
            kind: spec.kind,
            kindVersion: kindDefinition.version,
            inputs: [...Object.values(spec.inputs)],
          },
        };
      }
      return {
        assets: cachedAssets,
        findings: (entry.findings ?? []).map((item) => ({ ...item })),
      };
    },
    { signal: context.signal },
  );
}

/** Dependencies of one resumed-node validation. */
export interface ResumeValidationContext {
  forcedNodeIds: ReadonlySet<string>;
  noCache: boolean;
  workDir: string;
  contentStore: ContentStore | undefined;
  signal: AbortSignal;
  resolveInputs: (spec: NodeSpec<unknown>, kindDefinition: AnyNodeKind) => Record<string, Asset>;
  computeCacheKey: (
    spec: NodeSpec<unknown>,
    kindDefinition: AnyNodeKind,
    inputs: Record<string, Asset>,
  ) => Promise<string>;
}

/**
 * Validates nodes an earlier run recorded done: a record is reused only
 * when its cache key still equals the key computed from current inputs
 * and every recorded output file still hashes to its recorded content.
 */
export async function validateResumedOutputs(
  nodeId: string,
  spec: NodeSpec<unknown>,
  kindDefinition: AnyNodeKind,
  previousRecord: NodeRunRecord | undefined,
  context: ResumeValidationContext,
): Promise<{ previousRecord: NodeRunRecord; verifiedAssets: Record<string, Asset> } | null> {
  const { contentStore } = context;
  if (
    previousRecord?.status !== 'done' ||
    !kindDefinition.deterministic ||
    context.forcedNodeIds.has(nodeId) ||
    context.noCache
  ) {
    return null;
  }
  let inputs: Record<string, Asset>;
  try {
    inputs = context.resolveInputs(spec, kindDefinition);
  } catch {
    return null;
  }
  let verifiedAssets: Record<string, Asset> | null = null;
  try {
    const currentCacheKey = await context.computeCacheKey(spec, kindDefinition, inputs);
    if (previousRecord.cacheKey === currentCacheKey) {
      const candidateAssets: Record<string, Asset> = {};
      let allOutputsVerified = true;
      for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
        const recordedHash = previousRecord.outputHashes?.[portName];
        const candidatePath =
          previousRecord.outputPaths?.[portName] ??
          (await publishedCachePath(nodeId, portName, context.workDir));
        if (recordedHash === undefined) {
          allOutputsVerified = false;
          break;
        }
        const recordedBytes = previousRecord.outputBytes?.[portName];
        let hashedFile: { sha256: string; bytes: number } | undefined;
        if (await pathIsFile(candidatePath)) {
          hashedFile = await hashFile(candidatePath, context.signal);
          if (
            hashedFile.sha256 !== recordedHash ||
            (recordedBytes !== undefined && hashedFile.bytes !== recordedBytes)
          ) {
            hashedFile = undefined;
          }
        }
        if (
          hashedFile === undefined &&
          isContainedIn(candidatePath, context.workDir) &&
          contentStore !== undefined
        ) {
          // A missing or tampered published file restores its blob
          // from the content store when one is configured, so a
          // still-valid record reuses instead of rerunning.
          const blob = await contentStore.getBlob(recordedHash).catch(() => null);
          if (blob !== null) {
            await materializeBlob(blob.path, resolve(candidatePath));
            if (await pathIsFile(candidatePath)) {
              const restored = await hashFile(candidatePath, context.signal);
              if (
                restored.sha256 === recordedHash &&
                (recordedBytes === undefined || restored.bytes === recordedBytes)
              ) {
                hashedFile = restored;
              }
            }
          }
        }
        if (hashedFile === undefined) {
          allOutputsVerified = false;
          break;
        }
        candidateAssets[portName] = {
          key: outputAssetKey(nodeId, portName),
          type: portType,
          path: candidatePath,
          sha256: hashedFile.sha256,
          bytes: hashedFile.bytes,
          producedBy: {
            node: nodeId,
            kind: spec.kind,
            kindVersion: kindDefinition.version,
            inputs: [...Object.values(spec.inputs)],
          },
        };
      }
      if (allOutputsVerified) {
        verifiedAssets = candidateAssets;
      }
    }
  } catch {
    verifiedAssets = null;
  }
  if (verifiedAssets !== null) {
    return { previousRecord, verifiedAssets };
  }
  return null;
}
