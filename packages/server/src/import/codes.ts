/**
 * Finding codes of the format file importer (P11.14, beside the P9.13
 * `CR-E963x` versions, formats, export and pull/push block in the
 * registry, so one family owns every file-import finding).
 */

/** A format import file is invalid: preset, golden set or folder name. */
export const FORMAT_IMPORT_INVALID_CODE = 'CR-E9637';
/** The playbook shape is invalid: station grouping or rubric sections. */
export const PLAYBOOK_SHAPE_CODE = 'CR-E9638';
/** A playbook rule carries no `(source: ...)` citation. */
export const PLAYBOOK_RULE_SOURCE_CODE = 'CR-W9638';
