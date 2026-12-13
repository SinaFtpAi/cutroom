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
