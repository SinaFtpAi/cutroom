import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BlockPack, CutwrightExtension } from '@cutwright/extension-api';

/**
 * Sample `blocks` extension (P14.09d): a block pack is only a name and
 * a folder holding `<group>/<name>/block.yaml` entries (section 3.4).
 * This sample ships two minimal blocks under `pack/`; block lint and
 * golden stills stay with `@cutwright/graphics`, exactly as for the
 * built-in pack, because validity is a block property, not a pack one.
 */

/**
 * Absolute folder of this package's `pack/` on disk.
 */
export const samplePackRoot: string = join(dirname(fileURLToPath(import.meta.url)), '..', 'pack');

/**
 * Creates the sample block pack registration.
 *
 * @param root - Absolute pack folder; defaults to the shipped `pack/`.
 * @returns The block pack.
 */
export function createSampleBlockPack(root: string = samplePackRoot): BlockPack {
  return { name: 'sample-blocks', root };
}

/**
 * The extension module shape the loader imports.
 */
export const extension: CutwrightExtension = {
  name: '@cutwright/sample-blocks',
  points: ['blocks'],
  register(api) {
    api.register('blocks', createSampleBlockPack());
  },
};
