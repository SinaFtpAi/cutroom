/**
 * Finding codes of versions, formats, export and pull/push (P9.13,
 * `CR-E963x` beside the P9.09 station codes). HTTP handlers map
 * not-found codes to 404, a stale base to 409, and the rest to 400.
 */

/** No edit version or format version with the given id exists. */
export const VERSION_NOT_FOUND_CODE = 'CR-E9630';
/** A push or write names a base version that is not the current head. */
export const STALE_VERSION_CODE = 'CR-E9631';
/** A version request is malformed: empty reason, bad actor, or root undo. */
export const VERSION_INVALID_CODE = 'CR-E9632';
/** No format with the given id exists. */
export const FORMAT_NOT_FOUND_CODE = 'CR-E9633';
/** An export or import folder cannot be read, written or parsed. */
export const EXPORT_IO_CODE = 'CR-E9634';
/** The configured git mirror is not a usable git repository. */
export const GIT_MIRROR_CODE = 'CR-E9635';
/** A pull or push folder is missing its pulled-edit marker. */
export const PULL_FOLDER_CODE = 'CR-E9636';
