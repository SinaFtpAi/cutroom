import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

import type { ContentStore } from '../cache.js';
import { CutwrightError } from '../findings.js';
import type { Finding } from '../findings.js';
import { outputAssetKey } from '../graph.js';
import type { AnyNodeKind, Asset, NodeSpec, PortType } from '../graph.js';

import { hashFile, isPathInsideDirectory, nodeFailedError, publishedFileName } from './helpers.js';

/**
 * One output of a node while it is published: where the node left it in
 * its temporary directory, where it lands in the work folder, and the
 * content hash and size the executor computed or stored for it.
 */
interface PublishedOutput {
  portName: string;
  portType: PortType;
  temporaryPath: string;
  /** Single encoded filename component inside the work folder. */
  finalName: string;
  finalPath: string;
  sha256: string;
  bytes: number;
}

/** Dependencies of one node output publication transaction. */
export interface PublishContext {
  workDir: string;
  contentStore: ContentStore | undefined;
  signal: AbortSignal;
}

/**
 * Publishes one executed node's outputs atomically as a set
 * (R5b P1 major 4): every port is hashed (into the content store
 * when configured, the action committed under the node's cache
 * key inside one cache lease), then all ports are staged into one
 * generated generation directory in the work folder, existing
 * final files move aside to a generated backup directory, and
 * only then does the generation land on the final names. Any
 * failure after staging removes the finals already placed and
 * restores the backups, so a failed node never leaves a partial
 * set of final outputs and never loses the previous set. Final
 * names are encoded single components, so they cannot escape the
 * work folder however hostile the node id or port name is.
 */
export async function publishOutputs(
  spec: NodeSpec<unknown>,
  kindDefinition: AnyNodeKind,
  result: Record<string, Asset>,
  temporaryDir: string,
  nodeCacheKey: string,
  nodeFindings: readonly Finding[],
  context: PublishContext,
): Promise<Record<string, Asset>> {
  const { contentStore, signal } = context;
  const resolvedTemporaryDir = resolve(temporaryDir);
  const resolvedWorkDir = resolve(context.workDir);
  const publishedOutputs: PublishedOutput[] = [];
  const outputHashes: Record<string, string> = {};

  /**
   * Validates, hashes and stages one returned output.
   *
   * @param portName - Output port being staged.
   * @param portType - Declared type of that port.
   */
  const stageOneOutput = async (portName: string, portType: PortType): Promise<void> => {
    const returnedAsset = result[portName];
    if (returnedAsset === undefined) {
      throw nodeFailedError(
        spec.id,
        new Error(`node "${spec.id}" did not return its declared output "${portName}"`),
      );
    }
    const temporaryPath = resolve(returnedAsset.path);
    if (
      temporaryPath !== resolvedTemporaryDir &&
      !temporaryPath.startsWith(`${resolvedTemporaryDir}${sep}`)
    ) {
      throw nodeFailedError(
        spec.id,
        new Error(
          `node "${spec.id}" returned output "${portName}" outside its temporary directory`,
        ),
      );
    }
    const finalName = publishedFileName(spec.id, portName, extname(temporaryPath));
    const finalPath = join(resolvedWorkDir, finalName);
    if (!isPathInsideDirectory(finalPath, resolvedWorkDir)) {
      throw nodeFailedError(
        spec.id,
        new Error(`node "${spec.id}" output "${portName}" would publish outside the work folder`),
      );
    }
    let sha256: string;
    let bytes: number;
    if (contentStore === undefined) {
      const hashedFile = await hashFile(temporaryPath, signal);
      sha256 = hashedFile.sha256;
      bytes = hashedFile.bytes;
    } else {
      const blob = await contentStore.putBlobFromFile(temporaryPath, {
        signal: signal,
      });
      sha256 = blob.sha256;
      bytes = blob.bytes;
    }
    outputHashes[portName] = sha256;
    publishedOutputs.push({
      portName,
      portType,
      temporaryPath,
      finalName,
      finalPath,
      sha256,
      bytes,
    });
  };

  if (contentStore === undefined) {
    for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
      await stageOneOutput(portName, portType);
    }
  } else {
    // One lease spans every blob store and the action commit, so
    // a pruner cannot delete a just-published blob before its
    // action lands (R5b P1 major 3).
    await contentStore.withExclusiveLock(
      async () => {
        for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
          await stageOneOutput(portName, portType);
        }
        // A human gate's output depends on its gate file content
        // at run time, so its action is never published: lookup
        // already refuses gate kinds, and a published entry could
        // only go stale against the owner's latest choices (P4.02).
        if (kindDefinition.humanGate !== true) {
          await contentStore.putAction(nodeCacheKey, outputHashes, { findings: nodeFindings });
        }
      },
      { signal: signal },
    );
  }

  await mkdir(resolvedWorkDir, { recursive: true });
  const generationDir = await mkdtemp(join(resolvedWorkDir, '.tmp-gen-'));
  const backupDir = await mkdtemp(join(resolvedWorkDir, '.tmp-backup-'));
  const placedFinalPaths: string[] = [];
  const backedUpOutputs: { finalPath: string; backupPath: string }[] = [];
  try {
    for (const publishedOutput of publishedOutputs) {
      await rename(publishedOutput.temporaryPath, join(generationDir, publishedOutput.finalName));
    }
    for (const publishedOutput of publishedOutputs) {
      let existingInfo;
      try {
        existingInfo = await stat(publishedOutput.finalPath);
      } catch {
        continue;
      }
      if (existingInfo.isFile()) {
        const backupPath = join(backupDir, publishedOutput.finalName);
        await rename(publishedOutput.finalPath, backupPath);
        backedUpOutputs.push({ finalPath: publishedOutput.finalPath, backupPath });
      }
    }
    for (const publishedOutput of publishedOutputs) {
      await rename(join(generationDir, publishedOutput.finalName), publishedOutput.finalPath);
      placedFinalPaths.push(publishedOutput.finalPath);
    }
  } catch (error) {
    for (const placedFinalPath of placedFinalPaths) {
      await rm(placedFinalPath, { force: true }).catch(() => undefined);
    }
    for (const backedUpOutput of backedUpOutputs) {
      await rename(backedUpOutput.backupPath, backedUpOutput.finalPath).catch(() => undefined);
    }
    await rm(generationDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    throw error instanceof CutwrightError ? error : nodeFailedError(spec.id, error);
  }
  await rm(generationDir, { recursive: true, force: true }).catch(() => undefined);
  await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
  const publishedAssets: Record<string, Asset> = {};
  for (const publishedOutput of publishedOutputs) {
    const assetKey = outputAssetKey(spec.id, publishedOutput.portName);
    publishedAssets[publishedOutput.portName] = {
      key: assetKey,
      type: publishedOutput.portType,
      path: publishedOutput.finalPath,
      sha256: publishedOutput.sha256,
      bytes: publishedOutput.bytes,
      producedBy: {
        node: spec.id,
        kind: spec.kind,
        kindVersion: kindDefinition.version,
        inputs: [...Object.values(spec.inputs)],
      },
    };
  }
  return publishedAssets;
}
