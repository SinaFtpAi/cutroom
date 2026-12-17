import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding } from '../findings.js';
import { EXTENSION_CONFIG_INVALID_CODE } from './extension.js';

/**
 * The `blocks` extension point (`plan/architecture.md` section 19): a
 * folder of graphics blocks, each with its `block.yaml` (section 3.4).
 * Built in: the generic blocks under `blocks/`. Contract test: block lint
 * and a golden still per block.
 */

/**
 * A pack of graphics blocks.
 */
export interface BlockPack {
  readonly name: string;
  /** Absolute folder holding `<group>/<name>/block.yaml` entries. */
  root: string;
}

/**
 * Folders a block pack walk never enters: dependencies, VCS data and
 * Cutwright state cannot hold a publishable block, and hidden folders
 * are editor leftovers. Mirrors the graphics registry walk so both
 * sides of the contract see the same pack.
 */
const SKIPPED_PACK_FOLDERS = new Set(['node_modules', '.git', '.cutwright']);

/**
 * Lists every `block.yaml` below one block pack root, sorted by path.
 * Existence is checked here (the boundary); whether a manifest is
 * valid stays with block lint in `@cutwright/graphics`.
 *
 * @param root - Absolute folder of the pack.
 * @returns Sorted absolute manifest paths.
 * @throws {CutwrightError} `CR-E9901` when the root is not a folder.
 */
export async function listBlockPackManifests(root: string): Promise<string[]> {
  let rootStat;
  try {
    rootStat = await stat(root);
  } catch (error) {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: `Block pack root ${root} does not exist.`,
        data: { root },
      }),
      { cause: error },
    );
  }
  if (!rootStat.isDirectory()) {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: `Block pack root ${root} is not a folder.`,
        data: { root },
      }),
    );
  }
  const manifests: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_PACK_FOLDERS.has(entry.name) && !entry.name.startsWith('.')) {
          await walk(entryPath);
        }
      } else if (entry.isFile() && entry.name === 'block.yaml') {
        manifests.push(entryPath);
      }
    }
  };
  await walk(root);
  return manifests.sort();
}
