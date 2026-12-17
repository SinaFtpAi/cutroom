import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { BlockManifest } from '@cutwright/schema';

import { FILE_IO_CODE, INVALID_VALUE_CODE, PATH_NOT_FOUND_CODE } from './media-shared.js';

/** Finding code for a cue media variable that is not a usable store hash. */
const MEDIA_VARIABLE_FINDING_CODE = 'CR-E6101';

/** A media-store hash: 64 lowercase hex characters (a SHA-256 digest). */
const MEDIA_STORE_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Tells whether one value is a media-store hash: a 64-character
 * lowercase hex SHA-256 digest, the key a cue sets on a `media`
 * variable and the name a store object is filed under.
 *
 * @param value - Value to test.
 * @returns True when the value is a store hash.
 */
export function isMediaStoreHash(value: unknown): value is string {
  return typeof value === 'string' && MEDIA_STORE_HASH_PATTERN.test(value);
}

/**
 * One object of the media store: its path relative to the store root,
 * such as `broll/clip.mp4`. The store index keys objects by hash, so
 * a cue names content and the index supplies the file.
 */
export interface MediaStoreObject {
  /** Object path relative to the media-store root. */
  path: string;
}

/**
 * The media store as the generator sees it: store hash to object.
 * The server media store (task P9.06) and a workspace folder both
 * produce this shape; resolution never reads the store itself.
 */
export type MediaStoreIndex = Readonly<Record<string, MediaStoreObject>>;

/**
 * One media variable resolved against the store: the variable id, the
 * hash the cue set, the object path in the store, and the
 * root-relative asset path the composition reads.
 */
export interface ResolvedMediaAsset {
  /** Manifest variable id the cue set. */
  variableId: string;
  /** Media-store hash the cue set. */
  hash: string;
  /** Object path relative to the store root. */
  storePath: string;
  /** Root-relative asset path staged beside the layer page. */
  assetPath: string;
}

/**
 * Outcome of {@link resolveMediaVariables}: the cue values with every
 * media hash replaced by its asset path, the resolved assets to
 * stage, and every finding (a malformed hash, a hash the store does
 * not hold, or no store at all), in manifest order.
 */
export interface ResolveMediaVariablesResult {
  /** Cue values with media hashes replaced by asset paths. */
  values: Record<string, unknown>;
  /** Assets to stage for the resolved media variables. */
  assets: ResolvedMediaAsset[];
  /** Every problem found, in manifest order. */
  findings: Finding[];
}

/**
 * Builds one media finding with its location and machine detail.
 *
 * @param code - Registered finding code.
 * @param message - What is wrong, naming the value.
 * @param hint - The exact fix.
 * @param keyPath - Key path of the cue variable, when known.
 * @param data - Machine-readable detail for tooling.
 * @returns The finding.
 */
function mediaFinding(
  code: string,
  message: string,
  hint: string,
  keyPath: string,
  data: Record<string, unknown>,
): Finding {
  return finding(code, { message, hint, location: { keyPath }, data });
}

/**
 * The staged asset path for one store object: `media/<hash>/<file
 * name>`, where the file name is the last segment of the store path.
 * Hashing the folder by content keeps two different clips that share
 * a file name from ever overwriting each other in one stage folder.
 *
 * @param hash - Media-store hash of the object.
 * @param storePath - Object path relative to the store root.
 * @returns The root-relative asset path, or undefined when the store
 *   path names no usable file.
 */
function mediaAssetPathFor(hash: string, storePath: string): string | undefined {
  const segments = storePath.split(/[\\/]/);
  const fileName = segments.at(-1) ?? '';
  if (
    storePath.startsWith('/') ||
    /^[A-Za-z]:/.test(storePath) ||
    segments.includes('..') ||
    fileName === '' ||
    fileName === '.' ||
    /\s/.test(fileName)
  ) {
    return undefined;
  }
  return `media/${hash}/${fileName}`;
}

/**
 * Resolves the media variables of one cue against the media store:
 * each hash becomes its root-relative asset path in the returned
 * values, and each resolved asset is listed for staging. A malformed
 * value, an unknown hash, an unusable store path, or a missing store
 * index is a finding, never a guessed path, because a wrong guess
 * would render the wrong clip silently.
 *
 * @param manifest - Block manifest declaring the variables.
 * @param vars - Cue variable values as written.
 * @param storeIndex - Store objects by hash, or undefined when the
 *   caller wired no store.
 * @param cueIndex - Cue position in the edit list, for key paths.
 * @returns Resolved values, assets to stage, and every finding.
 */
