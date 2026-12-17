/** Finding codes and text helpers shared by the block media modules. */

/** Finding code for an invalid manifest or composition value. */
export const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a media-store object or path that does not exist. */
export const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a file that cannot be read or written. */
export const FILE_IO_CODE = 'CR-E8004';
/** Finding code for a failed HyperFrames process. */
export const PROCESS_FAILED_CODE = 'CR-E2001';
/** Finding code for a cue naming a block no manifest declares. */
export const UNKNOWN_BLOCK_CODE = 'CR-E6110';

/**
 * Converts a character offset to its 1-based line number.
 *
 * @param text - Composition source text.
 * @param offset - Character offset of the element.
 * @returns The 1-based line number.
 */
export function lineAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charAt(index) === '\n') {
      line += 1;
    }
  }
  return line;
}
