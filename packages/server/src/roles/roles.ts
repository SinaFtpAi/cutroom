import type { ProjectRole } from '@cutwright/schema';

/**
 * Minimum role a route demands (`plan/architecture.md` section 12): a
 * project role, `signed-in` for any authenticated caller, or `public`
 * for the few routes a signed-out caller may use (sign-in and health).
 */
export type RouteMinimumRole = ProjectRole | 'signed-in' | 'public';

/**
 * Role strength used by the route gate: viewer weakest, owner strongest
 * (`packages/schema/src/project.ts` lists the roles in this order).
 */
const ROLE_RANK: Readonly<Record<ProjectRole, number>> = {
  viewer: 1,
  operator: 2,
  approver: 3,
  owner: 4,
};

/** Rank given to a route whose minimum is any signed-in caller. */
const SIGNED_IN_RANK = ROLE_RANK.viewer;

/**
 * Whether `actual` meets the minimum `required` role.
 *
 * Admins are handled by the caller, never here: this only compares the
 * four project roles, so a test can pin the hierarchy itself.
 *
 * @param actual - The caller's project role.
 * @param required - The route minimum (`signed-in` means viewer or above;
 *   `public` is met by every role).
 * @returns True when the caller's rank is at least the minimum rank.
 */
export function roleAtLeast(actual: ProjectRole, required: RouteMinimumRole): boolean {
  if (required === 'public') {
    return true;
  }
  const requiredRank = required === 'signed-in' ? SIGNED_IN_RANK : ROLE_RANK[required];
  return ROLE_RANK[actual] >= requiredRank;
}

/**
 * Whether a signed-in account passes one route minimum: admins
 * (`users.is_admin`, section 11) pass every minimum, everyone else
 * passes exactly when {@link roleAtLeast} accepts their role.
 *
 * @param account - The account's role and admin flag.
 * @param required - The route minimum.
 * @returns True when the account may use the route.
 */
export function accountMeetsMinimum(
  account: { role: ProjectRole; isAdmin: boolean },
  required: RouteMinimumRole,
): boolean {
  if (required === 'public') {
    return true;
  }
  return account.isAdmin || roleAtLeast(account.role, required);
}
