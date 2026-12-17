import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import {
  HEAD_TRACK_ASSET_KEY,
  MUSIC_BED_ASSET_KEY,
  OVERLAY_CARD_ASSET_KEY,
  finding,
  sourceAssetKey,
  sourceAudioAssetKey,
} from '@cutwright/core';
import type { Asset, Finding, Plan } from '@cutwright/core';
import { hashFileSha256 } from '@cutwright/nodes';
import type { Edit } from '@cutwright/schema';

import { DUMMY_HEAD_TRACK_JSON, FILE_IO_CODE, PATH_NOT_FOUND_CODE } from './run-shared.js';

/**
 * Resolved input assets and hashes prepared before a run executes.
 */
export interface PreparedRunInputs {
  /** External input assets keyed by asset key. */
  inputAssets: Record<string, Asset>;
  /** External asset key to content hash. */
  externalHashes: Record<string, string>;
  /** Source id to content hash. */
  sourceHashesById: Record<string, string>;
  /** Sum of source footage sizes in bytes. */
  estimatedDiskBytes: number;
}

export async function prepareRunInputs(options: {
  edit: Edit;
  editDir: string;
  editFile: string;
  selectedPlan: Plan;
}): Promise<{ ok: true; inputs: PreparedRunInputs } | { ok: false; findings: Finding[] }> {
  const { edit, editDir, editFile, selectedPlan } = options;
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
          location: { file: editFile, keyPath: 'sources' },
          data: { path: source.resolvedPath, source: source.id },
        }),
      );
    }
  }
  if (missingFindings.length > 0) {
    return { ok: false, findings: missingFindings };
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
    const headTrackPath = join(editDir, '.cutwright', 'head-track.json');
    await mkdir(join(editDir, '.cutwright'), { recursive: true });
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
          ok: false,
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
    const selectedPlanNeedsOverlayCard = selectedPlan.nodes.some((node) => node.kind === 'overlay');
    if (overlayCardPath !== undefined && selectedPlanNeedsOverlayCard) {
      const resolvedCardPath = isAbsolute(overlayCardPath)
        ? overlayCardPath
        : join(editDir, overlayCardPath);
      if (!existsSync(resolvedCardPath)) {
        return {
          ok: false,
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
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Could not read or hash the run inputs under ${editDir}: ${detail}`,
          hint: 'Check the source footage is readable and the .cutwright folder is writable, then run again.',
          location: { file: editDir },
          data: { path: editDir },
        }),
      ],
    };
  }

  return {
    ok: true,
    inputs: { inputAssets, externalHashes, sourceHashesById, estimatedDiskBytes },
  };
}