export function resolveMediaVariables(
  manifest: BlockManifest,
  vars: Readonly<Record<string, unknown>>,
  storeIndex: MediaStoreIndex | undefined,
  cueIndex = 0,
): ResolveMediaVariablesResult {
  const values: Record<string, unknown> = { ...vars };
  const assets: ResolvedMediaAsset[] = [];
  const findings: Finding[] = [];
  for (const variable of manifest.variables) {
    if (variable.type !== 'media') {
      continue;
    }
    const rawValue = Object.hasOwn(vars, variable.id)
      ? vars[variable.id]
      : Object.hasOwn(variable, 'default')
        ? variable.default
        : undefined;
    if (rawValue === undefined) {
      // A missing required media variable is the cue validator's
      // finding (CR-E6101 in cues.ts); resolution has nothing to stage.
      continue;
    }
    const keyPath = `cues[${String(cueIndex)}].vars.${variable.id}`;
    const data = { block: manifest.name, variable: variable.id, cueIndex };
    if (!isMediaStoreHash(rawValue)) {
      findings.push(
        mediaFinding(
          MEDIA_VARIABLE_FINDING_CODE,
          `Cue variable '${variable.id}' of block '${manifest.name}' must be a media-store hash; got ${JSON.stringify(rawValue)}.`,
          `Set cues[${String(cueIndex)}].vars.${variable.id} to the 64-character lowercase hex hash of the object in the media store.`,
          keyPath,
          data,
        ),
      );
      continue;
    }
    if (storeIndex === undefined) {
      findings.push(
        mediaFinding(
          PATH_NOT_FOUND_CODE,
          `Cue variable '${variable.id}' of block '${manifest.name}' names media-store hash ${rawValue}, but no media store index was supplied.`,
          'Supply the media store index (hash to object path) to the generator so the hash can become a staged asset.',
          keyPath,
          { ...data, hash: rawValue },
        ),
      );
      continue;
    }
    const object = storeIndex[rawValue];
    if (object === undefined) {
      findings.push(
        mediaFinding(
          PATH_NOT_FOUND_CODE,
          `Media-store hash ${rawValue} for variable '${variable.id}' of block '${manifest.name}' was not found in the media store.`,
          `Add the object with hash ${rawValue} to the media store, or set cues[${String(cueIndex)}].vars.${variable.id} to a hash the store holds.`,
          keyPath,
          { ...data, hash: rawValue },
        ),
      );
      continue;
    }
    const assetPath = mediaAssetPathFor(rawValue, object.path);
    if (assetPath === undefined) {
      findings.push(
        mediaFinding(
          INVALID_VALUE_CODE,
          `Media-store object '${object.path}' for hash ${rawValue} names no usable file.`,
          'Store the object under a plain file name such as broll/clip.mp4, without .. segments or an absolute path.',
          keyPath,
          { ...data, hash: rawValue, storePath: object.path },
        ),
      );
      continue;
    }
    values[variable.id] = assetPath;
    assets.push({
      variableId: variable.id,
      hash: rawValue,
      storePath: object.path,
      assetPath,
    });
  }
  return { values, assets, findings };
}

/**
 * Hashes one file in chunks, so staging a multi-gigabyte b-roll clip
 * never loads it whole into memory to prove its store hash.
 *
 * @param filePath - Absolute file to hash.
 * @returns The lowercase hex SHA-256 digest of the file bytes.
 */
function sha256OfFile(filePath: string): string {
  const hash = createHash('sha256');
  const handle = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let bytesRead = readSync(handle, buffer, 0, buffer.length, null);
    while (bytesRead > 0) {
      hash.update(buffer.subarray(0, bytesRead));
      bytesRead = readSync(handle, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(handle);
  }
  return hash.digest('hex');
}

/** Options for {@link copyMediaAssets}. */
export interface CopyMediaAssetsOptions {
  /** Folder the layer project is staged into. */
  stageDir: string;
  /** Media-store root holding the objects by their store paths. */
  mediaRoot: string;
  /** Resolved assets to stage, from {@link resolveMediaVariables}. */
  assets: readonly ResolvedMediaAsset[];
}

/**
 * Stages resolved media assets into a layer project: each store
 * object is verified against its content hash and copied to its
 * root-relative asset path under the stage folder. Verification runs
 * before the copy, so a store whose bytes no longer match the hash a
 * cue named fails loudly instead of staging the wrong clip.
 *
 * @param options - Stage folder, store root, and assets to stage.
 * @throws {CutwrightError} `CR-E8002` when a store file is missing;
 *   `CR-E1104` when its bytes no longer hash to the store hash;
 *   `CR-E8004` when a file cannot be read or copied.
 */
export function copyMediaAssets(options: CopyMediaAssetsOptions): void {
  for (const asset of options.assets) {
    const sourceFile = join(options.mediaRoot, ...asset.storePath.split('/'));
    if (!existsSync(sourceFile)) {
      throw new CutwrightError(
        finding(PATH_NOT_FOUND_CODE, {
          message: `Media-store object '${asset.storePath}' (hash ${asset.hash}) was not found under ${options.mediaRoot}.`,
          hint: `Copy the object into the media store at ${sourceFile}, or remove hash ${asset.hash} from the cue.`,
          location: { file: sourceFile },
          data: { hash: asset.hash, storePath: asset.storePath, variable: asset.variableId },
        }),
      );
    }
    let actualHash: string;
    try {
      actualHash = sha256OfFile(sourceFile);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutwrightError(
        finding(FILE_IO_CODE, {
          message: `Media-store object ${sourceFile} could not be read: ${detail}`,
          hint: `Check that ${sourceFile} exists and is readable, then run the command again.`,
          location: { file: sourceFile },
          data: { hash: asset.hash, storePath: asset.storePath },
        }),
        { cause: error },
      );
    }
    if (actualHash !== asset.hash) {
      throw new CutwrightError(
        finding(INVALID_VALUE_CODE, {
          message: `Media-store object '${asset.storePath}' hashes to ${actualHash}, not to its store hash ${asset.hash}.`,
          hint: `Re-add the object so its bytes match hash ${asset.hash}, or update the cue variable to the hash of the bytes in the store.`,
          location: { file: sourceFile },
          data: { hash: asset.hash, actualHash, storePath: asset.storePath },
        }),
      );
    }
    const destinationFile = join(options.stageDir, ...asset.assetPath.split('/'));
    try {
      mkdirSync(dirname(destinationFile), { recursive: true });
      copyFileSync(sourceFile, destinationFile);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutwrightError(
        finding(FILE_IO_CODE, {
          message: `Media asset ${destinationFile} could not be written: ${detail}`,
          hint: 'Check that the stage folder is writable, then run the command again.',
          location: { file: destinationFile },
          data: { hash: asset.hash, storePath: asset.storePath },
        }),
        { cause: error },
      );
    }
  }
}
