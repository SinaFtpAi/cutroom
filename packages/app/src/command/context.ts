import type { CommandPageContext } from '../actions/api.js';
import type { ResolvedRoute } from '../router/router.js';
import { stationEditIdFromSearch } from '../router/router.js';

/**
 * Page context of the command box (task P12.09, design spec section
 * 6): every page sends the ids it owns to `POST /api/command`, so the
 * server can resolve "this reel" or "this station" in that page's
 * context. A pure helper so the mapping is unit-tested without a DOM.
 */

/**
 * Builds the command-box page context for one resolved route.
 *
 * @param route - The route the shell resolved.
 * @param search - The address bar query string, such as `?edit=edit-1`.
 * @returns The page context, with absent ids omitted.
 */
export function commandContextForRoute(route: ResolvedRoute, search: string): CommandPageContext {
  switch (route.name) {
    case 'project':
      return { projectId: route.projectId };
    case 'edit':
      return { editId: route.editId };
    case 'upload':
      return { editId: route.editId };
    case 'station': {
      const editId = stationEditIdFromSearch(search);
      return {
        stationId: route.stationId,
        ...(editId === undefined ? {} : { editId }),
      };
    }
    case 'login':
    case 'inbox':
    case 'projects':
    case 'newEdit':
    case 'redirect':
      return {};
  }
}
