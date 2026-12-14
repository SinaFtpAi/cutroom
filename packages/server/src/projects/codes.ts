/**
 * Finding codes of projects, members, edits and daily limits (P9.11,
 * `CR-E963x` beside the P9.09 station codes in the core registry). HTTP
 * handlers map them to status codes: not-found codes are 404, a role a
 * project does not grant is 403, and everything else is a plain 400 the
 * client can fix from the hint.
 */

/** No project with the given id exists. */
export const PROJECT_NOT_FOUND_CODE = 'CR-E9630';
/** A project request is malformed or names an unfit member or assignee. */
export const PROJECT_INVALID_CODE = 'CR-E9631';
/** The caller is not a member, or their project role is too low. */
export const PROJECT_ROLE_CODE = 'CR-E9632';
/** No project edit with the given id exists. */
export const PROJECT_EDIT_NOT_FOUND_CODE = 'CR-E9633';
