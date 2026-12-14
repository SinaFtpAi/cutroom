import type { StoredStreamEvent } from './types.js';

/**
 * Who may receive stream events (P9.08): the hub filters every event
 * by project membership, so a viewer of another project receives
 * nothing about it. Membership itself lives in the database
 * (`project_members`, section 11) once P9.11 lands; until then the hub
 * reads it through this provider, and tests seed it directly.
 */

/**
 * One signed-in viewer of the event stream.
 */
export interface EventViewer {
  /** Account id of the viewer. */
  userId: string;
  /** Instance admins receive every project's events (never others' notifications). */
  isAdmin: boolean;
}

/**
 * Reads which projects one user belongs to. The database-backed
 * implementation arrives with the projects queries (P9.11); the hub
 * depends only on this shape.
 */
export interface ProjectMembershipProvider {
  /**
   * Lists the projects one user is a member of.
   *
   * @param userId - Account id to look up.
   * @returns The user's project ids (empty when none).
   */
  projectsOf(userId: string): Promise<ReadonlySet<string>>;
}

/**
 * In-memory memberships for tests, dev servers and the period before
 * the projects queries exist. A grant or revocation takes effect on the
 * next membership refresh (or the next subscribe).
 */
export class StaticProjectMemberships implements ProjectMembershipProvider {
  /** Projects by user id. */
  readonly #projectsByUser = new Map<string, Set<string>>();

  /**
   * @param initial - Starting memberships, as a map or a plain record.
   */
  constructor(
    initial:
      | ReadonlyMap<string, readonly string[]>
      | Readonly<Record<string, readonly string[]>> = new Map(),
  ) {
    const entries: Iterable<readonly [string, readonly string[]]> =
      initial instanceof Map
        ? initial.entries()
        : (Object.entries(initial) as (readonly [string, readonly string[]])[]);
    for (const [userId, projectIds] of entries) {
      for (const projectId of projectIds) {
        this.grant(userId, projectId);
      }
    }
  }

  /**
   * Adds one membership.
   *
   * @param userId - Account id to grant.
   * @param projectId - Project to grant access to.
   */
  grant(userId: string, projectId: string): void {
    const projects = this.#projectsByUser.get(userId) ?? new Set<string>();
    projects.add(projectId);
    this.#projectsByUser.set(userId, projects);
  }

  /**
   * Lists one user's projects.
   *
   * @param userId - Account id to look up.
   * @returns A copy of the user's project ids.
   */
  projectsOf(userId: string): Promise<ReadonlySet<string>> {
    return Promise.resolve(new Set(this.#projectsByUser.get(userId) ?? []));
  }
}

/**
 * Whether one stored event may reach one viewer: a user-scoped event
 * reaches only its recipient (admins included only when they are the
 * recipient); a project event reaches project members and admins; an
 * event with neither audience reaches admins only.
 *
 * @param viewer - The subscribed viewer.
 * @param viewerProjects - The viewer's current project grants (re-read on a bounded interval).
 * @param stored - The stored event to test.
 * @returns True when the event may be delivered to the viewer.
 */
export function eventReachesViewer(
  viewer: EventViewer,
  viewerProjects: ReadonlySet<string>,
  stored: StoredStreamEvent,
): boolean {
  if (stored.userId !== null) {
    return viewer.userId === stored.userId;
  }
  if (stored.projectId === null) {
    return viewer.isAdmin;
  }
  return viewer.isAdmin || viewerProjects.has(stored.projectId);
}
