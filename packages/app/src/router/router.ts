/**
 * Routing for the app shell (task P10.01, extended by P10.02 and
 * P10.03). The shell has the sign-in page and the inbox, plus the
 * project, edit, new-edit, upload and station pages. This stays a
 * small pure module (parse, match, resolve) so routing rules are
 * unit-tested without a browser;
 * the React entry applies the resolved route and pushes redirects
 * through the History API.
 */

/**
 * A matched shell route.
 */
export type ShellRoute =
  | { name: 'login' }
  | { name: 'inbox' }
  | { name: 'projects' }
  | { name: 'project'; projectId: string }
  | { name: 'newEdit' }
  | { name: 'edit'; editId: string }
  | { name: 'upload'; editId: string }
  | { name: 'station'; stationId: string }
  | { name: 'notFound' };

/**
 * What the app should do for a path: show a route, or redirect.
 */
export type ResolvedRoute =
  | { name: 'login' }
  | { name: 'inbox' }
  | { name: 'projects' }
  | { name: 'project'; projectId: string }
  | { name: 'newEdit' }
  | { name: 'edit'; editId: string }
  | { name: 'upload'; editId: string }
  | { name: 'station'; stationId: string }
  | { name: 'redirect'; to: string };

/**
 * The pathname of a full path: query and hash removed, trailing
 * slash removed (except the root), empty becoming the root.
 *
 * @param path - A path such as `/inbox/?tab=all#top`.
 * @returns The clean pathname.
 */
export function parsePathname(path: string): string {
  const withoutQuery = path.split(/[?#]/u)[0] ?? '';
  if (withoutQuery === '' || withoutQuery === '/') {
    return '/';
  }
  return withoutQuery.endsWith('/') ? withoutQuery.slice(0, -1) : withoutQuery;
}

/**
 * Matches a clean pathname to a shell route.
 *
 * @param pathname - Output of {@link parsePathname}.
 * @returns The matched route.
 */
export function matchRoute(pathname: string): ShellRoute {
  if (pathname === '/login') {
    return { name: 'login' };
  }
  if (pathname === '/' || pathname === '/inbox') {
    return { name: 'inbox' };
  }
  if (pathname === '/projects') {
    return { name: 'projects' };
  }
  const projectMatch = /^\/projects\/([^/]+)$/u.exec(pathname);
  if (projectMatch?.[1] !== undefined) {
    return { name: 'project', projectId: projectMatch[1] };
  }
  // `/edits/new` is the new-edit page, not an edit whose id is `new`,
  // so it is matched before the edit pattern below.
  if (pathname === '/edits/new') {
    return { name: 'newEdit' };
  }
  const uploadMatch = /^\/edits\/([^/]+)\/upload$/u.exec(pathname);
  if (uploadMatch?.[1] !== undefined) {
    return { name: 'upload', editId: uploadMatch[1] };
  }
  const editMatch = /^\/edits\/([^/]+)$/u.exec(pathname);
  if (editMatch?.[1] !== undefined) {
    return { name: 'edit', editId: editMatch[1] };
  }
  const stationMatch = /^\/stations\/([^/]+)$/u.exec(pathname);
  if (stationMatch?.[1] !== undefined) {
    return { name: 'station', stationId: stationMatch[1] };
  }
  return { name: 'notFound' };
}

/**
 * The path of one station page. The server has no route that reads
 * one station by id (`plan/architecture.md` section 12 lists only
 * `GET /api/edits/:id/stations`), so the page needs the edit id to
 * load the station row; it travels as the `edit` query value, which
 * also survives a reload.
 *
 * @param stationId - The station to open.
 * @param editId - The edit the station belongs to.
 * @returns A path such as `/stations/station-1?edit=edit-1`.
 */
export function stationPath(stationId: string, editId: string): string {
  return `/stations/${encodeURIComponent(stationId)}?edit=${encodeURIComponent(editId)}`;
}

/**
 * The edit id a station page path carries ({@link stationPath}).
 *
 * @param search - The query part of the address, such as `?edit=edit-1`.
 * @returns The edit id, or undefined when the query names none.
 */
export function stationEditIdFromSearch(search: string): string | undefined {
  const editId = new URLSearchParams(search).get('edit');
  return editId === null || editId === '' ? undefined : editId;
}

/**
 * Decides what to show for a path given whether a user is signed in:
 * signed-out users are redirected to sign-in, signed-in users away
 * from it, and an unknown path goes to the inbox.
 *
 * @param pathname - Output of {@link parsePathname}.
 * @param signedIn - Whether a session user exists.
 * @returns The route to show, or a redirect target.
 */
export function resolveRoute(pathname: string, signedIn: boolean): ResolvedRoute {
  const route = matchRoute(pathname);
  if (route.name === 'notFound') {
    return signedIn ? { name: 'redirect', to: '/' } : { name: 'redirect', to: '/login' };
  }
  if (route.name !== 'login' && !signedIn) {
    return { name: 'redirect', to: '/login' };
  }
  if (route.name === 'login' && signedIn) {
    return { name: 'redirect', to: '/' };
  }
  return route;
}
